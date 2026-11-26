//! A reference to a webgpu.h object: released when dropped, added to when cloned.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use crate::ffi;
use core::fmt;

pub trait Object {
    /// # Safety
    /// `p` is a live object of this type.
    unsafe fn add_ref(p: *mut Self);
    /// # Safety
    /// `p` is a live object of this type, with a reference the caller gives up.
    unsafe fn release(p: *mut Self);
}

macro_rules! objects {
    ($($name:ident),* $(,)?) => {
        paste_objects!($($name),*);
    };
}

macro_rules! paste_objects {
    ($($name:ident),*) => {
        $(
            impl Object for ffi::$name {
                unsafe fn add_ref(p: *mut Self) {
                    unsafe { object_fns!($name).0(p) }
                }
                unsafe fn release(p: *mut Self) {
                    unsafe { object_fns!($name).1(p) }
                }
            }
        )*
    };
}

macro_rules! object_fns {
    (WGPUAdapterImpl) => { (ffi::wgpuAdapterAddRef, ffi::wgpuAdapterRelease) };
    (WGPUBindGroupImpl) => { (ffi::wgpuBindGroupAddRef, ffi::wgpuBindGroupRelease) };
    (WGPUBindGroupLayoutImpl) => { (ffi::wgpuBindGroupLayoutAddRef, ffi::wgpuBindGroupLayoutRelease) };
    (WGPUBufferImpl) => { (ffi::wgpuBufferAddRef, ffi::wgpuBufferRelease) };
    (WGPUCommandBufferImpl) => { (ffi::wgpuCommandBufferAddRef, ffi::wgpuCommandBufferRelease) };
    (WGPUCommandEncoderImpl) => { (ffi::wgpuCommandEncoderAddRef, ffi::wgpuCommandEncoderRelease) };
    (WGPUComputePassEncoderImpl) => { (ffi::wgpuComputePassEncoderAddRef, ffi::wgpuComputePassEncoderRelease) };
    (WGPUComputePipelineImpl) => { (ffi::wgpuComputePipelineAddRef, ffi::wgpuComputePipelineRelease) };
    (WGPUDeviceImpl) => { (ffi::wgpuDeviceAddRef, ffi::wgpuDeviceRelease) };
    (WGPUInstanceImpl) => { (ffi::wgpuInstanceAddRef, ffi::wgpuInstanceRelease) };
    (WGPUPipelineLayoutImpl) => { (ffi::wgpuPipelineLayoutAddRef, ffi::wgpuPipelineLayoutRelease) };
    (WGPUQuerySetImpl) => { (ffi::wgpuQuerySetAddRef, ffi::wgpuQuerySetRelease) };
    (WGPUQueueImpl) => { (ffi::wgpuQueueAddRef, ffi::wgpuQueueRelease) };
    (WGPURenderBundleImpl) => { (ffi::wgpuRenderBundleAddRef, ffi::wgpuRenderBundleRelease) };
    (WGPURenderBundleEncoderImpl) => { (ffi::wgpuRenderBundleEncoderAddRef, ffi::wgpuRenderBundleEncoderRelease) };
    (WGPURenderPassEncoderImpl) => { (ffi::wgpuRenderPassEncoderAddRef, ffi::wgpuRenderPassEncoderRelease) };
    (WGPURenderPipelineImpl) => { (ffi::wgpuRenderPipelineAddRef, ffi::wgpuRenderPipelineRelease) };
    (WGPUSamplerImpl) => { (ffi::wgpuSamplerAddRef, ffi::wgpuSamplerRelease) };
    (WGPUShaderModuleImpl) => { (ffi::wgpuShaderModuleAddRef, ffi::wgpuShaderModuleRelease) };
    (WGPUSurfaceImpl) => { (ffi::wgpuSurfaceAddRef, ffi::wgpuSurfaceRelease) };
    (WGPUTextureImpl) => { (ffi::wgpuTextureAddRef, ffi::wgpuTextureRelease) };
    (WGPUTextureViewImpl) => { (ffi::wgpuTextureViewAddRef, ffi::wgpuTextureViewRelease) };
}

objects!(
    WGPUAdapterImpl,
    WGPUBindGroupImpl,
    WGPUBindGroupLayoutImpl,
    WGPUBufferImpl,
    WGPUCommandBufferImpl,
    WGPUCommandEncoderImpl,
    WGPUComputePassEncoderImpl,
    WGPUComputePipelineImpl,
    WGPUDeviceImpl,
    WGPUInstanceImpl,
    WGPUPipelineLayoutImpl,
    WGPUQuerySetImpl,
    WGPUQueueImpl,
    WGPURenderBundleImpl,
    WGPURenderBundleEncoderImpl,
    WGPURenderPassEncoderImpl,
    WGPURenderPipelineImpl,
    WGPUSamplerImpl,
    WGPUShaderModuleImpl,
    WGPUSurfaceImpl,
    WGPUTextureImpl,
    WGPUTextureViewImpl,
);

/// One reference to an object (or none: null).
pub struct Raw<T: Object>(*mut T);

// SAFETY: libwebgpu's objects belong to the process, used from any thread (docs/webgpu.md "几个线程"); the order
// between threads is the program's, as with webgpu.h.
unsafe impl<T: Object> Send for Raw<T> {}
unsafe impl<T: Object> Sync for Raw<T> {}

impl<T: Object> Raw<T> {
    /// Takes the reference `p` comes with (null: none).
    pub fn owned(p: *mut T) -> Self {
        Self(p)
    }

    pub fn ptr(&self) -> *mut T {
        self.0
    }

    pub fn is_null(&self) -> bool {
        self.0.is_null()
    }
}

impl<T: Object> Clone for Raw<T> {
    fn clone(&self) -> Self {
        if !self.0.is_null() {
            unsafe { T::add_ref(self.0) }
        }
        Self(self.0)
    }
}

impl<T: Object> Drop for Raw<T> {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { T::release(self.0) }
        }
    }
}

impl<T: Object> fmt::Debug for Raw<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:p}", self.0)
    }
}
