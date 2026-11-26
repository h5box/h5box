//! The objects a device makes, and the encoders. Most are a reference to libwebgpu's object; what WebGPU does not
//! have is reported as device.rs's top says (a validation error, in order) and its object is a stand-in.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use crate::context::{Answer, Context, MODE, Once, Slot};
use crate::conv::{self, label, view};
use crate::device::{DeviceCore, buffer_copy, texture_copy};
use crate::ffi::{self, *};
use crate::raw::Raw;
use core::ops::Range;
use core::pin::Pin;
use core::ptr::NonNull;
use std::sync::Arc;
use wgpu::custom::*;

macro_rules! plain {
    ($($name:ident($t:ident): $interface:ident),* $(,)?) => {
        $(
            #[derive(Debug)]
            pub struct $name {
                pub raw: Raw<ffi::$t>,
            }
            impl $interface for $name {}
        )*
    };
}

plain!(
    BindGroupLayout(WGPUBindGroupLayoutImpl): BindGroupLayoutInterface,
    BindGroup(WGPUBindGroupImpl): BindGroupInterface,
    TextureView(WGPUTextureViewImpl): TextureViewInterface,
    Sampler(WGPUSamplerImpl): SamplerInterface,
    PipelineLayout(WGPUPipelineLayoutImpl): PipelineLayoutInterface,
    CommandBuffer(WGPUCommandBufferImpl): CommandBufferInterface,
    RenderBundle(WGPURenderBundleImpl): RenderBundleInterface,
);

fn raw_of<T: crate::raw::Object, D: 'static>(d: Option<&D>, get: impl FnOnce(&D) -> Option<*mut T>) -> *mut T {
    d.and_then(get).unwrap_or(core::ptr::null_mut())
}

fn buffer(b: &DispatchBuffer) -> WGPUBuffer {
    raw_of(Some(b), |b| b.as_custom::<Buffer>().map(|b| b.raw.ptr()))
}

fn bind_group(g: Option<&DispatchBindGroup>) -> WGPUBindGroup {
    raw_of(g, |g| g.as_custom::<BindGroup>().map(|g| g.raw.ptr()))
}

fn query_set(q: &DispatchQuerySet) -> WGPUQuerySet {
    raw_of(Some(q), |q| q.as_custom::<QuerySet>().map(|q| q.raw.ptr()))
}

/// What a buffer argument of `size: None` means: the rest of the buffer from `offset`.
fn rest(b: WGPUBuffer, offset: u64, size: Option<u64>) -> u64 {
    size.unwrap_or_else(|| if b.is_null() { 0 } else { unsafe { wgpuBufferGetSize(b) }.saturating_sub(offset) })
}

// --- what WebGPU does not have ------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct PipelineCache;

impl PipelineCacheInterface for PipelineCache {
    fn get_data(&self) -> Option<Vec<u8>> {
        None
    }
}

#[derive(Debug)]
pub struct ExternalTexture;

impl ExternalTextureInterface for ExternalTexture {
    fn destroy(&self) {}
}

#[derive(Debug)]
pub struct Blas;

impl BlasInterface for Blas {
    fn prepare_compact_async(&self, callback: BlasCompactCallback) {
        callback(Err(wgpu::BlasAsyncError));
    }

    fn ready_for_compaction(&self) -> bool {
        false
    }
}

#[derive(Debug)]
pub struct Tlas;

impl TlasInterface for Tlas {}

// --- shader modules, pipelines ------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct ShaderModule {
    pub raw: Raw<WGPUShaderModuleImpl>,
    pub ctx: Context,
}

type Messages = Result<Vec<wgpu::CompilationMessage>, String>;

unsafe extern "C" fn on_compilation_info(status: WGPUCompilationInfoRequestStatus, info: *const WGPUCompilationInfo, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
    let slot = unsafe { Slot::<Messages>::from_userdata(ud) };
    if status != ffi::compilation_info_request_status::SUCCESS || info.is_null() {
        return slot.put(Err("no compilation info".into()));
    }
    let info = unsafe { &*info };
    let list = if info.messages.is_null() { &[][..] } else { unsafe { core::slice::from_raw_parts(info.messages, info.messageCount) } };
    slot.put(Ok(list
        .iter()
        .map(|m| wgpu::CompilationMessage {
            message: conv::string(m.message),
            message_type: match m.r#type {
                ffi::compilation_message_type::ERROR => wgpu::CompilationMessageType::Error,
                ffi::compilation_message_type::WARNING => wgpu::CompilationMessageType::Warning,
                _ => wgpu::CompilationMessageType::Info,
            },
            // webgpu.h's lines start at 1; 0: no place.
            location: (m.lineNum > 0).then(|| wgpu::SourceLocation {
                line_number: m.lineNum as u32,
                line_position: m.linePos as u32,
                offset: m.offset as u32,
                length: m.length as u32,
            }),
        })
        .collect()));
}

