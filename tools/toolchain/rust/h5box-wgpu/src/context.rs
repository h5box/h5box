//! The instance (wgpu's `InstanceInterface`), and waiting for webgpu.h's futures.
//!
//! Every callback is `AllowSpontaneous`: libwebgpu calls it in WaitAny, ProcessEvents, Submit or Present, on whichever
//! thread gets there first. What wgpu awaits (adapter, device, error scope, compilation info) is a future that, when
//! polled, waits in `wgpuInstanceWaitAny` (a futex on the event ring's bell, no spinning: docs/webgpu.md "Future 与等待")
//! until the callback has put the answer in its slot. When the GPU worker is gone WaitAny says so (`WaitStatus_Error`)
//! and the future ends with an error instead of waiting.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use crate::ffi::{self, *};
use crate::raw::Raw;
use core::future::Future;
use core::pin::Pin;
use core::task::{Context as TaskContext, Poll};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use wgpu::custom::*;

/// A pointer moved to another thread with the answer it is part of.
pub struct SendPtr<T>(pub *mut T);
unsafe impl<T> Send for SendPtr<T> {}

/// Where a callback puts its answer, for whoever waits.
pub struct Slot<T> {
    value: Mutex<Option<T>>,
    ready: Condvar,
}

impl<T> Slot<T> {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { value: Mutex::new(None), ready: Condvar::new() })
    }

    pub fn put(&self, v: T) {
        *self.value.lock().unwrap() = Some(v);
        self.ready.notify_all();
    }

    fn take(&self) -> Option<T> {
        self.value.lock().unwrap().take()
    }

    /// After WaitAny said the future is complete: its callback has run, or is running on another thread.
    fn take_when_put(&self) -> T {
        let mut v = self.value.lock().unwrap();
        loop {
            if let Some(v) = v.take() {
                return v;
            }
            v = self.ready.wait(v).unwrap();
        }
    }

    /// The pointer a callback gets as its first userdata: one reference, given back by `from_userdata`.
    pub fn userdata(self: &Arc<Self>) -> *mut core::ffi::c_void {
        Arc::into_raw(self.clone()) as *mut _
    }

    /// # Safety
    /// `p` came from `userdata` and is taken once.
    pub unsafe fn from_userdata(p: *mut core::ffi::c_void) -> Arc<Self> {
        unsafe { Arc::from_raw(p as *const Self) }
    }
}

/// How a wait ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Waited {
    Done,
    TimedOut,
    /// The GPU worker will answer nothing more (it went, or a ring was given up).
    Gone,
}

/// Set once a callback has returned (WaitAny can say a future is complete while its callback still runs on another
/// thread: who waits for it waits for this too).
#[derive(Default)]
pub struct Flag {
    set: Mutex<bool>,
    changed: Condvar,
}

impl Flag {
    pub fn set(&self) {
        *self.set.lock().unwrap() = true;
        self.changed.notify_all();
    }

    pub fn is_set(&self) -> bool {
        *self.set.lock().unwrap()
    }

    fn wait(&self) {
        let mut set = self.set.lock().unwrap();
        while !*set {
            set = self.changed.wait(set).unwrap();
        }
    }
}

/// A callback of wgpu's (map, work done), called once: from libwebgpu's callback, or with the answer for "the
/// worker is gone" if it goes first.
pub struct Once<A> {
    callback: Mutex<Option<Box<dyn FnOnce(A) + Send>>>,
    pub flag: Arc<Flag>,
}

impl<A> Once<A> {
    pub fn call(&self, a: A) {
        let cb = self.callback.lock().unwrap().take();
        if let Some(cb) = cb {
            cb(a);
        }
        self.flag.set();
    }

    /// # Safety
    /// `p` is the userdata `Context::on` gave the callback, taken once.
    pub unsafe fn from_userdata(p: *mut core::ffi::c_void) -> Arc<Self> {
        unsafe { Arc::from_raw(p as *const Self) }
    }
}

