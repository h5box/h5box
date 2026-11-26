//! wgpu's values as webgpu.h's (ffi.rs) and back. Only WebGPU's: what has no webgpu.h value maps to `None` (or to the
//! value meaning "not given"), and the caller reports it as unsupported.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use crate::ffi::{self, *};
use wgpu::{AstcBlock, AstcChannel, TextureFormat as F, VertexFormat as V};
use wgpu::{AddressMode, BlendFactor, BlendOperation, CompareFunction, CompositeAlphaMode, ErrorFilter, FilterMode, FrontFace, IndexFormat, MipmapFilterMode, PresentMode, PrimitiveTopology, StencilOperation, TextureAspect, TextureDimension, TextureViewDimension, VertexStepMode};

/// A string view of a Rust string: no NUL needed, the length is given.
pub fn view(s: &str) -> WGPUStringView {
    WGPUStringView { data: s.as_ptr(), length: s.len() }
}

pub fn label(s: Option<&str>) -> WGPUStringView {
    s.map_or(WGPUStringView::NULL, view)
}

/// A string webgpu.h gave (valid during the call it was given in).
pub fn string(s: WGPUStringView) -> String {
    if s.data.is_null() {
        return String::new();
    }
    let n = if s.length == WGPU_STRLEN { unsafe { core::ffi::CStr::from_ptr(s.data.cast()) }.to_bytes().len() } else { s.length };
    String::from_utf8_lossy(unsafe { core::slice::from_raw_parts(s.data, n) }).into_owned()
}

pub fn bool(b: bool) -> WGPUBool {
    b as WGPUBool
}

/// A wgpu enum and a webgpu.h one, both ways; `fallback`: the webgpu.h value for wgpu's values WebGPU does not have.
macro_rules! table {
    ($name:ident, $back:ident, $e:ident, $m:ident = $fallback:ident { $($w:ident => $c:ident),* $(,)? }) => {
        pub fn $name(v: $e) -> u32 {
            #[allow(unreachable_patterns)]
            match v { $($e::$w => ffi::$m::$c,)* _ => ffi::$m::$fallback }
        }
        #[allow(dead_code)]
        pub fn $back(v: u32) -> Option<$e> {
            $(if v == ffi::$m::$c { return Some($e::$w); })*
            None
        }
    };
}