impl ShaderModuleInterface for ShaderModule {
    fn get_compilation_info(&self) -> Pin<Box<dyn ShaderCompilationInfoFuture>> {
        let slot = Slot::new();
        let info = WGPUCompilationInfoCallbackInfo { mode: MODE, callback: Some(on_compilation_info), userdata1: slot.userdata(), ..Default::default() };
        let future = unsafe { wgpuShaderModuleGetCompilationInfo(self.raw.ptr(), info) };
        Box::pin(Answer::new(&self.ctx, future, slot, |_, r: Result<Messages, String>| wgpu::CompilationInfo {
            messages: r.and_then(|m| m).unwrap_or_default(),
        }))
    }
}

#[derive(Debug)]
pub struct RenderPipeline {
    pub raw: Raw<WGPURenderPipelineImpl>,
}

impl RenderPipelineInterface for RenderPipeline {
    fn get_bind_group_layout(&self, index: u32) -> DispatchBindGroupLayout {
        DispatchBindGroupLayout::custom(BindGroupLayout { raw: Raw::owned(unsafe { wgpuRenderPipelineGetBindGroupLayout(self.raw.ptr(), index) }) })
    }
}

#[derive(Debug)]
pub struct ComputePipeline {
    pub raw: Raw<WGPUComputePipelineImpl>,
}

impl ComputePipelineInterface for ComputePipeline {
    fn get_bind_group_layout(&self, index: u32) -> DispatchBindGroupLayout {
        DispatchBindGroupLayout::custom(BindGroupLayout { raw: Raw::owned(unsafe { wgpuComputePipelineGetBindGroupLayout(self.raw.ptr(), index) }) })
    }
}

// --- buffers, textures, query sets --------------------------------------------------------------------------------

#[derive(Debug)]
pub struct Buffer {
    pub raw: Raw<WGPUBufferImpl>,
    pub core: Arc<DeviceCore>,
}

type MapAnswer = Result<(), wgpu::BufferAsyncError>;

unsafe extern "C" fn on_map(status: WGPUMapAsyncStatus, _: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
    let once = unsafe { Once::<MapAnswer>::from_userdata(ud) };
    once.call(if status == ffi::map_async_status::SUCCESS { Ok(()) } else { Err(wgpu::BufferAsyncError) });
}

impl BufferInterface for Buffer {
    fn map_async(&self, mode: wgpu::MapMode, range: Range<wgpu::BufferAddress>, callback: BufferMapCallback) {
        let mode = match mode {
            wgpu::MapMode::Read => ffi::map_mode::READ,
            wgpu::MapMode::Write => ffi::map_mode::WRITE,
        };
        let raw = self.raw.ptr();
        self.core.ctx.on(callback, Err(wgpu::BufferAsyncError), |ud| {
            let info = WGPUBufferMapCallbackInfo { mode: MODE, callback: Some(on_map), userdata1: ud, ..Default::default() };
            unsafe { wgpuBufferMapAsync(raw, mode, range.start as usize, (range.end - range.start) as usize, info) }
        });
    }

    fn get_mapped_range(&self, sub_range: Range<wgpu::BufferAddress>) -> Result<DispatchBufferMappedRange, wgpu::MapRangeError> {
        // wgpu has checked the range against the one mapped. libwebgpu gives a write map's copy as mutable, a read
        // map's as const (only read: wgpu's contract).
        let (offset, len) = (sub_range.start as usize, (sub_range.end - sub_range.start) as usize);
        let raw = self.raw.ptr();
        let mut p = unsafe { wgpuBufferGetMappedRange(raw, offset, len) };
        if p.is_null() {
            p = unsafe { wgpuBufferGetConstMappedRange(raw, offset, len) };
        }
        Ok(DispatchBufferMappedRange::custom(MappedRange::new(p.cast(), len)))
    }

    fn unmap(&self) {
        unsafe { wgpuBufferUnmap(self.raw.ptr()) }
    }

    fn destroy(&self) {
        unsafe { wgpuBufferDestroy(self.raw.ptr()) }
    }
}

/// A mapped range: libwebgpu's copy in this process's memory (sent to the GPU worker at unmap for a write map).
#[derive(Debug)]
pub struct MappedRange {
    ptr: NonNull<u8>,
    len: usize,
    /// When libwebgpu has no copy (the buffer was lost or destroyed meanwhile, as the device can be on another
    /// thread): this, zeros, read and written to no effect. wgpu's MapRangeError cannot be made outside wgpu.
    _none: Vec<u8>,
}

