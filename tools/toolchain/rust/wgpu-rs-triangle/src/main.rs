//! wgpu-rs-triangle: a window drawn with wgpu's public API only (docs/webgpu.md "Rust"): an orange triangle over
//! a blue background, from a vertex buffer, coloured by a uniform in a bind group, with a WGSL shader; the window is
//! winit's (Wayland). What a wgpu program for any platform does; for the display's tests and for measuring. Built
//! with the feature `webgpu` it draws with h5box's WebGPU (h5box-wgpu: wgpu's custom backend), and with `gles` as
//! well it falls back to wgpu's GL backend when WebGPU gives no adapter (stderr says which it took):
//!
//!   wgpu-rs-triangle [--frames N] [--size WxH]
//!
//! Prints "adapter NAME | BACKEND | DRIVER", "request-ms ADAPTER DEVICE", "format FORMAT", "configure W H",
//! "first-frame MS" (from start to the first present), and after N frames (default: until closed) "pixel center
//! R G B A" and "pixel corner R G B A" (the last frame drawn once more into a texture and read back), "frames N mean
//! MS median MS p95 MS" (between presents), then exits 0; "close" and exit 0 when the window is closed. Without an
//! adapter it prints "no-adapter MESSAGE" and exits 3. Built with the feature `log`, WGPU_RS_LOG=LEVEL (error ..
//! trace) prints the log of wgpu and winit on stderr (not by default: the formatting is a quarter of a megabyte).
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use std::process::exit;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Instant;

use winit::application::ApplicationHandler;
use winit::event::WindowEvent;
use winit::event_loop::{ActiveEventLoop, EventLoop};
use winit::window::{Window, WindowAttributes, WindowId};

const SHADER: &str = r"
struct U { tint: vec4f };
@group(0) @binding(0) var<uniform> u: U;
struct V { @builtin(position) pos: vec4f, @location(0) color: vec3f };
@vertex fn vs(@location(0) p: vec2f, @location(1) c: vec3f) -> V { return V(vec4f(p, 0.0, 1.0), c); }
@fragment fn fs(v: V) -> @location(0) vec4f { return vec4f(v.color, 1.0) * u.tint; }
";
const CLEAR: wgpu::Color = wgpu::Color { r: 0.0, g: 0.25, b: 0.5, a: 1.0 };
/// The triangle: position, colour (orange).
const VERTICES: [f32; 15] = [-0.5, -0.5, 1.0, 0.5, 0.0, 0.5, -0.5, 1.0, 0.5, 0.0, 0.0, 0.5, 1.0, 0.5, 0.0];

/// Dropped in this order: the surface before its window.
struct Gpu {
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    pipeline: wgpu::RenderPipeline,
    vertices: wgpu::Buffer,
    group: wgpu::BindGroup,
    window: Box<dyn Window>,
}

struct App {
    start: Instant,
    frames: Option<u64>,
    size: (u32, u32),
    gpu: Option<Gpu>,
    presents: Vec<Instant>,
}

/// The exit status, set before the event loop ends.
static CODE: AtomicI32 = AtomicI32::new(0);

fn bytes<T: Copy>(v: &[T]) -> &[u8] {
    // SAFETY: plain numbers, read as bytes.
    unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), std::mem::size_of_val(v)) }
}

