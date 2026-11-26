//! Surfaces: a Wayland surface (WGPUSurfaceSourceWaylandSurface), as libwebgpu's surface.c makes them; what it
//! offers (two formats and their sRGB views, RGBA16Float; Fifo and Immediate; Opaque and PreMultiplied) is what
//! `get_capabilities` says. A present goes through the queue, as wgpu's backends do.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use crate::context::Context;
use crate::conv::{self, label};
use crate::device::{Adapter, Device};
use crate::ffi::{self, *};
use crate::objects::Texture;
use crate::raw::Raw;
use wgpu::custom::*;
use wgpu::rwh::{self, HandleError, RawDisplayHandle, RawWindowHandle};

#[derive(Debug)]
pub struct Surface {
    pub raw: Raw<WGPUSurfaceImpl>,
}

/// wgpu's CreateSurfaceError can be made only by wgpu: from a window whose handle cannot be had.
fn not_supported(ctx: &Context) -> wgpu::CreateSurfaceError {
    struct NoWindow;
    impl rwh::HasWindowHandle for NoWindow {
        fn window_handle(&self) -> Result<rwh::WindowHandle<'_>, HandleError> {
            Err(HandleError::NotSupported)
        }
    }
    impl rwh::HasDisplayHandle for NoWindow {
        fn display_handle(&self) -> Result<rwh::DisplayHandle<'_>, HandleError> {
            Err(HandleError::NotSupported)
        }
    }
    match wgpu::Instance::from_custom(ctx.clone()).create_surface(NoWindow) {
        Err(e) => e,
        Ok(_) => unreachable!("a window with no handle gave a surface"),
    }
}

pub fn create(ctx: &Context, target: wgpu::SurfaceTargetUnsafe) -> Result<DispatchSurface, wgpu::CreateSurfaceError> {
    #[allow(irrefutable_let_patterns)]
    let wgpu::SurfaceTargetUnsafe::RawHandle { raw_display_handle, raw_window_handle } = target else {
        return Err(not_supported(ctx));
    };
    let (Some(RawDisplayHandle::Wayland(display)), RawWindowHandle::Wayland(window)) = (raw_display_handle, raw_window_handle) else {
        eprintln!("h5box-wgpu: a surface is made on a Wayland surface here (not {raw_window_handle:?})");
        return Err(not_supported(ctx));
    };
    let mut source = WGPUSurfaceSourceWaylandSurface {
        display: display.display.as_ptr(),
        surface: window.surface.as_ptr(),
        ..Default::default()
    };
    let desc = WGPUSurfaceDescriptor { nextInChain: &mut source.chain, label: label(None) };
    let raw = Raw::owned(unsafe { wgpuInstanceCreateSurface(ctx.raw(), &desc) });
    if raw.is_null() {
        return Err(not_supported(ctx));
    }
    Ok(DispatchSurface::custom(Surface { raw }))
}

impl SurfaceInterface for Surface {
    fn get_capabilities(&self, adapter: &DispatchAdapter) -> wgpu::SurfaceCapabilities {
        let Some(adapter) = adapter.as_custom::<Adapter>() else {
            return wgpu::SurfaceCapabilities::default();
        };
        let mut caps = WGPUSurfaceCapabilities::default();
        if unsafe { wgpuSurfaceGetCapabilities(self.raw.ptr(), adapter.raw.ptr(), &mut caps) } != ffi::status::SUCCESS {
            return wgpu::SurfaceCapabilities::default();
        }
        fn list<T: Copy>(p: *const T, n: usize) -> Vec<T> {
            if p.is_null() { Vec::new() } else { unsafe { core::slice::from_raw_parts(p, n) }.to_vec() }
        }
        let formats: Vec<_> = list(caps.formats, caps.formatCount).into_iter().filter_map(conv::texture_format_from).collect();
        let present_modes = list(caps.presentModes, caps.presentModeCount).into_iter().filter_map(conv::present_mode_from).collect();
        let alpha_modes = list(caps.alphaModes, caps.alphaModeCount).into_iter().filter_map(conv::alpha_mode_from).collect();
        let usages = wgpu::TextureUsages::from_bits_truncate(caps.usages as u32);
        unsafe { wgpuSurfaceCapabilitiesFreeMembers(caps) };
        wgpu::SurfaceCapabilities {
            format_capabilities: formats.iter().map(|&format| wgpu::SurfaceFormatCapabilities { format, color_spaces: wgpu::SurfaceColorSpaces::SRGB }).collect(),
            formats,
            present_modes,
            alpha_modes,
            usages,
        }
    }

    fn configure(&self, device: &DispatchDevice, config: &wgpu::SurfaceConfiguration) {
        let Some(device) = device.as_custom::<Device>() else { return };
        if !matches!(config.color_space, wgpu::SurfaceColorSpace::Auto | wgpu::SurfaceColorSpace::Srgb) {
            device.core.unsupported(&format!("the surface colour space {:?}", config.color_space));
        }
        let view_formats: Vec<u32> = config.view_formats.iter().map(|&f| conv::texture_format(f)).collect();
        let c = WGPUSurfaceConfiguration {
            device: device.core.raw.ptr(),
            format: conv::texture_format(config.format),
            usage: config.usage.bits() as u64,
            width: config.width,
            height: config.height,
            viewFormatCount: view_formats.len(),
            viewFormats: view_formats.as_ptr(),
            alphaMode: conv::alpha_mode(config.alpha_mode),
            presentMode: conv::present_mode(config.present_mode),
            ..Default::default()
        };
        unsafe { wgpuSurfaceConfigure(self.raw.ptr(), &c) };
    }

    fn get_current_texture(&self) -> (Option<DispatchTexture>, wgpu::SurfaceStatus, DispatchSurfaceOutputDetail) {
        let mut st = WGPUSurfaceTexture::default();
        unsafe { wgpuSurfaceGetCurrentTexture(self.raw.ptr(), &mut st) };
        use ffi::surface_get_current_texture_status as s;
        let status = match st.status {
            s::SUCCESS_OPTIMAL => wgpu::SurfaceStatus::Good,
            s::SUCCESS_SUBOPTIMAL => wgpu::SurfaceStatus::Suboptimal,
            s::TIMEOUT => wgpu::SurfaceStatus::Timeout,
            s::OUTDATED => wgpu::SurfaceStatus::Outdated,
            s::LOST => wgpu::SurfaceStatus::Lost,
            // Not configured (libwebgpu's one error here): as wgpu's own backends report it.
            _ => wgpu::SurfaceStatus::Validation,
        };
        let texture = Raw::owned(st.texture);
        let texture = (!texture.is_null()).then(|| DispatchTexture::custom(Texture { raw: texture }));
        (texture, status, DispatchSurfaceOutputDetail::custom(OutputDetail { surface: self.raw.clone() }))
    }
}

/// A frame: presented through the queue (wgpu calls `Queue::present`), or dropped.
#[derive(Debug)]
pub struct OutputDetail {
    surface: Raw<WGPUSurfaceImpl>,
}

impl OutputDetail {
    pub fn present(&self) {
        unsafe { wgpuSurfacePresent(self.surface.ptr()) };
    }
}

impl SurfaceOutputDetailInterface for OutputDetail {
    fn texture_discard(&self) {
        // A frame not presented: the page keeps the one before (libwebgpu draws into the canvas only at present).
    }

    fn texture_release(&self) {}
}