// SAFETY: the memory is the process's, and wgpu hands out the views by its own rules (no aliasing ones).
unsafe impl Send for MappedRange {}
unsafe impl Sync for MappedRange {}

impl MappedRange {
    fn new(p: *mut u8, len: usize) -> Self {
        match NonNull::new(p) {
            Some(ptr) => Self { ptr, len, _none: Vec::new() },
            None => {
                let mut none = vec![0; len];
                Self { ptr: NonNull::new(none.as_mut_ptr()).unwrap_or(NonNull::dangling()), len, _none: none }
            }
        }
    }
}

impl BufferMappedRangeInterface for MappedRange {
    fn len(&self) -> usize {
        self.len
    }

    unsafe fn read_slice(&self) -> &[u8] {
        unsafe { core::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }

    unsafe fn write_slice(&mut self) -> wgpu::WriteOnly<'_, [u8]> {
        unsafe { wgpu::WriteOnly::new(NonNull::slice_from_raw_parts(self.ptr, self.len)) }
    }
}

/// queue.write_buffer_with()'s staging: here, then one write_buffer.
#[derive(Debug)]
pub struct StagingBuffer(pub Vec<u8>);

impl QueueWriteBufferInterface for StagingBuffer {
    fn len(&self) -> usize {
        self.0.len()
    }

    unsafe fn write_slice(&mut self) -> wgpu::WriteOnly<'_, [u8]> {
        wgpu::WriteOnly::from_mut(&mut self.0[..])
    }
}

#[derive(Debug)]
pub struct Texture {
    pub raw: Raw<WGPUTextureImpl>,
}

impl TextureInterface for Texture {
    fn create_view(&self, desc: &wgpu::TextureViewDescriptor<'_>) -> DispatchTextureView {
        let d = WGPUTextureViewDescriptor {
            label: label(desc.label),
            format: desc.format.map_or(ffi::texture_format::UNDEFINED, conv::texture_format),
            dimension: desc.dimension.map_or(ffi::texture_view_dimension::UNDEFINED, conv::view_dimension),
            baseMipLevel: desc.base_mip_level,
            mipLevelCount: desc.mip_level_count.unwrap_or(u32::MAX),
            baseArrayLayer: desc.base_array_layer,
            arrayLayerCount: desc.array_layer_count.unwrap_or(u32::MAX),
            aspect: conv::aspect(desc.aspect),
            usage: desc.usage.map_or(0, |u| u.bits() as u64),
            ..Default::default()
        };
        DispatchTextureView::custom(TextureView { raw: Raw::owned(unsafe { wgpuTextureCreateView(self.raw.ptr(), &d) }) })
    }

    fn destroy(&self) {
        unsafe { wgpuTextureDestroy(self.raw.ptr()) }
    }
}

#[derive(Debug)]
pub struct QuerySet {
    pub raw: Raw<WGPUQuerySetImpl>,
}

impl QuerySetInterface for QuerySet {
    fn destroy(&self) {
        unsafe { wgpuQuerySetDestroy(self.raw.ptr()) }
    }
}

// --- the command encoder ------------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct CommandEncoder {
    pub raw: Raw<WGPUCommandEncoderImpl>,
    pub core: Arc<DeviceCore>,
}

fn timestamps(q: &wgpu::QuerySet, beginning: Option<u32>, end: Option<u32>) -> Option<WGPUPassTimestampWrites> {
    q.as_custom::<QuerySet>().map(|q| WGPUPassTimestampWrites {
        querySet: q.raw.ptr(),
        beginningOfPassWriteIndex: beginning.unwrap_or(u32::MAX),
        endOfPassWriteIndex: end.unwrap_or(u32::MAX),
        ..Default::default()
    })
}

fn load<V>(op: wgpu::LoadOp<V>) -> (u32, Option<V>) {
    match op {
        wgpu::LoadOp::Clear(v) => (ffi::load_op::CLEAR, Some(v)),
        wgpu::LoadOp::Load => (ffi::load_op::LOAD, None),
        // WebGPU has no "don't care": a clear (to the default value) leaves as little to load.
        wgpu::LoadOp::DontCare(_) => (ffi::load_op::CLEAR, None),
    }
}

fn store(op: wgpu::StoreOp) -> u32 {
    match op {
        wgpu::StoreOp::Store => ffi::store_op::STORE,
        wgpu::StoreOp::Discard => ffi::store_op::DISCARD,
    }
}

