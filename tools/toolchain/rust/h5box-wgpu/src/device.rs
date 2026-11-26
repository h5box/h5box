//! Adapters, devices and queues; errors (scopes, uncaptured, what is not supported), the device's loss, waiting in
//! `poll`.
//!
//! What wgpu has and WebGPU does not (ray tracing, pipeline caches, external textures, SPIR-V and GLSL, mesh shaders,
//! clear_texture, pipeline statistics, timestamps inside passes, ...) is not a panic but a validation error, reported
//! the way the browser reports its own: libwebgpu is asked for a shader module whose WGSL names what was not supported
//! in a value it does not define (`h5box_not_supported_clear_texture`), the browser fails to compile it, and its error
//! (which names the value) goes to the innermost validation error scope there is at that point, or else to the
//! uncaptured error handler. Being the browser's own error it is in order with the others, on every thread.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use crate::context::{Answer, Context, MODE, Once, SendPtr, Slot, Waited};
use crate::conv::{self, label, view};
use crate::ffi::{self, *};
use crate::objects::*;
use crate::raw::Raw;
use core::pin::Pin;
use core::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use wgpu::custom::*;

// --- errors -----------------------------------------------------------------------------------------------------

/// A message as an error's source.
#[derive(Debug)]
pub struct Message(pub String);

impl core::fmt::Display for Message {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Message {}

/// webgpu.h's error as wgpu's (None: no error).
pub fn error(kind: WGPUErrorType, message: String) -> Option<wgpu::Error> {
    let source = Box::new(Message(message.clone()));
    match kind {
        ffi::error_type::NO_ERROR => None,
        ffi::error_type::VALIDATION => Some(wgpu::Error::Validation { source, description: message }),
        ffi::error_type::OUT_OF_MEMORY => Some(wgpu::Error::OutOfMemory { source }),
        _ => Some(wgpu::Error::Internal { source, description: message }),
    }
}

enum Lost {
    Waiting(Option<BoxDeviceLostCallback>),
    Gone(wgpu::DeviceLostReason, String),
}

/// What a device's callbacks reach: the uncaptured error handler, the device lost callback.
pub struct Sink {
    handler: Mutex<Option<Arc<dyn wgpu::UncapturedErrorHandler>>>,
    lost: Mutex<Lost>,
}

impl core::fmt::Debug for Sink {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str("Sink")
    }
}

impl Sink {
    fn new() -> Arc<Self> {
        Arc::new(Self { handler: Mutex::new(None), lost: Mutex::new(Lost::Waiting(None)) })
    }

    pub fn uncaptured(&self, error: wgpu::Error) {
        let handler = self.handler.lock().unwrap().clone();
        match handler {
            Some(h) => h(error),
            // As wgpu's own backends do without a handler.
            None => panic!("wgpu error: {error}\n"),
        }
    }

    pub fn lose(&self, reason: wgpu::DeviceLostReason, message: String) {
        let callback = {
            let mut lost = self.lost.lock().unwrap();
            match core::mem::replace(&mut *lost, Lost::Gone(reason, message.clone())) {
                Lost::Waiting(cb) => cb,
                // Lost once only.
                gone @ Lost::Gone(..) => {
                    *lost = gone;
                    None
                }
            }
        };
        if let Some(cb) = callback {
            cb(reason, message);
        }
    }

    fn set_lost_callback(&self, cb: BoxDeviceLostCallback) {
        let mut lost = self.lost.lock().unwrap();
        match &*lost {
            Lost::Waiting(_) => *lost = Lost::Waiting(Some(cb)),
            Lost::Gone(reason, message) => {
                let (reason, message) = (*reason, message.clone());
                drop(lost);
                cb(reason, message);
            }
        }
    }
}

unsafe extern "C" fn on_lost(_: *const WGPUDevice, reason: WGPUDeviceLostReason, message: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
    let sink = unsafe { Arc::from_raw(ud as *const Sink) };
    let reason = match reason {
        ffi::device_lost_reason::DESTROYED => wgpu::DeviceLostReason::Destroyed,
        // The request failed (the program gets the error), or the instance went: not a loss to report.
        ffi::device_lost_reason::FAILED_CREATION | ffi::device_lost_reason::CALLBACK_CANCELLED => return,
        _ => wgpu::DeviceLostReason::Unknown,
    };
    sink.lose(reason, conv::string(message));
}

unsafe extern "C" fn on_uncaptured(_: *const WGPUDevice, kind: WGPUErrorType, message: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
    // A reference the device's descriptor gave away (never taken back: the callback can come until the end).
    let sink = unsafe { &*(ud as *const Sink) };
    if let Some(e) = error(kind, conv::string(message)) {
        sink.uncaptured(e);
    }
}

// --- the adapter ------------------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct Adapter {
    ctx: Context,
    pub raw: Raw<WGPUAdapterImpl>,
    info: wgpu::AdapterInfo,
    features: wgpu::Features,
    limits: wgpu::Limits,
}

fn features_of(get: impl FnOnce(&mut WGPUSupportedFeatures)) -> wgpu::Features {
    let mut list = WGPUSupportedFeatures { featureCount: 0, features: core::ptr::null() };
    get(&mut list);
    let names = if list.features.is_null() { &[][..] } else { unsafe { core::slice::from_raw_parts(list.features, list.featureCount) } };
    let features = conv::features_from(names);
    unsafe { wgpuSupportedFeaturesFreeMembers(list) };
    features
}