impl Gpu {
    fn new(app: &App, event_loop: &dyn ActiveEventLoop) -> Result<Gpu, String> {
        let attrs = WindowAttributes::default()
            .with_title("wgpu-rs-triangle")
            .with_surface_size(winit::dpi::PhysicalSize::new(app.size.0, app.size.1));
        let window = event_loop.create_window(attrs).map_err(|e| e.to_string())?;
        let display = window.rwh_06_display_handle().display_handle().map_err(|e| e.to_string())?.as_raw();
        let handle = window.rwh_06_window_handle().window_handle().map_err(|e| e.to_string())?.as_raw();
        let gl = || wgpu::InstanceDescriptor::new_with_display_handle(Box::new(event_loop.owned_display_handle()));
        // SAFETY: the window outlives the surface (both are in Gpu, the surface dropped first).
        let surface = |instance: &wgpu::Instance| {
            let target = wgpu::SurfaceTargetUnsafe::RawHandle { raw_display_handle: Some(display), raw_window_handle: handle };
            unsafe { instance.create_surface_unsafe(target) }.map_err(|e| e.to_string())
        };
        let t0 = Instant::now();
        let (surface, adapter) = adapter(gl, surface).map_err(|e| format!("no-adapter {e}"))?;
        let t1 = Instant::now();
        let info = adapter.get_info();
        println!("adapter {} | {:?} | {}", info.name, info.backend, info.driver);
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            required_limits: wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits()),
            ..Default::default()
        }))
        .map_err(|e| format!("no-device {e}"))?;
        println!("request-ms {:.2} {:.2}", (t1 - t0).as_secs_f64() * 1e3, t1.elapsed().as_secs_f64() * 1e3);
        let caps = surface.get_capabilities(&adapter);
        let format = caps.formats.iter().copied().find(|f| !f.is_srgb()).unwrap_or(caps.formats[0]);
        println!("format {format:?}");
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            width: app.size.0,
            height: app.size.1,
            present_mode: wgpu::PresentMode::Fifo,
            desired_maximum_frame_latency: 2,
            alpha_mode: caps.alpha_modes[0],
            view_formats: vec![],
            color_space: Default::default(),
        };
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: None,
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let vertices = device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: std::mem::size_of_val(&VERTICES) as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&vertices, 0, bytes(&VERTICES));
        let uniform = device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&uniform, 0, bytes(&[1f32; 4]));
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: None,
            layout: None,
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: 20,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x3],
                })],
            },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(format.into())],
            }),
            multiview_mask: None,
            cache: None,
        });
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: uniform.as_entire_binding() }],
        });
        let gpu = Gpu { window, surface, device, queue, config, pipeline, vertices, group };
        gpu.configure();
        Ok(gpu)
    }

    fn configure(&self) {
        self.surface.configure(&self.device, &self.config);
        println!("configure {} {}", self.config.width, self.config.height);
    }

    fn draw(&self, encoder: &mut wgpu::CommandEncoder, view: &wgpu::TextureView) {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations { load: wgpu::LoadOp::Clear(CLEAR), store: wgpu::StoreOp::Store },
            })],
            ..Default::default()
        });
        pass.set_pipeline(&self.pipeline);
        pass.set_bind_group(0, &self.group, &[]);
        pass.set_vertex_buffer(0, self.vertices.slice(..));
        pass.draw(0..3, 0..1);
    }

    /// Draws a frame into the surface; false when there was no texture to draw into.
    fn frame(&self) -> bool {
        let texture = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(t) | wgpu::CurrentSurfaceTexture::Suboptimal(t) => t,
            other => {
                eprintln!("wgpu-rs-triangle: no texture to draw into ({other:?})");
                return false;
            }
        };
        let view = texture.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.draw(&mut encoder, &view);
        self.queue.submit([encoder.finish()]);
        self.window.pre_present_notify();
        self.queue.present(texture);
        true
    }

    /// The frame drawn once more into a texture of the surface's format, read back: the centre and a corner, RGBA.
    fn read_back(&self) -> Result<[[u8; 4]; 2], String> {
        let (w, h) = (self.config.width, self.config.height);
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: self.config.format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });
        let row = (w * 4).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: u64::from(row * h),
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let mut encoder = self.device.create_command_encoder(&Default::default());
        self.draw(&mut encoder, &texture.create_view(&Default::default()));
        encoder.copy_texture_to_buffer(
            texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: None },
            },
            texture.size(),
        );
        self.queue.submit([encoder.finish()]);
        let slice = buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| drop(tx.send(r)));
        self.device.poll(wgpu::PollType::wait_indefinitely()).map_err(|e| e.to_string())?;
        rx.try_recv().map_err(|_| "map_async: no answer".to_string())?.map_err(|e| format!("map_async: {e}"))?;
        let data = slice.get_mapped_range().map_err(|e| e.to_string())?;
        let bgra = matches!(self.config.format, wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb);
        let pixel = |x: u32, y: u32| {
            let p = &data[(y * row + x * 4) as usize..][..4];
            if bgra { [p[2], p[1], p[0], p[3]] } else { [p[0], p[1], p[2], p[3]] }
        };
        Ok([pixel(w / 2, h / 2), pixel(2, 2)])
    }
}

impl App {
    fn finish(&mut self, event_loop: &dyn ActiveEventLoop) {
        let gpu = self.gpu.as_ref().expect("a window");
        match gpu.read_back() {
            Ok([c, k]) => {
                println!("pixel center {} {} {} {}", c[0], c[1], c[2], c[3]);
                println!("pixel corner {} {} {} {}", k[0], k[1], k[2], k[3]);
            }
            Err(e) => {
                println!("read-back-failed {e}");
                CODE.store(4, Ordering::Relaxed);
            }
        }
        let mut gaps: Vec<f64> = self.presents.windows(2).map(|w| (w[1] - w[0]).as_secs_f64() * 1e3).collect();
        if !gaps.is_empty() {
            let mean = gaps.iter().sum::<f64>() / gaps.len() as f64;
            gaps.sort_by(f64::total_cmp);
            let n = gaps.len();
            println!("frames {} mean {mean:.2} median {:.2} p95 {:.2}", self.presents.len(), gaps[n / 2], gaps[n * 95 / 100]);
        }
        event_loop.exit();
    }
}