impl CommandEncoderInterface for CommandEncoder {
    fn copy_buffer_to_buffer(&self, source: &DispatchBuffer, source_offset: wgpu::BufferAddress, destination: &DispatchBuffer, destination_offset: wgpu::BufferAddress, copy_size: Option<wgpu::BufferAddress>) {
        let (s, d) = (buffer(source), buffer(destination));
        let size = rest(s, source_offset, copy_size);
        unsafe { wgpuCommandEncoderCopyBufferToBuffer(self.raw.ptr(), s, source_offset, d, destination_offset, size) }
    }

    fn copy_buffer_to_texture(&self, source: wgpu::TexelCopyBufferInfo<'_>, destination: wgpu::TexelCopyTextureInfo<'_>, copy_size: wgpu::Extent3d) {
        unsafe { wgpuCommandEncoderCopyBufferToTexture(self.raw.ptr(), &buffer_copy(&source), &texture_copy(&destination), &conv::extent(copy_size)) }
    }

    fn copy_texture_to_buffer(&self, source: wgpu::TexelCopyTextureInfo<'_>, destination: wgpu::TexelCopyBufferInfo<'_>, copy_size: wgpu::Extent3d) {
        unsafe { wgpuCommandEncoderCopyTextureToBuffer(self.raw.ptr(), &texture_copy(&source), &buffer_copy(&destination), &conv::extent(copy_size)) }
    }

    fn copy_texture_to_texture(&self, source: wgpu::TexelCopyTextureInfo<'_>, destination: wgpu::TexelCopyTextureInfo<'_>, copy_size: wgpu::Extent3d) {
        unsafe { wgpuCommandEncoderCopyTextureToTexture(self.raw.ptr(), &texture_copy(&source), &texture_copy(&destination), &conv::extent(copy_size)) }
    }

    fn begin_compute_pass(&self, desc: &wgpu::ComputePassDescriptor<'_>) -> DispatchComputePass {
        let writes = desc.timestamp_writes.as_ref().and_then(|t| timestamps(t.query_set, t.beginning_of_pass_write_index, t.end_of_pass_write_index));
        let d = WGPUComputePassDescriptor {
            label: label(desc.label),
            timestampWrites: writes.as_ref().map_or(core::ptr::null(), |w| w as *const _),
            ..Default::default()
        };
        let raw = Raw::owned(unsafe { wgpuCommandEncoderBeginComputePass(self.raw.ptr(), &d) });
        DispatchComputePass::custom(ComputePass { raw, core: self.core.clone() })
    }

    fn begin_render_pass(&self, desc: &wgpu::RenderPassDescriptor<'_>) -> DispatchRenderPass {
        if desc.multiview_mask.is_some() {
            self.core.unsupported("multiview");
        }
        let colors: Vec<WGPURenderPassColorAttachment> = desc
            .color_attachments
            .iter()
            .map(|a| match a {
                Some(a) => {
                    let (load_op, clear) = load(a.ops.load);
                    WGPURenderPassColorAttachment {
                        view: a.view.as_custom::<TextureView>().map_or(core::ptr::null_mut(), |v| v.raw.ptr()),
                        depthSlice: a.depth_slice.unwrap_or(u32::MAX),
                        resolveTarget: a.resolve_target.and_then(|t| t.as_custom::<TextureView>()).map_or(core::ptr::null_mut(), |v| v.raw.ptr()),
                        loadOp: load_op,
                        storeOp: store(a.ops.store),
                        clearValue: conv::color(clear.unwrap_or(wgpu::Color::TRANSPARENT)),
                        ..Default::default()
                    }
                }
                // A hole: no view.
                None => WGPURenderPassColorAttachment::default(),
            })
            .collect();
        let depth = desc.depth_stencil_attachment.as_ref().map(|a| {
            let mut d = WGPURenderPassDepthStencilAttachment {
                view: a.view.as_custom::<TextureView>().map_or(core::ptr::null_mut(), |v| v.raw.ptr()),
                ..Default::default()
            };
            // No operations: read only.
            match a.depth_ops {
                Some(ops) => {
                    let (op, clear) = load(ops.load);
                    (d.depthLoadOp, d.depthStoreOp, d.depthClearValue) = (op, store(ops.store), clear.unwrap_or(0.0));
                }
                None => d.depthReadOnly = conv::bool(true),
            }
            match a.stencil_ops {
                Some(ops) => {
                    let (op, clear) = load(ops.load);
                    (d.stencilLoadOp, d.stencilStoreOp, d.stencilClearValue) = (op, store(ops.store), clear.unwrap_or(0));
                }
                None => d.stencilReadOnly = conv::bool(true),
            }
            d
        });
        let writes = desc.timestamp_writes.as_ref().and_then(|t| timestamps(t.query_set, t.beginning_of_pass_write_index, t.end_of_pass_write_index));
        let d = WGPURenderPassDescriptor {
            label: label(desc.label),
            colorAttachmentCount: colors.len(),
            colorAttachments: colors.as_ptr(),
            depthStencilAttachment: depth.as_ref().map_or(core::ptr::null(), |d| d as *const _),
            occlusionQuerySet: desc.occlusion_query_set.and_then(|q| q.as_custom::<QuerySet>()).map_or(core::ptr::null_mut(), |q| q.raw.ptr()),
            timestampWrites: writes.as_ref().map_or(core::ptr::null(), |w| w as *const _),
            ..Default::default()
        };
        let raw = Raw::owned(unsafe { wgpuCommandEncoderBeginRenderPass(self.raw.ptr(), &d) });
        DispatchRenderPass::custom(RenderPass { raw, core: self.core.clone() })
    }