fn info_of(get: impl FnOnce(&mut WGPUAdapterInfo)) -> wgpu::AdapterInfo {
    let mut info = WGPUAdapterInfo::default();
    get(&mut info);
    let mapped = conv::adapter_info(&info);
    unsafe { wgpuAdapterInfoFreeMembers(info) };
    mapped
}

impl Adapter {
    pub fn new(ctx: &Context, raw: Raw<WGPUAdapterImpl>) -> Self {
        let p = raw.ptr();
        let info = info_of(|i| unsafe {
            wgpuAdapterGetInfo(p, i);
        });
        let features = features_of(|f| unsafe { wgpuAdapterGetFeatures(p, f) });
        let mut limits = WGPULimits::default();
        unsafe { wgpuAdapterGetLimits(p, &mut limits) };
        Self { ctx: ctx.clone(), raw, info, features, limits: conv::limits_from(&limits) }
    }
}

type DeviceAnswer = Result<SendPtr<WGPUDeviceImpl>, String>;

unsafe extern "C" fn on_device(status: WGPURequestDeviceStatus, device: WGPUDevice, message: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
    let slot = unsafe { Slot::<DeviceAnswer>::from_userdata(ud) };
    slot.put(if status == ffi::request_device_status::SUCCESS && !device.is_null() { Ok(SendPtr(device)) } else { Err(conv::string(message)) });
}

impl AdapterInterface for Adapter {
    fn request_device(&self, desc: &wgpu::DeviceDescriptor<'_>) -> Pin<Box<dyn RequestDeviceFuture>> {
        let refuse = |m: String| -> Pin<Box<dyn RequestDeviceFuture>> { Box::pin(core::future::ready(Err(wgpu::RequestDeviceError::from_message(m)))) };
        let features = match conv::features(desc.required_features) {
            Ok(f) => f,
            Err(other) => return refuse(format!("not WebGPU's features (h5box's backend has WebGPU's only): {other:?}")),
        };
        if let Some(name) = conv::better_limit(&desc.required_limits, &self.limits) {
            return refuse(format!("the limit {name} asked for is better than the adapter's"));
        }
        let limits = conv::limits(&desc.required_limits);
        let sink = Sink::new();
        let device_desc = WGPUDeviceDescriptor {
            label: label(desc.label),
            requiredFeatureCount: features.len(),
            requiredFeatures: features.as_ptr(),
            requiredLimits: &limits,
            deviceLostCallbackInfo: WGPUDeviceLostCallbackInfo {
                mode: MODE,
                callback: Some(on_lost),
                userdata1: Arc::into_raw(sink.clone()) as *mut _,
                ..Default::default()
            },
            uncapturedErrorCallbackInfo: WGPUUncapturedErrorCallbackInfo {
                callback: Some(on_uncaptured),
                userdata1: Arc::into_raw(sink.clone()) as *mut _,
                ..Default::default()
            },
            ..Default::default()
        };
        let slot = Slot::<DeviceAnswer>::new();
        let info = WGPURequestDeviceCallbackInfo { mode: MODE, callback: Some(on_device), userdata1: slot.userdata(), ..Default::default() };
        let future = unsafe { wgpuAdapterRequestDevice(self.raw.ptr(), &device_desc, info) };
        let adapter_info = self.info.clone();
        Box::pin(Answer::new(&self.ctx, future, slot, move |ctx, r| match r {
            Ok(Ok(device)) => {
                let device = Device::new(ctx, Raw::owned(device.0), sink, adapter_info);
                let queue = Queue { core: device.core.clone(), index: AtomicU64::new(0) };
                Ok((DispatchDevice::custom(device), DispatchQueue::custom(queue)))
            }
            Ok(Err(why)) | Err(why) => Err(wgpu::RequestDeviceError::from_message(why)),
        }))
    }

    fn is_surface_supported(&self, _surface: &DispatchSurface) -> bool {
        true
    }

    fn features(&self) -> wgpu::Features {
        self.features
    }

    fn limits(&self) -> wgpu::Limits {
        self.limits.clone()
    }

    fn downlevel_capabilities(&self) -> wgpu::DownlevelCapabilities {
        wgpu::DownlevelCapabilities::default()
    }

    fn get_info(&self) -> wgpu::AdapterInfo {
        self.info.clone()
    }

    fn get_texture_format_features(&self, format: wgpu::TextureFormat) -> wgpu::TextureFormatFeatures {
        format.guaranteed_format_features(self.features)
    }

    fn get_presentation_timestamp(&self) -> wgpu::PresentationTimestamp {
        wgpu::PresentationTimestamp::INVALID_TIMESTAMP
    }

    fn cooperative_matrix_properties(&self) -> Vec<wgpu::wgt::CooperativeMatrixProperties> {
        Vec::new()
    }
}

// --- the device ---------------------------------------------------------------------------------------------------

/// What a device's objects keep of it: the device, its queue, where its errors go.
#[derive(Debug)]
pub struct DeviceCore {
    pub raw: Raw<WGPUDeviceImpl>,
    pub queue: Raw<WGPUQueueImpl>,
    pub ctx: Context,
    pub sink: Arc<Sink>,
}

impl DeviceCore {
    /// A shader module from WGSL.
    pub fn wgsl(&self, label: WGPUStringView, code: &str) -> Raw<WGPUShaderModuleImpl> {
        let mut source = WGPUShaderSourceWGSL { code: view(code), ..Default::default() };
        let desc = WGPUShaderModuleDescriptor { nextInChain: &mut source.chain, label };
        Raw::owned(unsafe { wgpuDeviceCreateShaderModule(self.raw.ptr(), &desc) })
    }