impl ApplicationHandler for App {
    fn can_create_surfaces(&mut self, event_loop: &dyn ActiveEventLoop) {
        if self.gpu.is_some() {
            return;
        }
        match Gpu::new(self, event_loop) {
            Ok(gpu) => {
                gpu.window.request_redraw();
                self.gpu = Some(gpu);
            }
            Err(e) => {
                println!("{e}");
                CODE.store(if e.starts_with("no-adapter") { 3 } else { 1 }, Ordering::Relaxed);
                event_loop.exit();
            }
        }
    }

    fn window_event(&mut self, event_loop: &dyn ActiveEventLoop, _: WindowId, event: WindowEvent) {
        let Some(gpu) = self.gpu.as_mut() else { return };
        match event {
            WindowEvent::CloseRequested => {
                println!("close");
                event_loop.exit();
            }
            WindowEvent::SurfaceResized(size) if size.width > 0 && size.height > 0 => {
                if (size.width, size.height) != (gpu.config.width, gpu.config.height) {
                    gpu.config.width = size.width;
                    gpu.config.height = size.height;
                    gpu.configure();
                }
                gpu.window.request_redraw();
            }
            WindowEvent::RedrawRequested => {
                if !gpu.frame() {
                    return;
                }
                let now = Instant::now();
                if self.presents.is_empty() {
                    println!("first-frame {:.1}", (now - self.start).as_secs_f64() * 1e3);
                }
                self.presents.push(now);
                if self.frames.is_some_and(|n| self.presents.len() as u64 >= n) {
                    self.finish(event_loop);
                } else {
                    gpu.window.request_redraw();
                }
            }
            _ => {}
        }
    }
}

/// The window's surface and an adapter for it: h5box's WebGPU (then wgpu's GL with both features).
#[cfg(feature = "webgpu")]
fn adapter(
    gl: impl FnOnce() -> wgpu::InstanceDescriptor,
    surface: impl Fn(&wgpu::Instance) -> Result<wgpu::Surface<'static>, String>,
) -> Result<(wgpu::Surface<'static>, wgpu::Adapter), String> {
    let picked = h5box_wgpu::pick(wgpu::PowerPreference::None, gl, |i| surface(i).map(Some))?;
    Ok((picked.surface.expect("a surface"), picked.adapter))
}

/// The window's surface and an adapter for it: wgpu's GL backend. No backend for the window: no adapter either (the
/// gles backend's EGL did not start: no GPU worker).
#[cfg(not(feature = "webgpu"))]
fn adapter(
    gl: impl FnOnce() -> wgpu::InstanceDescriptor,
    surface: impl Fn(&wgpu::Instance) -> Result<wgpu::Surface<'static>, String>,
) -> Result<(wgpu::Surface<'static>, wgpu::Adapter), String> {
    let mut desc = gl();
    desc.backends = wgpu::Backends::GL;
    let instance = wgpu::Instance::new(desc);
    let surface = surface(&instance)?;
    let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        compatible_surface: Some(&surface),
        ..Default::default()
    }))
    .map_err(|e| e.to_string())?;
    Ok((surface, adapter))
}

/// The log of wgpu and winit on stderr (WGPU_RS_LOG).
#[cfg(feature = "log")]
struct Stderr;

#[cfg(feature = "log")]
impl log::Log for Stderr {
    fn enabled(&self, m: &log::Metadata) -> bool {
        m.level() <= log::max_level()
    }
    fn log(&self, r: &log::Record) {
        eprintln!("{} {}: {}", r.level(), r.target(), r.args());
    }
    fn flush(&self) {}
}

fn main() {
    let start = Instant::now();
    #[cfg(feature = "log")]
    if let Some(level) = std::env::var("WGPU_RS_LOG").ok().and_then(|l| l.parse().ok()) {
        static LOGGER: Stderr = Stderr;
        if log::set_logger(&LOGGER).is_ok() {
            log::set_max_level(level);
        }
    }
    let mut app = App { start, frames: None, size: (640, 480), gpu: None, presents: Vec::new() };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let value = args.next();
        match (arg.as_str(), value.as_deref()) {
            ("--frames", Some(n)) => app.frames = n.parse().ok().filter(|&n| n > 0),
            ("--size", Some(s)) => {
                if let Some((w, h)) = s.split_once('x').and_then(|(w, h)| Some((w.parse().ok()?, h.parse().ok()?))) {
                    app.size = (w, h);
                }
            }
            _ => {
                eprintln!("usage: wgpu-rs-triangle [--frames N] [--size WxH]");
                exit(2);
            }
        }
    }
    let event_loop = match EventLoop::new() {
        Ok(l) => l,
        Err(e) => {
            eprintln!("wgpu-rs-triangle: no display ({e})");
            exit(1);
        }
    };
    if let Err(e) = event_loop.run_app(app) {
        eprintln!("wgpu-rs-triangle: {e}");
        exit(1);
    }
    exit(CODE.load(Ordering::Relaxed));
}