    fn finish(&mut self) -> DispatchCommandBuffer {
        let d = WGPUCommandBufferDescriptor::default();
        DispatchCommandBuffer::custom(CommandBuffer { raw: Raw::owned(unsafe { wgpuCommandEncoderFinish(self.raw.ptr(), &d) }) })
    }

    fn clear_texture(&self, _texture: &DispatchTexture, _subresource_range: &wgpu::ImageSubresourceRange) {
        self.core.unsupported("clear_texture");
    }

    fn clear_buffer(&self, buffer: &DispatchBuffer, offset: wgpu::BufferAddress, size: Option<wgpu::BufferAddress>) {
        let b = self::buffer(buffer);
        unsafe { wgpuCommandEncoderClearBuffer(self.raw.ptr(), b, offset, rest(b, offset, size)) }
    }

    fn insert_debug_marker(&self, label: &str) {
        unsafe { wgpuCommandEncoderInsertDebugMarker(self.raw.ptr(), view(label)) }
    }

    fn push_debug_group(&self, label: &str) {
        unsafe { wgpuCommandEncoderPushDebugGroup(self.raw.ptr(), view(label)) }
    }

    fn pop_debug_group(&self) {
        unsafe { wgpuCommandEncoderPopDebugGroup(self.raw.ptr()) }
    }

    fn write_timestamp(&self, _query_set: &DispatchQuerySet, _query_index: u32) {
        self.core.unsupported("CommandEncoder::write_timestamp (timestamps are a pass's timestamp_writes in WebGPU)");
    }

    fn resolve_query_set(&self, query_set: &DispatchQuerySet, first_query: u32, query_count: u32, destination: &DispatchBuffer, destination_offset: wgpu::BufferAddress) {
        unsafe { wgpuCommandEncoderResolveQuerySet(self.raw.ptr(), self::query_set(query_set), first_query, query_count, buffer(destination), destination_offset) }
    }

    fn mark_acceleration_structures_built<'a>(&self, _blas: &mut dyn Iterator<Item = &'a wgpu::Blas>, _tlas: &mut dyn Iterator<Item = &'a wgpu::Tlas>) {
        self.core.unsupported("acceleration structures (mark_acceleration_structures_built)");
    }

    fn build_acceleration_structures<'a>(&self, _blas: &mut dyn Iterator<Item = &'a wgpu::BlasBuildEntry<'a>>, _tlas: &mut dyn Iterator<Item = &'a wgpu::Tlas>) {
        self.core.unsupported("acceleration structures (build_acceleration_structures)");
    }

    fn transition_resources<'a>(
        &mut self,
        _buffer_transitions: &mut dyn Iterator<Item = wgpu::wgt::BufferTransition<&'a DispatchBuffer>>,
        _texture_transitions: &mut dyn Iterator<Item = wgpu::wgt::TextureTransition<&'a DispatchTexture>>,
    ) {
        // WebGPU makes its transitions itself.
    }
}

// --- passes -------------------------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct ComputePass {
    raw: Raw<WGPUComputePassEncoderImpl>,
    core: Arc<DeviceCore>,
}

impl Drop for ComputePass {
    fn drop(&mut self) {
        // wgpu ends a pass by dropping it.
        unsafe { wgpuComputePassEncoderEnd(self.raw.ptr()) }
    }
}

impl ComputePassInterface for ComputePass {
    fn set_pipeline(&mut self, pipeline: &DispatchComputePipeline) {
        let p = pipeline.as_custom::<ComputePipeline>().map_or(core::ptr::null_mut(), |p| p.raw.ptr());
        unsafe { wgpuComputePassEncoderSetPipeline(self.raw.ptr(), p) }
    }