    /// Reports that `what` is not supported: a validation error of the browser's, in order (see the top). Gives the
    /// (invalid) shader module it made.
    pub fn unsupported(&self, what: &str) -> Raw<WGPUShaderModuleImpl> {
        let mut name = String::from("h5box_not_supported");
        for word in what.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()) {
            if name.len() + word.len() < 100 {
                name.push('_');
                name.push_str(word);
            }
        }
        let what = what.replace(['\n', '\r'], " ");
        let code = format!("// h5box: {what}: not in WebGPU, or not in h5box's wgpu backend\nconst h5box = {name};\n");
        self.wgsl(WGPUStringView::NULL, &code)
    }
}

#[derive(Debug)]
pub struct Device {
    pub core: Arc<DeviceCore>,
    features: wgpu::Features,
    limits: wgpu::Limits,
    info: wgpu::AdapterInfo,
}

impl Device {
    fn new(ctx: &Context, raw: Raw<WGPUDeviceImpl>, sink: Arc<Sink>, info: wgpu::AdapterInfo) -> Self {
        let p = raw.ptr();
        let queue = Raw::owned(unsafe { wgpuDeviceGetQueue(p) });
        let features = features_of(|f| unsafe { wgpuDeviceGetFeatures(p, f) });
        let mut limits = WGPULimits::default();
        unsafe { wgpuDeviceGetLimits(p, &mut limits) };
        let core = Arc::new(DeviceCore { raw, queue, ctx: ctx.clone(), sink });
        Self { core, features, limits: conv::limits_from(&limits), info }
    }

    fn raw(&self) -> WGPUDevice {
        self.core.raw.ptr()
    }
}

/// The constants of a stage, as webgpu.h's entries (the keys borrow from `options`).
fn constants(options: &wgpu::PipelineCompilationOptions<'_>) -> Vec<WGPUConstantEntry> {
    options.constants.iter().map(|(k, v)| WGPUConstantEntry { key: view(k), value: *v, ..Default::default() }).collect()
}

fn module_of(m: &wgpu::ShaderModule) -> WGPUShaderModule {
    m.as_custom::<ShaderModule>().map_or(core::ptr::null_mut(), |m| m.raw.ptr())
}

fn layout_of(l: Option<&wgpu::PipelineLayout>) -> WGPUPipelineLayout {
    l.and_then(|l| l.as_custom::<PipelineLayout>()).map_or(core::ptr::null_mut(), |l| l.raw.ptr())
}

fn blend(c: wgpu::BlendComponent) -> WGPUBlendComponent {
    WGPUBlendComponent { operation: conv::blend_op(c.operation), srcFactor: conv::blend_factor(c.src_factor), dstFactor: conv::blend_factor(c.dst_factor) }
}

fn stencil_face(s: wgpu::StencilFaceState) -> WGPUStencilFaceState {
    WGPUStencilFaceState {
        compare: conv::compare(s.compare),
        failOp: conv::stencil_op(s.fail_op),
        depthFailOp: conv::stencil_op(s.depth_fail_op),
        passOp: conv::stencil_op(s.pass_op),
    }
}

/// WebGPU's usages (wgpu's others are native ones).
const WEB_BUFFER_USAGES: wgpu::BufferUsages = {
    use wgpu::BufferUsages as U;
    U::MAP_READ.union(U::MAP_WRITE).union(U::COPY_SRC).union(U::COPY_DST).union(U::INDEX).union(U::VERTEX).union(U::UNIFORM).union(U::STORAGE).union(U::INDIRECT).union(U::QUERY_RESOLVE)
};
const WEB_TEXTURE_USAGES: wgpu::TextureUsages = {
    use wgpu::TextureUsages as U;
    U::COPY_SRC.union(U::COPY_DST).union(U::TEXTURE_BINDING).union(U::STORAGE_BINDING).union(U::RENDER_ATTACHMENT)
};

impl DeviceInterface for Device {
    fn features(&self) -> wgpu::Features {
        self.features
    }

    fn limits(&self) -> wgpu::Limits {
        self.limits.clone()
    }

    fn adapter_info(&self) -> wgpu::AdapterInfo {
        self.info.clone()
    }

    fn create_shader_module(&self, desc: wgpu::ShaderModuleDescriptor<'_>, _checks: wgpu::ShaderRuntimeChecks) -> DispatchShaderModule {
        let raw = match &desc.source {
            wgpu::ShaderSource::Wgsl(code) => self.core.wgsl(label(desc.label), code),
            #[allow(unreachable_patterns)]
            _ => self.core.unsupported("a shader that is not WGSL"),
        };
        DispatchShaderModule::custom(ShaderModule { raw, ctx: self.core.ctx.clone() })
    }

    unsafe fn create_shader_module_passthrough(&self, _desc: &wgpu::ShaderModuleDescriptorPassthrough<'_>) -> DispatchShaderModule {
        DispatchShaderModule::custom(ShaderModule { raw: self.core.unsupported("create_shader_module_passthrough"), ctx: self.core.ctx.clone() })
    }