pub fn texture_format(f: F) -> u32 {
    use ffi::texture_format as t;
    match f {
        F::R8Unorm => t::R8UNORM,
        F::R8Snorm => t::R8SNORM,
        F::R8Uint => t::R8UINT,
        F::R8Sint => t::R8SINT,
        F::R16Unorm => t::R16UNORM,
        F::R16Snorm => t::R16SNORM,
        F::R16Uint => t::R16UINT,
        F::R16Sint => t::R16SINT,
        F::R16Float => t::R16FLOAT,
        F::Rg8Unorm => t::RG8UNORM,
        F::Rg8Snorm => t::RG8SNORM,
        F::Rg8Uint => t::RG8UINT,
        F::Rg8Sint => t::RG8SINT,
        F::R32Float => t::R32FLOAT,
        F::R32Uint => t::R32UINT,
        F::R32Sint => t::R32SINT,
        F::Rg16Unorm => t::RG16UNORM,
        F::Rg16Snorm => t::RG16SNORM,
        F::Rg16Uint => t::RG16UINT,
        F::Rg16Sint => t::RG16SINT,
        F::Rg16Float => t::RG16FLOAT,
        F::Rgba8Unorm => t::RGBA8UNORM,
        F::Rgba8UnormSrgb => t::RGBA8UNORM_SRGB,
        F::Rgba8Snorm => t::RGBA8SNORM,
        F::Rgba8Uint => t::RGBA8UINT,
        F::Rgba8Sint => t::RGBA8SINT,
        F::Bgra8Unorm => t::BGRA8UNORM,
        F::Bgra8UnormSrgb => t::BGRA8UNORM_SRGB,
        F::Rgb10a2Uint => t::RGB10A2UINT,
        F::Rgb10a2Unorm => t::RGB10A2UNORM,
        F::Rg11b10Ufloat => t::RG11B10UFLOAT,
        F::Rgb9e5Ufloat => t::RGB9E5UFLOAT,
        F::Rg32Float => t::RG32FLOAT,
        F::Rg32Uint => t::RG32UINT,
        F::Rg32Sint => t::RG32SINT,
        F::Rgba16Unorm => t::RGBA16UNORM,
        F::Rgba16Snorm => t::RGBA16SNORM,
        F::Rgba16Uint => t::RGBA16UINT,
        F::Rgba16Sint => t::RGBA16SINT,
        F::Rgba16Float => t::RGBA16FLOAT,
        F::Rgba32Float => t::RGBA32FLOAT,
        F::Rgba32Uint => t::RGBA32UINT,
        F::Rgba32Sint => t::RGBA32SINT,
        F::Stencil8 => t::STENCIL8,
        F::Depth16Unorm => t::DEPTH16UNORM,
        F::Depth24Plus => t::DEPTH24PLUS,
        F::Depth24PlusStencil8 => t::DEPTH24PLUS_STENCIL8,
        F::Depth32Float => t::DEPTH32FLOAT,
        F::Depth32FloatStencil8 => t::DEPTH32FLOAT_STENCIL8,
        F::Bc1RgbaUnorm => t::BC1_RGBA_UNORM,
        F::Bc1RgbaUnormSrgb => t::BC1_RGBA_UNORM_SRGB,
        F::Bc2RgbaUnorm => t::BC2_RGBA_UNORM,
        F::Bc2RgbaUnormSrgb => t::BC2_RGBA_UNORM_SRGB,
        F::Bc3RgbaUnorm => t::BC3_RGBA_UNORM,
        F::Bc3RgbaUnormSrgb => t::BC3_RGBA_UNORM_SRGB,
        F::Bc4RUnorm => t::BC4_R_UNORM,
        F::Bc4RSnorm => t::BC4_R_SNORM,
        F::Bc5RgUnorm => t::BC5_RG_UNORM,
        F::Bc5RgSnorm => t::BC5_RG_SNORM,
        F::Bc6hRgbUfloat => t::BC6H_RGB_UFLOAT,
        F::Bc6hRgbFloat => t::BC6H_RGB_FLOAT,
        F::Bc7RgbaUnorm => t::BC7_RGBA_UNORM,
        F::Bc7RgbaUnormSrgb => t::BC7_RGBA_UNORM_SRGB,
        F::Etc2Rgb8Unorm => t::ETC2_RGB8UNORM,
        F::Etc2Rgb8UnormSrgb => t::ETC2_RGB8UNORM_SRGB,
        F::Etc2Rgb8A1Unorm => t::ETC2_RGB8A1UNORM,
        F::Etc2Rgb8A1UnormSrgb => t::ETC2_RGB8A1UNORM_SRGB,
        F::Etc2Rgba8Unorm => t::ETC2_RGBA8UNORM,
        F::Etc2Rgba8UnormSrgb => t::ETC2_RGBA8UNORM_SRGB,
        F::EacR11Unorm => t::EAC_R11UNORM,
        F::EacR11Snorm => t::EAC_R11SNORM,
        F::EacRg11Unorm => t::EAC_RG11UNORM,
        F::EacRg11Snorm => t::EAC_RG11SNORM,
        F::Astc { block, channel } => {
            let unorm = match block {
                AstcBlock::B4x4 => t::ASTC_4X4_UNORM,
                AstcBlock::B5x4 => t::ASTC_5X4_UNORM,
                AstcBlock::B5x5 => t::ASTC_5X5_UNORM,
                AstcBlock::B6x5 => t::ASTC_6X5_UNORM,
                AstcBlock::B6x6 => t::ASTC_6X6_UNORM,
                AstcBlock::B8x5 => t::ASTC_8X5_UNORM,
                AstcBlock::B8x6 => t::ASTC_8X6_UNORM,
                AstcBlock::B8x8 => t::ASTC_8X8_UNORM,
                AstcBlock::B10x5 => t::ASTC_10X5_UNORM,
                AstcBlock::B10x6 => t::ASTC_10X6_UNORM,
                AstcBlock::B10x8 => t::ASTC_10X8_UNORM,
                AstcBlock::B10x10 => t::ASTC_10X10_UNORM,
                AstcBlock::B12x10 => t::ASTC_12X10_UNORM,
                AstcBlock::B12x12 => t::ASTC_12X12_UNORM,
            };
            // The sRGB one follows each (webgpu.h's order); WebGPU has no HDR ASTC.
            match channel {
                AstcChannel::Unorm => unorm,
                AstcChannel::UnormSrgb => unorm + 1,
                AstcChannel::Hdr => t::UNDEFINED,
            }
        }
        // R64Uint, NV12, P010 and the like: not WebGPU's.
        _ => t::UNDEFINED,
    }
}