    fn set_bind_group(&mut self, index: u32, bind_group: Option<&DispatchBindGroup>, offsets: &[wgpu::DynamicOffset]) {
        unsafe { wgpuComputePassEncoderSetBindGroup(self.raw.ptr(), index, self::bind_group(bind_group), offsets.len(), offsets.as_ptr()) }
    }

    fn set_immediates(&mut self, offset: u32, data: &[u8]) {
        unsafe { wgpuComputePassEncoderSetImmediates(self.raw.ptr(), offset, data.as_ptr().cast(), data.len()) }
    }

    fn insert_debug_marker(&mut self, label: &str) {
        unsafe { wgpuComputePassEncoderInsertDebugMarker(self.raw.ptr(), view(label)) }
    }

    fn push_debug_group(&mut self, group_label: &str) {
        unsafe { wgpuComputePassEncoderPushDebugGroup(self.raw.ptr(), view(group_label)) }
    }

    fn pop_debug_group(&mut self) {
        unsafe { wgpuComputePassEncoderPopDebugGroup(self.raw.ptr()) }
    }

    fn write_timestamp(&mut self, _query_set: &DispatchQuerySet, _query_index: u32) {
        self.core.unsupported("ComputePass::write_timestamp");
    }

    fn begin_pipeline_statistics_query(&mut self, _query_set: &DispatchQuerySet, _query_index: u32) {
        self.core.unsupported("pipeline statistics queries");
    }

    fn end_pipeline_statistics_query(&mut self) {}

    fn dispatch_workgroups(&mut self, x: u32, y: u32, z: u32) {
        unsafe { wgpuComputePassEncoderDispatchWorkgroups(self.raw.ptr(), x, y, z) }
    }

    fn dispatch_workgroups_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress) {
        unsafe { wgpuComputePassEncoderDispatchWorkgroupsIndirect(self.raw.ptr(), buffer(indirect_buffer), indirect_offset) }
    }

    fn transition_resources<'a>(
        &mut self,
        _buffer_transitions: &mut dyn Iterator<Item = wgpu::wgt::BufferTransition<&'a DispatchBuffer>>,
        _texture_transitions: &mut dyn Iterator<Item = wgpu::wgt::TextureTransition<&'a DispatchTextureView>>,
    ) {
    }
}

#[derive(Debug)]
pub struct RenderPass {
    raw: Raw<WGPURenderPassEncoderImpl>,
    core: Arc<DeviceCore>,
}

impl Drop for RenderPass {
    fn drop(&mut self) {
        unsafe { wgpuRenderPassEncoderEnd(self.raw.ptr()) }
    }
}

fn render_pipeline(p: &DispatchRenderPipeline) -> WGPURenderPipeline {
    p.as_custom::<RenderPipeline>().map_or(core::ptr::null_mut(), |p| p.raw.ptr())
}

impl RenderPassInterface for RenderPass {
    fn set_pipeline(&mut self, pipeline: &DispatchRenderPipeline) {
        unsafe { wgpuRenderPassEncoderSetPipeline(self.raw.ptr(), render_pipeline(pipeline)) }
    }

    fn set_bind_group(&mut self, index: u32, bind_group: Option<&DispatchBindGroup>, offsets: &[wgpu::DynamicOffset]) {
        unsafe { wgpuRenderPassEncoderSetBindGroup(self.raw.ptr(), index, self::bind_group(bind_group), offsets.len(), offsets.as_ptr()) }
    }

    fn set_index_buffer(&mut self, buffer: &DispatchBuffer, index_format: wgpu::IndexFormat, offset: wgpu::BufferAddress, size: Option<wgpu::BufferSize>) {
        let size = size.map_or(WGPU_WHOLE_SIZE, |s| s.get());
        unsafe { wgpuRenderPassEncoderSetIndexBuffer(self.raw.ptr(), self::buffer(buffer), conv::index_format(index_format), offset, size) }
    }

    fn set_vertex_buffer(&mut self, slot: u32, buffer: Option<&DispatchBuffer>, offset: wgpu::BufferAddress, size: Option<wgpu::BufferSize>) {
        let b = buffer.map_or(core::ptr::null_mut(), self::buffer);
        unsafe { wgpuRenderPassEncoderSetVertexBuffer(self.raw.ptr(), slot, b, offset, size.map_or(WGPU_WHOLE_SIZE, |s| s.get())) }
    }

    fn set_immediates(&mut self, offset: u32, data: &[u8]) {
        unsafe { wgpuRenderPassEncoderSetImmediates(self.raw.ptr(), offset, data.as_ptr().cast(), data.len()) }
    }