    fn create_bind_group_layout(&self, desc: &wgpu::BindGroupLayoutDescriptor<'_>) -> DispatchBindGroupLayout {
        let mut entries = Vec::with_capacity(desc.entries.len());
        for e in desc.entries {
            let mut entry = WGPUBindGroupLayoutEntry {
                binding: e.binding,
                visibility: e.visibility.bits() as u64,
                bindingArraySize: e.count.map_or(0, |n| n.get()),
                ..Default::default()
            };
            match e.ty {
                wgpu::BindingType::Buffer { ty, has_dynamic_offset, min_binding_size } => {
                    entry.buffer = WGPUBufferBindingLayout {
                        r#type: match ty {
                            wgpu::BufferBindingType::Uniform => ffi::buffer_binding_type::UNIFORM,
                            wgpu::BufferBindingType::Storage { read_only: true } => ffi::buffer_binding_type::READ_ONLY_STORAGE,
                            wgpu::BufferBindingType::Storage { read_only: false } => ffi::buffer_binding_type::STORAGE,
                        },
                        hasDynamicOffset: conv::bool(has_dynamic_offset),
                        minBindingSize: min_binding_size.map_or(0, |s| s.get()),
                        ..Default::default()
                    }
                }
                wgpu::BindingType::Sampler(ty) => {
                    entry.sampler.r#type = match ty {
                        wgpu::SamplerBindingType::Filtering => ffi::sampler_binding_type::FILTERING,
                        wgpu::SamplerBindingType::NonFiltering => ffi::sampler_binding_type::NON_FILTERING,
                        wgpu::SamplerBindingType::Comparison => ffi::sampler_binding_type::COMPARISON,
                    }
                }
                wgpu::BindingType::Texture { sample_type, view_dimension, multisampled } => {
                    entry.texture = WGPUTextureBindingLayout {
                        sampleType: match sample_type {
                            wgpu::TextureSampleType::Float { filterable: true } => ffi::texture_sample_type::FLOAT,
                            wgpu::TextureSampleType::Float { filterable: false } => ffi::texture_sample_type::UNFILTERABLE_FLOAT,
                            wgpu::TextureSampleType::Depth => ffi::texture_sample_type::DEPTH,
                            wgpu::TextureSampleType::Sint => ffi::texture_sample_type::SINT,
                            wgpu::TextureSampleType::Uint => ffi::texture_sample_type::UINT,
                        },
                        viewDimension: conv::view_dimension(view_dimension),
                        multisampled: conv::bool(multisampled),
                        ..Default::default()
                    }
                }
                wgpu::BindingType::StorageTexture { access, format, view_dimension } => {
                    entry.storageTexture = WGPUStorageTextureBindingLayout {
                        access: match access {
                            wgpu::StorageTextureAccess::WriteOnly => ffi::storage_texture_access::WRITE_ONLY,
                            wgpu::StorageTextureAccess::ReadOnly => ffi::storage_texture_access::READ_ONLY,
                            wgpu::StorageTextureAccess::ReadWrite => ffi::storage_texture_access::READ_WRITE,
                            _ => {
                                self.core.unsupported("StorageTextureAccess::Atomic");
                                ffi::storage_texture_access::READ_WRITE
                            }
                        },
                        format: conv::texture_format(format),
                        viewDimension: conv::view_dimension(view_dimension),
                        ..Default::default()
                    }
                }
                #[allow(unreachable_patterns)]
                _ => {
                    // Acceleration structures, external textures: the entry stays unused (and the error is said).
                    self.core.unsupported(&format!("the binding type {:?}", e.ty));
                }
            }
            entries.push(entry);
        }
        let d = WGPUBindGroupLayoutDescriptor { label: label(desc.label), entryCount: entries.len(), entries: entries.as_ptr(), ..Default::default() };
        let raw = Raw::owned(unsafe { wgpuDeviceCreateBindGroupLayout(self.raw(), &d) });
        DispatchBindGroupLayout::custom(BindGroupLayout { raw })
    }

    fn create_bind_group(&self, desc: &wgpu::BindGroupDescriptor<'_>) -> DispatchBindGroup {
        let mut entries = Vec::with_capacity(desc.entries.len());
        for e in desc.entries {
            let mut entry = WGPUBindGroupEntry { binding: e.binding, ..Default::default() };
            match &e.resource {
                wgpu::BindingResource::Buffer(b) => {
                    entry.buffer = b.buffer.as_custom::<Buffer>().map_or(core::ptr::null_mut(), |b| b.raw.ptr());
                    entry.offset = b.offset;
                    entry.size = b.size.map_or(WGPU_WHOLE_SIZE, |s| s.get());
                }
                wgpu::BindingResource::Sampler(s) => entry.sampler = s.as_custom::<Sampler>().map_or(core::ptr::null_mut(), |s| s.raw.ptr()),
                wgpu::BindingResource::TextureView(v) => entry.textureView = v.as_custom::<TextureView>().map_or(core::ptr::null_mut(), |v| v.raw.ptr()),
                #[allow(unreachable_patterns)]
                other => {
                    // The entry is left out: the browser says the group misses it.
                    self.core.unsupported(&format!("the binding resource {other:?}"));
                    continue;
                }
            }
            entries.push(entry);
        }
        let layout = desc.layout.as_custom::<BindGroupLayout>().map_or(core::ptr::null_mut(), |l| l.raw.ptr());
        let d = WGPUBindGroupDescriptor { label: label(desc.label), layout, entryCount: entries.len(), entries: entries.as_ptr(), ..Default::default() };
        DispatchBindGroup::custom(BindGroup { raw: Raw::owned(unsafe { wgpuDeviceCreateBindGroup(self.raw(), &d) }) })
    }

    fn create_pipeline_layout(&self, desc: &wgpu::PipelineLayoutDescriptor<'_>) -> DispatchPipelineLayout {
        let layouts: Vec<WGPUBindGroupLayout> = desc
            .bind_group_layouts
            .iter()
            .map(|l| l.and_then(|l| l.as_custom::<BindGroupLayout>()).map_or(core::ptr::null_mut(), |l| l.raw.ptr()))
            .collect();
        let d = WGPUPipelineLayoutDescriptor {
            label: label(desc.label),
            bindGroupLayoutCount: layouts.len(),
            bindGroupLayouts: layouts.as_ptr(),
            immediateSize: desc.immediate_size,
            ..Default::default()
        };
        DispatchPipelineLayout::custom(PipelineLayout { raw: Raw::owned(unsafe { wgpuDeviceCreatePipelineLayout(self.raw(), &d) }) })
    }

    fn create_render_pipeline(&self, desc: &wgpu::RenderPipelineDescriptor<'_>) -> DispatchRenderPipeline {
        if desc.primitive.polygon_mode != wgpu::PolygonMode::Fill {
            self.core.unsupported("PolygonMode other than Fill");
        }
        if desc.primitive.conservative {
            self.core.unsupported("conservative rasterization");
        }
        if desc.multiview_mask.is_some() {
            self.core.unsupported("multiview");
        }
        let vertex_constants = constants(&desc.vertex.compilation_options);
        let attributes: Vec<Vec<WGPUVertexAttribute>> = desc
            .vertex
            .buffers
            .iter()
            .map(|b| {
                b.as_ref().map_or_else(Vec::new, |b| {
                    b.attributes
                        .iter()
                        .map(|a| WGPUVertexAttribute { format: conv::vertex_format(a.format), offset: a.offset, shaderLocation: a.shader_location, ..Default::default() })
                        .collect()
                })
            })
            .collect();
        let buffers: Vec<WGPUVertexBufferLayout> = desc
            .vertex
            .buffers
            .iter()
            .zip(&attributes)
            .map(|(b, attrs)| match b {
                Some(b) => WGPUVertexBufferLayout {
                    stepMode: conv::step_mode(b.step_mode),
                    arrayStride: b.array_stride,
                    attributeCount: attrs.len(),
                    attributes: attrs.as_ptr(),
                    ..Default::default()
                },
                // A hole: webgpu.h's "not used" (VertexStepMode_Undefined with no attributes).
                None => WGPUVertexBufferLayout::default(),
            })
            .collect();
        let vertex = WGPUVertexState {
            module: module_of(desc.vertex.module),
            entryPoint: label(desc.vertex.entry_point),
            constantCount: vertex_constants.len(),
            constants: vertex_constants.as_ptr(),
            bufferCount: buffers.len(),
            buffers: buffers.as_ptr(),
            ..Default::default()
        };
        let primitive = WGPUPrimitiveState {
            topology: conv::topology(desc.primitive.topology),
            stripIndexFormat: desc.primitive.strip_index_format.map_or(ffi::index_format::UNDEFINED, conv::index_format),
            frontFace: conv::front_face(desc.primitive.front_face),
            cullMode: conv::cull_mode(desc.primitive.cull_mode),
            unclippedDepth: conv::bool(desc.primitive.unclipped_depth),
            ..Default::default()
        };
        let depth_stencil = desc.depth_stencil.as_ref().map(|d| WGPUDepthStencilState {
            format: conv::texture_format(d.format),
            depthWriteEnabled: match d.depth_write_enabled {
                Some(true) => ffi::optional_bool::TRUE,
                Some(false) => ffi::optional_bool::FALSE,
                None => ffi::optional_bool::UNDEFINED,
            },
            depthCompare: d.depth_compare.map_or(ffi::compare_function::UNDEFINED, conv::compare),
            stencilFront: stencil_face(d.stencil.front),
            stencilBack: stencil_face(d.stencil.back),
            stencilReadMask: d.stencil.read_mask,
            stencilWriteMask: d.stencil.write_mask,
            depthBias: d.bias.constant,
            depthBiasSlopeScale: d.bias.slope_scale,
            depthBiasClamp: d.bias.clamp,
            ..Default::default()
        });
        let multisample = WGPUMultisampleState {
            count: desc.multisample.count,
            mask: desc.multisample.mask as u32,
            alphaToCoverageEnabled: conv::bool(desc.multisample.alpha_to_coverage_enabled),
            ..Default::default()
        };
        let fragment_constants = desc.fragment.as_ref().map(|f| constants(&f.compilation_options)).unwrap_or_default();
        let blends: Vec<Option<WGPUBlendState>> = desc
            .fragment
            .as_ref()
            .map(|f| f.targets.iter().map(|t| t.as_ref().and_then(|t| t.blend).map(|b| WGPUBlendState { color: blend(b.color), alpha: blend(b.alpha) })).collect())
            .unwrap_or_default();
        let targets: Vec<WGPUColorTargetState> = desc
            .fragment
            .as_ref()
            .map(|f| {
                f.targets
                    .iter()
                    .zip(&blends)
                    .map(|(t, b)| match t {
                        Some(t) => WGPUColorTargetState {
                            format: conv::texture_format(t.format),
                            blend: b.as_ref().map_or(core::ptr::null(), |b| b as *const _),
                            writeMask: t.write_mask.bits() as u64,
                            ..Default::default()
                        },
                        // A hole: format Undefined.
                        None => WGPUColorTargetState { writeMask: 0, ..Default::default() },
                    })
                    .collect()
            })
            .unwrap_or_default();
        let fragment = desc.fragment.as_ref().map(|f| WGPUFragmentState {
            module: module_of(f.module),
            entryPoint: label(f.entry_point),
            constantCount: fragment_constants.len(),
            constants: fragment_constants.as_ptr(),
            targetCount: targets.len(),
            targets: targets.as_ptr(),
            ..Default::default()
        });
        let d = WGPURenderPipelineDescriptor {
            label: label(desc.label),
            layout: layout_of(desc.layout),
            vertex,
            primitive,
            depthStencil: depth_stencil.as_ref().map_or(core::ptr::null(), |d| d as *const _),
            multisample,
            fragment: fragment.as_ref().map_or(core::ptr::null(), |f| f as *const _),
            ..Default::default()
        };
        DispatchRenderPipeline::custom(RenderPipeline { raw: Raw::owned(unsafe { wgpuDeviceCreateRenderPipeline(self.raw(), &d) }) })
    }

    fn create_mesh_pipeline(&self, desc: &wgpu::MeshPipelineDescriptor<'_>) -> DispatchRenderPipeline {
        // An invalid pipeline: from the invalid module that says why.
        let module = self.core.unsupported("mesh shaders");
        let vertex = WGPUVertexState { module: module.ptr(), ..Default::default() };
        let d = WGPURenderPipelineDescriptor { label: label(desc.label), vertex, ..Default::default() };
        DispatchRenderPipeline::custom(RenderPipeline { raw: Raw::owned(unsafe { wgpuDeviceCreateRenderPipeline(self.raw(), &d) }) })
    }

    fn create_compute_pipeline(&self, desc: &wgpu::ComputePipelineDescriptor<'_>) -> DispatchComputePipeline {
        let constants = constants(&desc.compilation_options);
        let d = WGPUComputePipelineDescriptor {
            label: label(desc.label),
            layout: layout_of(desc.layout),
            compute: WGPUComputeState {
                module: module_of(desc.module),
                entryPoint: label(desc.entry_point),
                constantCount: constants.len(),
                constants: constants.as_ptr(),
                ..Default::default()
            },
            ..Default::default()
        };
        DispatchComputePipeline::custom(ComputePipeline { raw: Raw::owned(unsafe { wgpuDeviceCreateComputePipeline(self.raw(), &d) }) })
    }

    unsafe fn create_pipeline_cache(&self, _desc: &wgpu::PipelineCacheDescriptor<'_>) -> DispatchPipelineCache {
        self.core.unsupported("pipeline caches");
        DispatchPipelineCache::custom(PipelineCache)
    }

    fn create_buffer(&self, desc: &wgpu::BufferDescriptor<'_>) -> DispatchBuffer {
        let d = WGPUBufferDescriptor {
            label: label(desc.label),
            usage: desc.usage.bits() as u64,
            size: desc.size,
            mappedAtCreation: conv::bool(desc.mapped_at_creation),
            ..Default::default()
        };
        if !WEB_BUFFER_USAGES.contains(desc.usage) {
            self.core.unsupported(&format!("the buffer usages {:?}", desc.usage - WEB_BUFFER_USAGES));
        }
        let raw = Raw::owned(unsafe { wgpuDeviceCreateBuffer(self.raw(), &d) });
        DispatchBuffer::custom(Buffer { raw, core: self.core.clone() })
    }

    fn create_texture(&self, desc: &wgpu::TextureDescriptor<'_>) -> DispatchTexture {
        if !WEB_TEXTURE_USAGES.contains(desc.usage) {
            self.core.unsupported(&format!("the texture usages {:?}", desc.usage - WEB_TEXTURE_USAGES));
        }
        let view_formats: Vec<u32> = desc.view_formats.iter().map(|&f| conv::texture_format(f)).collect();
        let d = WGPUTextureDescriptor {
            label: label(desc.label),
            usage: desc.usage.bits() as u64,
            dimension: conv::texture_dimension(desc.dimension),
            size: conv::extent(desc.size),
            format: conv::texture_format(desc.format),
            mipLevelCount: desc.mip_level_count,
            sampleCount: desc.sample_count,
            viewFormatCount: view_formats.len(),
            viewFormats: view_formats.as_ptr(),
            ..Default::default()
        };
        DispatchTexture::custom(Texture { raw: Raw::owned(unsafe { wgpuDeviceCreateTexture(self.raw(), &d) }) })
    }

    fn create_external_texture(&self, _desc: &wgpu::ExternalTextureDescriptor<'_>, _planes: &[&wgpu::TextureView]) -> DispatchExternalTexture {
        self.core.unsupported("external textures");
        DispatchExternalTexture::custom(ExternalTexture)
    }

    fn create_blas(&self, _desc: &wgpu::CreateBlasDescriptor<'_>, _sizes: wgpu::BlasGeometrySizeDescriptors) -> (Option<u64>, DispatchBlas) {
        self.core.unsupported("acceleration structures (BLAS)");
        (None, DispatchBlas::custom(Blas))
    }

    fn create_tlas(&self, _desc: &wgpu::CreateTlasDescriptor<'_>) -> DispatchTlas {
        self.core.unsupported("acceleration structures (TLAS)");
        DispatchTlas::custom(Tlas)
    }

    fn create_sampler(&self, desc: &wgpu::SamplerDescriptor<'_>) -> DispatchSampler {
        if desc.border_color.is_some() {
            self.core.unsupported("sampler border colours (AddressMode::ClampToBorder)");
        }
        let d = WGPUSamplerDescriptor {
            label: label(desc.label),
            addressModeU: conv::address_mode(desc.address_mode_u),
            addressModeV: conv::address_mode(desc.address_mode_v),
            addressModeW: conv::address_mode(desc.address_mode_w),
            magFilter: conv::filter_mode(desc.mag_filter),
            minFilter: conv::filter_mode(desc.min_filter),
            mipmapFilter: conv::mipmap_filter_mode(desc.mipmap_filter),
            lodMinClamp: desc.lod_min_clamp,
            lodMaxClamp: desc.lod_max_clamp,
            compare: desc.compare.map_or(ffi::compare_function::UNDEFINED, conv::compare),
            maxAnisotropy: desc.anisotropy_clamp,
            ..Default::default()
        };
        DispatchSampler::custom(Sampler { raw: Raw::owned(unsafe { wgpuDeviceCreateSampler(self.raw(), &d) }) })
    }

    fn create_query_set(&self, desc: &wgpu::QuerySetDescriptor<'_>) -> DispatchQuerySet {
        let ty = match desc.ty {
            wgpu::QueryType::Occlusion => ffi::query_type::OCCLUSION,
            wgpu::QueryType::Timestamp => ffi::query_type::TIMESTAMP,
            #[allow(unreachable_patterns)]
            other => {
                self.core.unsupported(&format!("the query type {other:?}"));
                ffi::query_type::UNDEFINED
            }
        };
        let d = WGPUQuerySetDescriptor { label: label(desc.label), r#type: ty, count: desc.count, ..Default::default() };
        DispatchQuerySet::custom(QuerySet { raw: Raw::owned(unsafe { wgpuDeviceCreateQuerySet(self.raw(), &d) }) })
    }

    fn create_command_encoder(&self, desc: &wgpu::CommandEncoderDescriptor<'_>) -> DispatchCommandEncoder {
        let d = WGPUCommandEncoderDescriptor { label: label(desc.label), ..Default::default() };
        let raw = Raw::owned(unsafe { wgpuDeviceCreateCommandEncoder(self.raw(), &d) });
        DispatchCommandEncoder::custom(CommandEncoder { raw, core: self.core.clone() })
    }

    fn create_render_bundle_encoder(&self, desc: &wgpu::RenderBundleEncoderDescriptor<'_>) -> DispatchRenderBundleEncoder {
        if desc.multiview.is_some() {
            self.core.unsupported("multiview");
        }
        let formats: Vec<u32> = desc.color_formats.iter().map(|f| f.map_or(ffi::texture_format::UNDEFINED, conv::texture_format)).collect();
        let d = WGPURenderBundleEncoderDescriptor {
            label: label(desc.label),
            colorFormatCount: formats.len(),
            colorFormats: formats.as_ptr(),
            depthStencilFormat: desc.depth_stencil.map_or(ffi::texture_format::UNDEFINED, |d| conv::texture_format(d.format)),
            sampleCount: desc.sample_count,
            depthReadOnly: conv::bool(desc.depth_stencil.is_some_and(|d| d.depth_read_only)),
            stencilReadOnly: conv::bool(desc.depth_stencil.is_some_and(|d| d.stencil_read_only)),
            ..Default::default()
        };
        let raw = Raw::owned(unsafe { wgpuDeviceCreateRenderBundleEncoder(self.raw(), &d) });
        DispatchRenderBundleEncoder::custom(RenderBundleEncoder { raw })
    }

    fn set_device_lost_callback(&self, callback: BoxDeviceLostCallback) {
        self.core.sink.set_lost_callback(callback);
    }

    fn on_uncaptured_error(&self, handler: Arc<dyn wgpu::UncapturedErrorHandler>) {
        *self.core.sink.handler.lock().unwrap() = Some(handler);
    }

    fn push_error_scope(&self, filter: wgpu::ErrorFilter) -> u32 {
        // wgpu gives the index back to pop the scope; webgpu.h's scopes are a stack: none is needed.
        unsafe { wgpuDevicePushErrorScope(self.raw(), conv::error_filter(filter)) };
        0
    }

    fn pop_error_scope(&self, _index: u32) -> Pin<Box<dyn PopErrorScopeFuture>> {
        type Popped = Result<(WGPUErrorType, String), String>;
        unsafe extern "C" fn on_pop(status: WGPUPopErrorScopeStatus, kind: WGPUErrorType, message: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
            let slot = unsafe { Slot::<Popped>::from_userdata(ud) };
            slot.put(if status == ffi::pop_error_scope_status::SUCCESS { Ok((kind, conv::string(message))) } else { Err(conv::string(message)) });
        }
        let slot = Slot::<Popped>::new();
        let info = WGPUPopErrorScopeCallbackInfo { mode: MODE, callback: Some(on_pop), userdata1: slot.userdata(), ..Default::default() };
        // Asked for now (wgpu pops a dropped guard's scope with a future it drops), answered when awaited or polled.
        let future = unsafe { wgpuDevicePopErrorScope(self.raw(), info) };
        Box::pin(Answer::new(&self.core.ctx, future, slot, |_, r| match r {
            Ok(Ok((kind, message))) => error(kind, message),
            Ok(Err(why)) => error(ffi::error_type::VALIDATION, format!("popping the error scope: {why}")),
            Err(why) => error(ffi::error_type::INTERNAL, why),
        }))
    }

    unsafe fn start_graphics_debugger_capture(&self) {}

    unsafe fn stop_graphics_debugger_capture(&self) {}

    fn poll(&self, poll_type: wgpu::wgt::PollType<u64>) -> Result<wgpu::PollStatus, wgpu::PollError> {
        let ctx = &self.core.ctx;
        match poll_type {
            wgpu::wgt::PollType::Poll => {
                ctx.process_events();
                Ok(if ctx.pending_empty() { wgpu::PollStatus::QueueEmpty } else { wgpu::PollStatus::Poll })
            }
            wgpu::wgt::PollType::Wait { timeout, .. } => {
                // The index wgpu gives is ours, and each is before now: wait for everything submitted so far (and
                // every callback asked for before it).
                work_done(&self.core, Box::new(|()| {}));
                let all = ctx.wait_pending(timeout.map(|t| Instant::now() + t));
                ctx.process_events();
                match all {
                    Ok(()) => Ok(wgpu::PollStatus::WaitSucceeded),
                    Err(Waited::TimedOut) => Err(wgpu::PollError::Timeout),
                    // The worker is gone: nothing more will be done, the device is lost.
                    Err(_) => {
                        self.core.sink.lose(wgpu::DeviceLostReason::Unknown, "the GPU worker is gone".into());
                        Ok(wgpu::PollStatus::WaitSucceeded)
                    }
                }
            }
        }
    }

    fn get_internal_counters(&self) -> wgpu::InternalCounters {
        Default::default()
    }

    fn generate_allocator_report(&self) -> Option<wgpu::AllocatorReport> {
        None
    }

    fn destroy(&self) {
        unsafe { wgpuDeviceDestroy(self.raw()) }
    }
}