/// webgpu.h's format as wgpu's (the formats texture_format() gives, found by trying them: the list is short).
pub fn texture_format_from(v: u32) -> Option<F> {
    use AstcBlock as B;
    const PLAIN: &[F] = &[
        F::R8Unorm, F::R8Snorm, F::R8Uint, F::R8Sint, F::R16Unorm, F::R16Snorm, F::R16Uint, F::R16Sint, F::R16Float,
        F::Rg8Unorm, F::Rg8Snorm, F::Rg8Uint, F::Rg8Sint, F::R32Float, F::R32Uint, F::R32Sint, F::Rg16Unorm,
        F::Rg16Snorm, F::Rg16Uint, F::Rg16Sint, F::Rg16Float, F::Rgba8Unorm, F::Rgba8UnormSrgb, F::Rgba8Snorm,
        F::Rgba8Uint, F::Rgba8Sint, F::Bgra8Unorm, F::Bgra8UnormSrgb, F::Rgb10a2Uint, F::Rgb10a2Unorm,
        F::Rg11b10Ufloat, F::Rgb9e5Ufloat, F::Rg32Float, F::Rg32Uint, F::Rg32Sint, F::Rgba16Unorm, F::Rgba16Snorm,
        F::Rgba16Uint, F::Rgba16Sint, F::Rgba16Float, F::Rgba32Float, F::Rgba32Uint, F::Rgba32Sint, F::Stencil8,
        F::Depth16Unorm, F::Depth24Plus, F::Depth24PlusStencil8, F::Depth32Float, F::Depth32FloatStencil8,
        F::Bc1RgbaUnorm, F::Bc1RgbaUnormSrgb, F::Bc2RgbaUnorm, F::Bc2RgbaUnormSrgb, F::Bc3RgbaUnorm,
        F::Bc3RgbaUnormSrgb, F::Bc4RUnorm, F::Bc4RSnorm, F::Bc5RgUnorm, F::Bc5RgSnorm, F::Bc6hRgbUfloat,
        F::Bc6hRgbFloat, F::Bc7RgbaUnorm, F::Bc7RgbaUnormSrgb, F::Etc2Rgb8Unorm, F::Etc2Rgb8UnormSrgb,
        F::Etc2Rgb8A1Unorm, F::Etc2Rgb8A1UnormSrgb, F::Etc2Rgba8Unorm, F::Etc2Rgba8UnormSrgb, F::EacR11Unorm,
        F::EacR11Snorm, F::EacRg11Unorm, F::EacRg11Snorm,
    ];
    const BLOCKS: [B; 14] =
        [B::B4x4, B::B5x4, B::B5x5, B::B6x5, B::B6x6, B::B8x5, B::B8x6, B::B8x8, B::B10x5, B::B10x6, B::B10x8, B::B10x10, B::B12x10, B::B12x12];
    let astc = BLOCKS.iter().flat_map(|&block| {
        [AstcChannel::Unorm, AstcChannel::UnormSrgb].map(|channel| F::Astc { block, channel })
    });
    PLAIN.iter().copied().chain(astc).find(|&f| v != ffi::texture_format::UNDEFINED && texture_format(f) == v)
}