/// A callback wgpu wants called and does not await: `poll` with a wait waits for these.
struct Pending {
    future: WGPUFuture,
    flag: Arc<Flag>,
    /// Calls it with "the worker is gone".
    fail: Box<dyn FnOnce() + Send>,
}

impl core::fmt::Debug for Pending {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        write!(f, "Pending({})", self.future.id)
    }
}

#[derive(Debug)]
struct Inner {
    raw: Raw<WGPUInstanceImpl>,
    pending: Mutex<Vec<Pending>>,
    /// Why the last request for an adapter gave none (libwebgpu's message).
    why: Mutex<String>,
}

/// h5box's WebGPU instance (libwebgpu's, with `TimedWaitAny`). Cheap to clone.
#[derive(Debug, Clone)]
pub struct Context(Arc<Inner>);

impl Context {
    pub fn create() -> Self {
        let feature = ffi::instance_feature_name::TIMED_WAIT_ANY;
        let desc = WGPUInstanceDescriptor { requiredFeatureCount: 1, requiredFeatures: &feature, ..Default::default() };
        let raw = Raw::owned(unsafe { wgpuCreateInstance(&desc) });
        Self(Arc::new(Inner { raw, pending: Mutex::new(Vec::new()), why: Mutex::new(String::new()) }))
    }

    pub fn raw(&self) -> WGPUInstance {
        self.0.raw.ptr()
    }

    /// Why the last request for an adapter gave none.
    pub fn why(&self) -> String {
        self.0.why.lock().unwrap().clone()
    }

    fn set_why(&self, why: String) {
        *self.0.why.lock().unwrap() = why;
    }

    /// Waits for `future` at most `timeout` (None: as long as it takes, unless the worker goes).
    pub fn wait(&self, future: WGPUFuture, timeout: Option<Duration>) -> Waited {
        if future.id == 0 {
            return Waited::Gone;
        }
        let ns = timeout.map_or(u64::MAX, |t| u64::try_from(t.as_nanos()).unwrap_or(u64::MAX));
        let mut info = WGPUFutureWaitInfo { future, completed: 0 };
        match unsafe { wgpuInstanceWaitAny(self.raw(), 1, &mut info, ns) } {
            ffi::wait_status::SUCCESS => Waited::Done,
            ffi::wait_status::TIMED_OUT => Waited::TimedOut,
            _ => Waited::Gone,
        }
    }

    pub fn process_events(&self) {
        unsafe { wgpuInstanceProcessEvents(self.raw()) }
    }

    /// Asks libwebgpu for a callback: `ask` gets the userdata (an `Arc<Once<A>>` for the trampoline to take with
    /// `Once::from_userdata` and call) and gives the future. `callback` is called once, with what the trampoline
    /// makes of the answer, or with `gone` if the worker goes first; `poll` with a wait waits for it.
    pub fn on<A: Send + 'static>(&self, callback: Box<dyn FnOnce(A) + Send>, gone: A, ask: impl FnOnce(*mut core::ffi::c_void) -> WGPUFuture) -> Arc<Flag> {
        let once = Arc::new(Once { callback: Mutex::new(Some(callback)), flag: Arc::new(Flag::default()) });
        let future = ask(Arc::into_raw(once.clone()) as *mut _);
        let flag = once.flag.clone();
        if future.id == 0 {
            // Not asked (no worker): answered now.
            once.call(gone);
            return flag;
        }
        let mut pending = self.0.pending.lock().unwrap();
        pending.retain(|p| !p.flag.is_set());
        pending.push(Pending { future, flag: flag.clone(), fail: Box::new(move || once.call(gone)) });
        flag
    }

    /// Waits until each callback asked for so far has returned, at most until `deadline`. When the worker goes,
    /// the callbacks still waiting are called with their "gone" answer.
    pub fn wait_pending(&self, deadline: Option<Instant>) -> Result<(), Waited> {
        let waiting: Vec<_> = {
            let pending = self.0.pending.lock().unwrap();
            pending.iter().filter(|p| !p.flag.is_set()).map(|p| (p.future, p.flag.clone())).collect()
        };
        for (future, flag) in waiting {
            let left = deadline.map(|d| d.saturating_duration_since(Instant::now()));
            match self.wait(future, left) {
                Waited::Done => flag.wait(),
                Waited::TimedOut => return Err(Waited::TimedOut),
                Waited::Gone => {
                    self.fail_pending();
                    return Err(Waited::Gone);
                }
            }
        }
        self.0.pending.lock().unwrap().retain(|p| !p.flag.is_set());
        Ok(())
    }

    pub fn pending_empty(&self) -> bool {
        let mut pending = self.0.pending.lock().unwrap();
        pending.retain(|p| !p.flag.is_set());
        pending.is_empty()
    }

    fn fail_pending(&self) {
        let failed: Vec<_> = core::mem::take(&mut *self.0.pending.lock().unwrap());
        for p in failed {
            (p.fail)();
        }
    }
}