// --- the queue ----------------------------------------------------------------------------------------------------

/// Asks for `callback` when the work submitted so far is done (or the worker is gone).
pub fn work_done(core: &DeviceCore, callback: Box<dyn FnOnce(()) + Send>) {
    unsafe extern "C" fn on_done(_: WGPUQueueWorkDoneStatus, _: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
        unsafe { Once::<()>::from_userdata(ud) }.call(());
    }
    core.ctx.on(callback, (), |ud| {
        let info = WGPUQueueWorkDoneCallbackInfo { mode: MODE, callback: Some(on_done), userdata1: ud, ..Default::default() };
        unsafe { wgpuQueueOnSubmittedWorkDone(core.queue.ptr(), info) }
    });
}

#[derive(Debug)]
pub struct Queue {
    core: Arc<DeviceCore>,
    index: AtomicU64,
}

impl QueueInterface for Queue {
    fn write_buffer(&self, buffer: &DispatchBuffer, offset: wgpu::BufferAddress, data: &[u8]) {
        let b = buffer.as_custom::<Buffer>().map_or(core::ptr::null_mut(), |b| b.raw.ptr());
        unsafe { wgpuQueueWriteBuffer(self.core.queue.ptr(), b, offset, data.as_ptr().cast(), data.len()) }
    }