    fn set_blend_constant(&mut self, color: wgpu::Color) {
        unsafe { wgpuRenderPassEncoderSetBlendConstant(self.raw.ptr(), &conv::color(color)) }
    }

    fn set_scissor_rect(&mut self, x: u32, y: u32, width: u32, height: u32) {
        unsafe { wgpuRenderPassEncoderSetScissorRect(self.raw.ptr(), x, y, width, height) }
    }

    fn set_viewport(&mut self, x: f32, y: f32, width: f32, height: f32, min_depth: f32, max_depth: f32) {
        unsafe { wgpuRenderPassEncoderSetViewport(self.raw.ptr(), x, y, width, height, min_depth, max_depth) }
    }

    fn set_stencil_reference(&mut self, reference: u32) {
        unsafe { wgpuRenderPassEncoderSetStencilReference(self.raw.ptr(), reference) }
    }

    fn draw(&mut self, vertices: Range<u32>, instances: Range<u32>) {
        unsafe { wgpuRenderPassEncoderDraw(self.raw.ptr(), vertices.end - vertices.start, instances.end - instances.start, vertices.start, instances.start) }
    }

    fn draw_indexed(&mut self, indices: Range<u32>, base_vertex: i32, instances: Range<u32>) {
        unsafe { wgpuRenderPassEncoderDrawIndexed(self.raw.ptr(), indices.end - indices.start, instances.end - instances.start, indices.start, base_vertex, instances.start) }
    }

    fn draw_mesh_tasks(&mut self, _x: u32, _y: u32, _z: u32) {
        self.core.unsupported("mesh shaders");
    }

    fn draw_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress) {
        unsafe { wgpuRenderPassEncoderDrawIndirect(self.raw.ptr(), buffer(indirect_buffer), indirect_offset) }
    }

    fn draw_indexed_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress) {
        unsafe { wgpuRenderPassEncoderDrawIndexedIndirect(self.raw.ptr(), buffer(indirect_buffer), indirect_offset) }
    }

    fn draw_mesh_tasks_indirect(&mut self, _indirect_buffer: &DispatchBuffer, _indirect_offset: wgpu::BufferAddress) {
        self.core.unsupported("mesh shaders");
    }

    fn multi_draw_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress, count: u32) {
        // As wgpu's WebGPU backend does: one draw after another (16 bytes of arguments each, 20 indexed).
        let b = buffer(indirect_buffer);
        for i in 0..count as u64 {
            unsafe { wgpuRenderPassEncoderDrawIndirect(self.raw.ptr(), b, indirect_offset + i * 16) }
        }
    }

    fn multi_draw_indexed_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress, count: u32) {
        let b = buffer(indirect_buffer);
        for i in 0..count as u64 {
            unsafe { wgpuRenderPassEncoderDrawIndexedIndirect(self.raw.ptr(), b, indirect_offset + i * 20) }
        }
    }

    fn multi_draw_indirect_count(&mut self, _: &DispatchBuffer, _: wgpu::BufferAddress, _: &DispatchBuffer, _: wgpu::BufferAddress, _: u32) {
        self.core.unsupported("multi_draw_indirect_count");
    }

    fn multi_draw_mesh_tasks_indirect(&mut self, _: &DispatchBuffer, _: wgpu::BufferAddress, _: u32) {
        self.core.unsupported("mesh shaders");
    }

    fn multi_draw_indexed_indirect_count(&mut self, _: &DispatchBuffer, _: wgpu::BufferAddress, _: &DispatchBuffer, _: wgpu::BufferAddress, _: u32) {
        self.core.unsupported("multi_draw_indexed_indirect_count");
    }

    fn multi_draw_mesh_tasks_indirect_count(&mut self, _: &DispatchBuffer, _: wgpu::BufferAddress, _: &DispatchBuffer, _: wgpu::BufferAddress, _: u32) {
        self.core.unsupported("mesh shaders");
    }

    fn insert_debug_marker(&mut self, label: &str) {
        unsafe { wgpuRenderPassEncoderInsertDebugMarker(self.raw.ptr(), view(label)) }
    }

    fn push_debug_group(&mut self, group_label: &str) {
        unsafe { wgpuRenderPassEncoderPushDebugGroup(self.raw.ptr(), view(group_label)) }
    }

    fn pop_debug_group(&mut self) {
        unsafe { wgpuRenderPassEncoderPopDebugGroup(self.raw.ptr()) }
    }

    fn write_timestamp(&mut self, _query_set: &DispatchQuerySet, _query_index: u32) {
        self.core.unsupported("RenderPass::write_timestamp");
    }

    fn begin_occlusion_query(&mut self, query_index: u32) {
        unsafe { wgpuRenderPassEncoderBeginOcclusionQuery(self.raw.ptr(), query_index) }
    }

    fn end_occlusion_query(&mut self) {
        unsafe { wgpuRenderPassEncoderEndOcclusionQuery(self.raw.ptr()) }
    }

    fn begin_pipeline_statistics_query(&mut self, _query_set: &DispatchQuerySet, _query_index: u32) {
        self.core.unsupported("pipeline statistics queries");
    }

    fn end_pipeline_statistics_query(&mut self) {}

    fn execute_bundles(&mut self, render_bundles: &mut dyn Iterator<Item = &DispatchRenderBundle>) {
        let bundles: Vec<WGPURenderBundle> = render_bundles.filter_map(|b| b.as_custom::<RenderBundle>()).map(|b| b.raw.ptr()).collect();
        unsafe { wgpuRenderPassEncoderExecuteBundles(self.raw.ptr(), bundles.len(), bundles.as_ptr()) }
    }
}