pub fn vertex_format(f: V) -> u32 {
    use ffi::vertex_format as t;
    match f {
        V::Uint8 => t::UINT8,
        V::Uint8x2 => t::UINT8X2,
        V::Uint8x4 => t::UINT8X4,
        V::Sint8 => t::SINT8,
        V::Sint8x2 => t::SINT8X2,
        V::Sint8x4 => t::SINT8X4,
        V::Unorm8 => t::UNORM8,
        V::Unorm8x2 => t::UNORM8X2,
        V::Unorm8x4 => t::UNORM8X4,
        V::Snorm8 => t::SNORM8,
        V::Snorm8x2 => t::SNORM8X2,
        V::Snorm8x4 => t::SNORM8X4,
        V::Uint16 => t::UINT16,
        V::Uint16x2 => t::UINT16X2,
        V::Uint16x4 => t::UINT16X4,
        V::Sint16 => t::SINT16,
        V::Sint16x2 => t::SINT16X2,
        V::Sint16x4 => t::SINT16X4,
        V::Unorm16 => t::UNORM16,
        V::Unorm16x2 => t::UNORM16X2,
        V::Unorm16x4 => t::UNORM16X4,
        V::Snorm16 => t::SNORM16,
        V::Snorm16x2 => t::SNORM16X2,
        V::Snorm16x4 => t::SNORM16X4,
        V::Float16 => t::FLOAT16,
        V::Float16x2 => t::FLOAT16X2,
        V::Float16x4 => t::FLOAT16X4,
        V::Float32 => t::FLOAT32,
        V::Float32x2 => t::FLOAT32X2,
        V::Float32x3 => t::FLOAT32X3,
        V::Float32x4 => t::FLOAT32X4,
        V::Uint32 => t::UINT32,
        V::Uint32x2 => t::UINT32X2,
        V::Uint32x3 => t::UINT32X3,
        V::Uint32x4 => t::UINT32X4,
        V::Sint32 => t::SINT32,
        V::Sint32x2 => t::SINT32X2,
        V::Sint32x3 => t::SINT32X3,
        V::Sint32x4 => t::SINT32X4,
        V::Unorm10_10_10_2 => t::UNORM10_10_10_2,
        V::Unorm8x4Bgra => t::UNORM8X4_BGRA,
        // Float64 and the like: not WebGPU's.
        _ => t::UNDEFINED,
    }
}