    fn create_staging_buffer(&self, size: wgpu::BufferSize) -> Option<DispatchQueueWriteBuffer> {
        Some(DispatchQueueWriteBuffer::custom(StagingBuffer(vec![0; size.get() as usize])))
    }

    fn validate_write_buffer(&self, _buffer: &DispatchBuffer, _offset: wgpu::BufferAddress, _size: wgpu::BufferSize) -> Option<()> {
        // The browser validates (its error goes to the scopes).
        Some(())
    }

    fn write_staging_buffer(&self, buffer: &DispatchBuffer, offset: wgpu::BufferAddress, staging_buffer: &DispatchQueueWriteBuffer) {
        if let Some(s) = staging_buffer.as_custom::<StagingBuffer>() {
            self.write_buffer(buffer, offset, &s.0);
        }
    }

    fn write_texture(&self, texture: wgpu::TexelCopyTextureInfo<'_>, data: &[u8], data_layout: wgpu::TexelCopyBufferLayout, size: wgpu::Extent3d) {
        let dst = texture_copy(&texture);
        let layout = conv::buffer_layout(data_layout);
        unsafe { wgpuQueueWriteTexture(self.core.queue.ptr(), &dst, data.as_ptr().cast(), data.len(), &layout, &conv::extent(size)) }
    }