/// A future that waits in WaitAny for `future`, whose callback puts its answer in `slot`; `answer` turns that (or,
/// as Err, why none will come) into what wgpu wants.
pub struct Answer<R, F> {
    ctx: Context,
    future: WGPUFuture,
    slot: Arc<Slot<R>>,
    answer: Option<F>,
}

impl<R, F> Answer<R, F> {
    pub fn new<T>(ctx: &Context, future: WGPUFuture, slot: Arc<Slot<R>>, answer: F) -> Self
    where
        F: FnOnce(&Context, Result<R, String>) -> T,
    {
        Self { ctx: ctx.clone(), future, slot, answer: Some(answer) }
    }
}

impl<R, F> Unpin for Answer<R, F> {}

impl<R, T, F: FnOnce(&Context, Result<R, String>) -> T> Future for Answer<R, F> {
    type Output = T;

    fn poll(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<T> {
        let this = self.get_mut();
        let r = match this.slot.take() {
            Some(r) => Ok(r),
            None => match this.ctx.wait(this.future, None) {
                Waited::Done => Ok(this.slot.take_when_put()),
                _ => Err("the GPU worker is gone (no answer will come)".to_string()),
            },
        };
        let answer = this.answer.take().expect("an Answer polled after it was ready");
        Poll::Ready(answer(&this.ctx, r))
    }
}

/// A callback for `mode`: spontaneous (see the top).
pub const MODE: WGPUCallbackMode = ffi::callback_mode::ALLOW_SPONTANEOUS;

// --- the instance -----------------------------------------------------------------------------------------------

type AdapterAnswer = Result<SendPtr<WGPUAdapterImpl>, String>;

unsafe extern "C" fn on_adapter(status: WGPURequestAdapterStatus, adapter: WGPUAdapter, message: WGPUStringView, ud: *mut core::ffi::c_void, _: *mut core::ffi::c_void) {
    let slot = unsafe { Slot::<AdapterAnswer>::from_userdata(ud) };
    slot.put(if status == ffi::request_adapter_status::SUCCESS && !adapter.is_null() {
        Ok(SendPtr(adapter))
    } else {
        Err(crate::conv::string(message))
    });
}

fn not_found(ctx: &Context, why: String) -> Result<DispatchAdapter, wgpu::RequestAdapterError> {
    ctx.set_why(why);
    Err(wgpu::RequestAdapterError::NotFound {
        active_backends: wgpu::Backends::BROWSER_WEBGPU,
        requested_backends: wgpu::Backends::BROWSER_WEBGPU,
        supported_backends: wgpu::Backends::BROWSER_WEBGPU,
        no_fallback_backends: wgpu::Backends::empty(),
        no_adapter_backends: wgpu::Backends::BROWSER_WEBGPU,
        incompatible_surface_backends: wgpu::Backends::empty(),
    })
}

impl Context {
    pub fn request_adapter_raw(&self, options: &wgpu::RequestAdapterOptions<'_, '_>) -> impl Future<Output = Result<DispatchAdapter, wgpu::RequestAdapterError>> + Send + 'static + use<> {
        let surface = options.compatible_surface.and_then(|s| s.as_custom::<crate::surface::Surface>()).map_or(core::ptr::null_mut(), |s| s.raw.ptr());
        let opts = WGPURequestAdapterOptions {
            featureLevel: ffi::feature_level::CORE,
            powerPreference: match options.power_preference {
                wgpu::PowerPreference::LowPower => ffi::power_preference::LOW_POWER,
                wgpu::PowerPreference::HighPerformance => ffi::power_preference::HIGH_PERFORMANCE,
                _ => ffi::power_preference::UNDEFINED,
            },
            forceFallbackAdapter: options.force_fallback_adapter as WGPUBool,
            compatibleSurface: surface,
            ..Default::default()
        };
        let slot = Slot::<AdapterAnswer>::new();
        let info = WGPURequestAdapterCallbackInfo { mode: MODE, callback: Some(on_adapter), userdata1: slot.userdata(), ..Default::default() };
        let future = unsafe { wgpuInstanceRequestAdapter(self.raw(), &opts, info) };
        Answer::new(self, future, slot, |ctx, r| match r {
            Ok(Ok(p)) => Ok(DispatchAdapter::custom(crate::device::Adapter::new(ctx, Raw::owned(p.0)))),
            Ok(Err(why)) | Err(why) => not_found(ctx, why),
        })
    }
}