table!(texture_dimension, texture_dimension_from, TextureDimension, texture_dimension = UNDEFINED {
    D1 => D1D, D2 => D2D, D3 => D3D,
});
table!(view_dimension, view_dimension_from, TextureViewDimension, texture_view_dimension = UNDEFINED {
    D1 => D1D, D2 => D2D, D2Array => D2D_ARRAY, Cube => CUBE, CubeArray => CUBE_ARRAY, D3 => D3D,
});
table!(aspect, aspect_from, TextureAspect, texture_aspect = UNDEFINED {
    All => ALL, StencilOnly => STENCIL_ONLY, DepthOnly => DEPTH_ONLY,
});
table!(address_mode, address_mode_from, AddressMode, address_mode = UNDEFINED {
    ClampToEdge => CLAMP_TO_EDGE, Repeat => REPEAT, MirrorRepeat => MIRROR_REPEAT,
});
table!(filter_mode, filter_mode_from, FilterMode, filter_mode = UNDEFINED { Nearest => NEAREST, Linear => LINEAR });
table!(mipmap_filter_mode, mipmap_filter_mode_from, MipmapFilterMode, mipmap_filter_mode = UNDEFINED {
    Nearest => NEAREST, Linear => LINEAR,
});
table!(compare, compare_from, CompareFunction, compare_function = UNDEFINED {
    Never => NEVER, Less => LESS, Equal => EQUAL, LessEqual => LESS_EQUAL, Greater => GREATER,
    NotEqual => NOT_EQUAL, GreaterEqual => GREATER_EQUAL, Always => ALWAYS,
});
table!(stencil_op, stencil_op_from, StencilOperation, stencil_operation = UNDEFINED {
    Keep => KEEP, Zero => ZERO, Replace => REPLACE, Invert => INVERT, IncrementClamp => INCREMENT_CLAMP,
    DecrementClamp => DECREMENT_CLAMP, IncrementWrap => INCREMENT_WRAP, DecrementWrap => DECREMENT_WRAP,
});
table!(blend_factor, blend_factor_from, BlendFactor, blend_factor = UNDEFINED {
    Zero => ZERO, One => ONE, Src => SRC, OneMinusSrc => ONE_MINUS_SRC, SrcAlpha => SRC_ALPHA,
    OneMinusSrcAlpha => ONE_MINUS_SRC_ALPHA, Dst => DST, OneMinusDst => ONE_MINUS_DST, DstAlpha => DST_ALPHA,
    OneMinusDstAlpha => ONE_MINUS_DST_ALPHA, SrcAlphaSaturated => SRC_ALPHA_SATURATED, Constant => CONSTANT,
    OneMinusConstant => ONE_MINUS_CONSTANT, Src1 => SRC1, OneMinusSrc1 => ONE_MINUS_SRC1,
    Src1Alpha => SRC1_ALPHA, OneMinusSrc1Alpha => ONE_MINUS_SRC1_ALPHA,
});
table!(blend_op, blend_op_from, BlendOperation, blend_operation = UNDEFINED {
    Add => ADD, Subtract => SUBTRACT, ReverseSubtract => REVERSE_SUBTRACT, Min => MIN, Max => MAX,
});
table!(topology, topology_from, PrimitiveTopology, primitive_topology = UNDEFINED {
    PointList => POINT_LIST, LineList => LINE_LIST, LineStrip => LINE_STRIP, TriangleList => TRIANGLE_LIST,
    TriangleStrip => TRIANGLE_STRIP,
});
table!(front_face, front_face_from, FrontFace, front_face = UNDEFINED { Ccw => CCW, Cw => CW });
table!(index_format, index_format_from, IndexFormat, index_format = UNDEFINED { Uint16 => UINT16, Uint32 => UINT32 });
table!(step_mode, step_mode_from, VertexStepMode, vertex_step_mode = UNDEFINED { Vertex => VERTEX, Instance => INSTANCE });
table!(error_filter, error_filter_from, ErrorFilter, error_filter = UNDEFINED {
    Validation => VALIDATION, OutOfMemory => OUT_OF_MEMORY, Internal => INTERNAL,
});
table!(present_mode, present_mode_from, PresentMode, present_mode = UNDEFINED {
    Fifo => FIFO, FifoRelaxed => FIFO_RELAXED, Immediate => IMMEDIATE, Mailbox => MAILBOX,
    AutoVsync => FIFO, AutoNoVsync => IMMEDIATE,
});
table!(alpha_mode, alpha_mode_from, CompositeAlphaMode, composite_alpha_mode = AUTO {
    Auto => AUTO, Opaque => OPAQUE, PreMultiplied => PREMULTIPLIED, PostMultiplied => UNPREMULTIPLIED,
    Inherit => INHERIT,
});

pub fn cull_mode(face: Option<wgpu::Face>) -> u32 {
    match face {
        None => ffi::cull_mode::NONE,
        Some(wgpu::Face::Front) => ffi::cull_mode::FRONT,
        Some(wgpu::Face::Back) => ffi::cull_mode::BACK,
    }
}

pub fn extent(e: wgpu::Extent3d) -> WGPUExtent3D {
    WGPUExtent3D { width: e.width, height: e.height, depthOrArrayLayers: e.depth_or_array_layers }
}

pub fn origin(o: wgpu::Origin3d) -> WGPUOrigin3D {
    WGPUOrigin3D { x: o.x, y: o.y, z: o.z }
}