// --- render bundles -----------------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct RenderBundleEncoder {
    pub raw: Raw<WGPURenderBundleEncoderImpl>,
}

impl RenderBundleEncoderInterface for RenderBundleEncoder {
    fn set_pipeline(&mut self, pipeline: &DispatchRenderPipeline) {
        unsafe { wgpuRenderBundleEncoderSetPipeline(self.raw.ptr(), render_pipeline(pipeline)) }
    }

    fn set_bind_group(&mut self, index: u32, bind_group: Option<&DispatchBindGroup>, offsets: &[wgpu::DynamicOffset]) {
        unsafe { wgpuRenderBundleEncoderSetBindGroup(self.raw.ptr(), index, self::bind_group(bind_group), offsets.len(), offsets.as_ptr()) }
    }

    fn set_index_buffer(&mut self, buffer: &DispatchBuffer, index_format: wgpu::IndexFormat, offset: wgpu::BufferAddress, size: Option<wgpu::BufferSize>) {
        let size = size.map_or(WGPU_WHOLE_SIZE, |s| s.get());
        unsafe { wgpuRenderBundleEncoderSetIndexBuffer(self.raw.ptr(), self::buffer(buffer), conv::index_format(index_format), offset, size) }
    }

    fn set_vertex_buffer(&mut self, slot: u32, buffer: Option<&DispatchBuffer>, offset: wgpu::BufferAddress, size: Option<wgpu::BufferSize>) {
        let b = buffer.map_or(core::ptr::null_mut(), self::buffer);
        unsafe { wgpuRenderBundleEncoderSetVertexBuffer(self.raw.ptr(), slot, b, offset, size.map_or(WGPU_WHOLE_SIZE, |s| s.get())) }
    }

    fn set_immediates(&mut self, offset: u32, data: &[u8]) {
        unsafe { wgpuRenderBundleEncoderSetImmediates(self.raw.ptr(), offset, data.as_ptr().cast(), data.len()) }
    }

    fn draw(&mut self, vertices: Range<u32>, instances: Range<u32>) {
        unsafe { wgpuRenderBundleEncoderDraw(self.raw.ptr(), vertices.end - vertices.start, instances.end - instances.start, vertices.start, instances.start) }
    }

    fn draw_indexed(&mut self, indices: Range<u32>, base_vertex: i32, instances: Range<u32>) {
        unsafe { wgpuRenderBundleEncoderDrawIndexed(self.raw.ptr(), indices.end - indices.start, instances.end - instances.start, indices.start, base_vertex, instances.start) }
    }

    fn draw_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress) {
        unsafe { wgpuRenderBundleEncoderDrawIndirect(self.raw.ptr(), buffer(indirect_buffer), indirect_offset) }
    }

    fn draw_indexed_indirect(&mut self, indirect_buffer: &DispatchBuffer, indirect_offset: wgpu::BufferAddress) {
        unsafe { wgpuRenderBundleEncoderDrawIndexedIndirect(self.raw.ptr(), buffer(indirect_buffer), indirect_offset) }
    }

    fn finish(self, desc: &wgpu::RenderBundleDescriptor<'_>) -> DispatchRenderBundle {
        let d = WGPURenderBundleDescriptor { label: label(desc.label), ..Default::default() };
        DispatchRenderBundle::custom(RenderBundle { raw: Raw::owned(unsafe { wgpuRenderBundleEncoderFinish(self.raw.ptr(), &d) }) })
    }

    fn finish_boxed(self: Box<Self>, desc: &wgpu::RenderBundleDescriptor<'_>) -> DispatchRenderBundle {
        (*self).finish(desc)
    }
}