impl InstanceInterface for Context {
    fn new(_desc: wgpu::InstanceDescriptor) -> Self {
        Self::create()
    }

    unsafe fn create_surface(&self, target: wgpu::SurfaceTargetUnsafe) -> Result<DispatchSurface, wgpu::CreateSurfaceError> {
        crate::surface::create(self, target)
    }

    fn request_adapter(&self, options: &wgpu::RequestAdapterOptions<'_, '_>) -> Pin<Box<dyn RequestAdapterFuture>> {
        Box::pin(self.request_adapter_raw(options))
    }

    fn poll_all_devices(&self, force_wait: bool) -> bool {
        self.process_events();
        if force_wait {
            let _ = self.wait_pending(None);
        }
        self.pending_empty()
    }

    fn wgsl_language_features(&self) -> wgpu::WgslLanguageFeatures {
        let mut names = WGPUSupportedWGSLLanguageFeatures { featureCount: 0, features: core::ptr::null() };
        unsafe { wgpuInstanceGetWGSLLanguageFeatures(self.raw(), &mut names) };
        let list = if names.features.is_null() { &[][..] } else { unsafe { core::slice::from_raw_parts(names.features, names.featureCount) } };
        use ffi::wgsl_language_feature_name as n;
        let mut features = wgpu::WgslLanguageFeatures::empty();
        for &f in list {
            features |= match f {
                n::READONLY_AND_READWRITE_STORAGE_TEXTURES => wgpu::WgslLanguageFeatures::ReadOnlyAndReadWriteStorageTextures,
                n::PACKED_4X8_INTEGER_DOT_PRODUCT => wgpu::WgslLanguageFeatures::Packed4x8IntegerDotProduct,
                n::UNRESTRICTED_POINTER_PARAMETERS => wgpu::WgslLanguageFeatures::UnrestrictedPointerParameters,
                n::POINTER_COMPOSITE_ACCESS => wgpu::WgslLanguageFeatures::PointerCompositeAccess,
                _ => wgpu::WgslLanguageFeatures::empty(),
            };
        }
        unsafe { wgpuSupportedWGSLLanguageFeaturesFreeMembers(names) };
        features
    }

    fn enumerate_adapters(&self, backends: wgpu::Backends) -> Pin<Box<dyn EnumerateAdapterFuture>> {
        let options = wgpu::RequestAdapterOptions::default();
        let request = backends.contains(wgpu::Backends::BROWSER_WEBGPU).then(|| self.request_adapter_raw(&options));
        Box::pin(async move {
            match request {
                Some(r) => r.await.into_iter().collect(),
                None => Vec::new(),
            }
        })
    }
}