pub fn color(c: wgpu::Color) -> WGPUColor {
    WGPUColor { r: c.r, g: c.g, b: c.b, a: c.a }
}

pub fn buffer_layout(l: wgpu::TexelCopyBufferLayout) -> WGPUTexelCopyBufferLayout {
    WGPUTexelCopyBufferLayout {
        offset: l.offset,
        bytesPerRow: l.bytes_per_row.unwrap_or(u32::MAX),
        rowsPerImage: l.rows_per_image.unwrap_or(u32::MAX),
    }
}

/// wgpu's features that are WebGPU's, with their webgpu.h names (the rest of wgpu's features are native ones).
pub const FEATURES: [(wgpu::Features, u32); 16] = {
    use ffi::feature_name as n;
    use wgpu::Features as W;
    [
        (W::DEPTH_CLIP_CONTROL, n::DEPTH_CLIP_CONTROL),
        (W::DEPTH32FLOAT_STENCIL8, n::DEPTH32FLOAT_STENCIL8),
        (W::TEXTURE_COMPRESSION_BC, n::TEXTURE_COMPRESSION_BC),
        (W::TEXTURE_COMPRESSION_BC_SLICED_3D, n::TEXTURE_COMPRESSION_BC_SLICED_3D),
        (W::TEXTURE_COMPRESSION_ETC2, n::TEXTURE_COMPRESSION_ETC2),
        (W::TEXTURE_COMPRESSION_ASTC, n::TEXTURE_COMPRESSION_ASTC),
        (W::TEXTURE_COMPRESSION_ASTC_SLICED_3D, n::TEXTURE_COMPRESSION_ASTC_SLICED_3D),
        (W::TIMESTAMP_QUERY, n::TIMESTAMP_QUERY),
        (W::INDIRECT_FIRST_INSTANCE, n::INDIRECT_FIRST_INSTANCE),
        (W::SHADER_F16, n::SHADER_F16),
        (W::RG11B10UFLOAT_RENDERABLE, n::RG11B10UFLOAT_RENDERABLE),
        (W::BGRA8UNORM_STORAGE, n::BGRA8UNORM_STORAGE),
        (W::FLOAT32_FILTERABLE, n::FLOAT32_FILTERABLE),
        (W::FLOAT32_BLENDABLE, n::FLOAT32_BLENDABLE),
        (W::DUAL_SOURCE_BLENDING, n::DUAL_SOURCE_BLENDING),
        (W::CLIP_DISTANCES, n::CLIP_DISTANCES),
    ]
};

pub fn features_from(names: &[u32]) -> wgpu::Features {
    FEATURES.iter().filter(|(_, n)| names.contains(n)).fold(wgpu::Features::empty(), |f, (w, _)| f | *w)
}

/// The names of `features`; Err with the ones that are not WebGPU's.
pub fn features(features: wgpu::Features) -> Result<Vec<u32>, wgpu::Features> {
    let web = FEATURES.iter().fold(wgpu::Features::empty(), |f, (w, _)| f | *w);
    if !web.contains(features) {
        return Err(features - web);
    }
    Ok(FEATURES.iter().filter(|(w, _)| features.contains(*w)).map(|(_, n)| *n).collect())
}

macro_rules! limits {
    ($($w:ident: $c:ident),* $(,)?) => {
        pub fn limits_from(l: &WGPULimits) -> wgpu::Limits {
            wgpu::Limits { $($w: l.$c as _,)* ..wgpu::Limits::default() }
        }
        pub fn limits(l: &wgpu::Limits) -> WGPULimits {
            WGPULimits { $($c: l.$w as _,)* ..Default::default() }
        }
        /// The first limit `asked` is better than `have` in (by the limit's name, wgpu's).
        pub fn better_limit(asked: &wgpu::Limits, have: &wgpu::Limits) -> Option<&'static str> {
            $(
                let alignment = stringify!($w).starts_with("min_");
                if (alignment && asked.$w < have.$w) || (!alignment && asked.$w > have.$w) {
                    return Some(stringify!($w));
                }
            )*
            None
        }
    };
}