    fn submit(&self, command_buffers: &mut dyn Iterator<Item = DispatchCommandBuffer>) -> u64 {
        let buffers: Vec<DispatchCommandBuffer> = command_buffers.collect();
        let raws: Vec<WGPUCommandBuffer> = buffers.iter().filter_map(|b| b.as_custom::<CommandBuffer>()).map(|b| b.raw.ptr()).collect();
        unsafe { wgpuQueueSubmit(self.core.queue.ptr(), raws.len(), raws.as_ptr()) };
        self.index.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn get_timestamp_period(&self) -> f32 {
        // WebGPU's timestamps are nanoseconds.
        1.0
    }

    fn on_submitted_work_done(&self, callback: BoxSubmittedWorkDoneCallback) {
        work_done(&self.core, Box::new(move |()| callback()));
    }

    fn compact_blas(&self, _blas: &DispatchBlas) -> (Option<u64>, DispatchBlas) {
        self.core.unsupported("acceleration structures (compact_blas)");
        (None, DispatchBlas::custom(Blas))
    }

    fn present(&self, detail: &DispatchSurfaceOutputDetail) {
        if let Some(d) = detail.as_custom::<crate::surface::OutputDetail>() {
            d.present();
        }
    }
}

/// A texture copy's place (the texture, a mip level, an origin, an aspect).
pub fn texture_copy(t: &wgpu::TexelCopyTextureInfo<'_>) -> WGPUTexelCopyTextureInfo {
    WGPUTexelCopyTextureInfo {
        texture: t.texture.as_custom::<Texture>().map_or(core::ptr::null_mut(), |t| t.raw.ptr()),
        mipLevel: t.mip_level,
        origin: conv::origin(t.origin),
        aspect: conv::aspect(t.aspect),
    }
}

/// A buffer copy's place.
pub fn buffer_copy(b: &wgpu::TexelCopyBufferInfo<'_>) -> WGPUTexelCopyBufferInfo {
    WGPUTexelCopyBufferInfo { layout: conv::buffer_layout(b.layout), buffer: b.buffer.as_custom::<Buffer>().map_or(core::ptr::null_mut(), |b| b.raw.ptr()) }
}