limits! {
    max_texture_dimension_1d: maxTextureDimension1D,
    max_texture_dimension_2d: maxTextureDimension2D,
    max_texture_dimension_3d: maxTextureDimension3D,
    max_texture_array_layers: maxTextureArrayLayers,
    max_bind_groups: maxBindGroups,
    max_bind_groups_plus_vertex_buffers: maxBindGroupsPlusVertexBuffers,
    max_bindings_per_bind_group: maxBindingsPerBindGroup,
    max_dynamic_uniform_buffers_per_pipeline_layout: maxDynamicUniformBuffersPerPipelineLayout,
    max_dynamic_storage_buffers_per_pipeline_layout: maxDynamicStorageBuffersPerPipelineLayout,
    max_sampled_textures_per_shader_stage: maxSampledTexturesPerShaderStage,
    max_samplers_per_shader_stage: maxSamplersPerShaderStage,
    max_storage_buffers_per_shader_stage: maxStorageBuffersPerShaderStage,
    max_storage_textures_per_shader_stage: maxStorageTexturesPerShaderStage,
    max_uniform_buffers_per_shader_stage: maxUniformBuffersPerShaderStage,
    max_uniform_buffer_binding_size: maxUniformBufferBindingSize,
    max_storage_buffer_binding_size: maxStorageBufferBindingSize,
    min_uniform_buffer_offset_alignment: minUniformBufferOffsetAlignment,
    min_storage_buffer_offset_alignment: minStorageBufferOffsetAlignment,
    max_vertex_buffers: maxVertexBuffers,
    max_buffer_size: maxBufferSize,
    max_vertex_attributes: maxVertexAttributes,
    max_vertex_buffer_array_stride: maxVertexBufferArrayStride,
    max_inter_stage_shader_variables: maxInterStageShaderVariables,
    max_color_attachments: maxColorAttachments,
    max_color_attachment_bytes_per_sample: maxColorAttachmentBytesPerSample,
    max_compute_workgroup_storage_size: maxComputeWorkgroupStorageSize,
    max_compute_invocations_per_workgroup: maxComputeInvocationsPerWorkgroup,
    max_compute_workgroup_size_x: maxComputeWorkgroupSizeX,
    max_compute_workgroup_size_y: maxComputeWorkgroupSizeY,
    max_compute_workgroup_size_z: maxComputeWorkgroupSizeZ,
    max_compute_workgroups_per_dimension: maxComputeWorkgroupsPerDimension,
    max_immediate_size: maxImmediateSize,
}

pub fn adapter_info(i: &WGPUAdapterInfo) -> wgpu::AdapterInfo {
    let [vendor, architecture, device, description] = [i.vendor, i.architecture, i.device, i.description].map(string);
    let name = [description, format!("{vendor} {architecture}").trim().to_string(), device]
        .into_iter()
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    wgpu::AdapterInfo {
        name,
        vendor: i.vendorID,
        device: i.deviceID,
        device_type: match i.adapterType {
            ffi::adapter_type::DISCRETE_GPU => wgpu::DeviceType::DiscreteGpu,
            ffi::adapter_type::INTEGRATED_GPU => wgpu::DeviceType::IntegratedGpu,
            ffi::adapter_type::CPU => wgpu::DeviceType::Cpu,
            _ => wgpu::DeviceType::Other,
        },
        device_pci_bus_id: String::new(),
        driver: "h5box libwebgpu".into(),
        driver_info: architecture_or(&vendor, i),
        backend: wgpu::Backend::BrowserWebGpu,
        subgroup_min_size: i.subgroupMinSize,
        subgroup_max_size: i.subgroupMaxSize,
        transient_saves_memory: None,
        limit_bucket: None,
    }
}

fn architecture_or(vendor: &str, i: &WGPUAdapterInfo) -> String {
    let architecture = string(i.architecture);
    if architecture.is_empty() { vendor.to_string() } else { format!("{vendor} | {architecture}") }
}
