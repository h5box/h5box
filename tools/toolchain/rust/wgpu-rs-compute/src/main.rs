//! wgpu-rs-compute: compute with wgpu's public API on h5box's WebGPU (h5box-wgpu), as wgpu-compute.c does with
//! webgpu.h. A storage buffer of N u32 is scanned in workgroups of 256 (each element becomes the sum of its block up
//! to it) and summed (atomicAdd), read back (map_async, then poll) and checked on the CPU.
//!
//!   wgpu-rs-compute [--n N] [--threads ROUNDS]
//!
//! Prints "adapter NAME | BACKEND | DRIVER"; "compute N direct ok" and "compute N indirect ok" (dispatch_workgroups,
//! dispatch_workgroups_indirect; else "... failed AT GOT WANT" and exit 1); a shader with an error, in a validation
//! error scope: "bad-shader KIND MESSAGE" and its compilation info "compilation-info ERRORS LINE:COLUMN"; something
//! WebGPU does not have (clear_texture), in a scope: "unsupported KIND MESSAGE"; "times dispatch-ms MS". --threads R
//! (default 4): R rounds where one thread makes the buffers and the bind group and writes the data (write_buffer),
//! a second encodes the dispatch, submits it and asks for the map, and this one waits (poll) and checks: "threads R ok
//! min MS median MS max MS", else "threads failed ROUND WHY" and exit 1. Last, the device is destroyed: "lost
//! Destroyed MESSAGE" (exit 1 if it is not said within 10 s). An error no scope caught: "uncaptured-error KIND
//! MESSAGE". Without an adapter: "no-adapter WHY", exit 3; without a device: "no-device WHY", exit 4.
//!
//! h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).

use std::process::exit;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

const BLOCK: u32 = 256;
const SCAN: &str = r"
@group(0) @binding(0) var<storage, read> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;
@group(0) @binding(2) var<storage, read_write> total: atomic<u32>;
var<workgroup> part: array<u32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_id) l: vec3u) {
  let v = src[g.x];
  part[l.x] = v;
  workgroupBarrier();
  for (var d = 1u; d < 256u; d = d * 2u) {
    var add = 0u;
    if (l.x >= d) { add = part[l.x - d]; }
    workgroupBarrier();
    part[l.x] = part[l.x] + add;
    workgroupBarrier();
  }
  dst[g.x] = part[l.x];
  atomicAdd(&total, v);
}
";

fn bytes(v: &[u32]) -> &[u8] {
    // SAFETY: plain numbers, read as bytes.
    unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), std::mem::size_of_val(v)) }
}

/// What one dispatch uses.
struct Work {
    readback: wgpu::Buffer,
    dst: wgpu::Buffer,
    total: wgpu::Buffer,
    indirect: wgpu::Buffer,
    group: wgpu::BindGroup,
}

struct Gpu {
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::ComputePipeline,
    n: u32,
    data: Vec<u32>,
}

impl Gpu {
    /// The buffers and the bind group, the data written to the source.
    fn work(&self) -> Work {
        let size = u64::from(self.n) * 4;
        let buffer = |size: u64, usage| self.device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage, mapped_at_creation: false });
        let src = buffer(size, wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST);
        let dst = buffer(size, wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC);
        let total = buffer(4, wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST);
        let indirect = buffer(12, wgpu::BufferUsages::INDIRECT | wgpu::BufferUsages::COPY_DST);
        let readback = buffer(size + 4, wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST);
        self.queue.write_buffer(&src, 0, bytes(&self.data));
        self.queue.write_buffer(&indirect, 0, bytes(&[self.n / BLOCK, 1, 1]));
        let group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: src.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: dst.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 2, resource: total.as_entire_binding() },
            ],
        });
        Work { readback, dst, total, indirect, group }
    }

    /// Encodes the dispatch and the copies to the read-back buffer, and submits them.
    fn dispatch(&self, w: &Work, indirect: bool) {
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(&w.total, 0, None);
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &w.group, &[]);
            if indirect {
                pass.dispatch_workgroups_indirect(&w.indirect, 0);
            } else {
                pass.dispatch_workgroups(self.n / BLOCK, 1, 1);
            }
        }
        let size = u64::from(self.n) * 4;
        encoder.copy_buffer_to_buffer(&w.dst, 0, &w.readback, 0, size);
        encoder.copy_buffer_to_buffer(&w.total, 0, &w.readback, size, 4);
        self.queue.submit([encoder.finish()]);
    }

    /// The read-back buffer, mapped, checked against the CPU's sums: None if right, else why.
    fn check(&self, w: &Work) -> Option<String> {
        let view = match w.readback.get_mapped_range(..) {
            Ok(v) => v,
            Err(e) => return Some(format!("not mapped ({e})")),
        };
        let got: Vec<u32> = view.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
        drop(view);
        w.readback.unmap();
        let (mut sum, mut total) = (0u32, 0u32);
        for (i, &v) in self.data.iter().enumerate() {
            sum = if i as u32 % BLOCK == 0 { v } else { sum.wrapping_add(v) };
            total = total.wrapping_add(v);
            if got[i] != sum {
                return Some(format!("{i} {} {sum}", got[i]));
            }
        }
        (got[self.n as usize] != total).then(|| format!("total {} {total}", got[self.n as usize]))
    }
}

/// Maps the read-back buffer and waits for it here (poll); then checks.
fn map_and_check(gpu: &Gpu, w: &Work) -> Option<String> {
    let (tx, rx) = mpsc::channel();
    w.readback.slice(..).map_async(wgpu::MapMode::Read, move |r| drop(tx.send(r)));
    if let Err(e) = gpu.device.poll(wgpu::PollType::wait_indefinitely()) {
        return Some(format!("poll: {e}"));
    }
    match rx.try_recv() {
        Ok(Ok(())) => gpu.check(w),
        Ok(Err(e)) => Some(format!("map: {e}")),
        Err(_) => Some("map: no answer after poll".into()),
    }
}

fn kind(e: &wgpu::Error) -> &'static str {
    match e {
        wgpu::Error::OutOfMemory { .. } => "OutOfMemory",
        wgpu::Error::Validation { .. } => "Validation",
        wgpu::Error::Internal { .. } => "Internal",
    }
}

fn one_line(e: &wgpu::Error) -> String {
    let s = e.to_string().replace('\n', " ");
    s.chars().take(160).collect()
}

/// Something in a validation error scope: what the scope caught.
fn in_scope(device: &wgpu::Device, f: impl FnOnce()) -> String {
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    f();
    match pollster::block_on(scope.pop()) {
        Some(e) => format!("{} {}", kind(&e), one_line(&e)),
        None => "none".into(),
    }
}

fn threads(gpu: &Arc<Gpu>, rounds: u32) -> Result<Vec<f64>, String> {
    let mut times = Vec::new();
    for r in 0..rounds {
        let t = Instant::now();
        let g = gpu.clone();
        let work = std::thread::spawn(move || g.work()).join().map_err(|_| format!("{r} the first thread panicked"))?;
        let (g, work) = (gpu.clone(), Arc::new(work));
        let w = work.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            g.dispatch(&w, false);
            w.readback.slice(..).map_async(wgpu::MapMode::Read, move |r| drop(tx.send(r)));
        })
        .join()
        .map_err(|_| format!("{r} the second thread panicked"))?;
        gpu.device.poll(wgpu::PollType::wait_indefinitely()).map_err(|e| format!("{r} poll: {e}"))?;
        match rx.try_recv() {
            Ok(Ok(())) => {}
            other => return Err(format!("{r} map: {other:?}")),
        }
        if let Some(why) = gpu.check(&work) {
            return Err(format!("{r} {why}"));
        }
        times.push(t.elapsed().as_secs_f64() * 1e3);
    }
    times.sort_by(f64::total_cmp);
    Ok(times)
}

fn main() {
    let (mut n, mut rounds) = (4096u32, 4u32);
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match (arg.as_str(), args.next().and_then(|v| v.parse().ok())) {
            ("--n", Some(v)) if v > 0 && v % BLOCK == 0 => n = v,
            ("--threads", Some(v)) => rounds = v,
            _ => {
                eprintln!("usage: wgpu-rs-compute [--n N (a multiple of {BLOCK})] [--threads ROUNDS]");
                exit(2);
            }
        }
    }
    let picked = match h5box_wgpu::pick(wgpu::PowerPreference::None, wgpu::InstanceDescriptor::new_without_display_handle, |_| Ok(None)) {
        Ok(p) => p,
        Err(why) => {
            println!("no-adapter {why}");
            exit(3);
        }
    };
    let info = picked.adapter.get_info();
    println!("adapter {} | {:?} | {}", info.name, info.backend, info.driver);
    let (device, queue) = match pollster::block_on(picked.adapter.request_device(&Default::default())) {
        Ok(d) => d,
        Err(e) => {
            println!("no-device {e}");
            exit(4);
        }
    };
    device.on_uncaptured_error(Arc::new(|e: wgpu::Error| println!("uncaptured-error {} {}", kind(&e), one_line(&e))));
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: None, source: wgpu::ShaderSource::Wgsl(SCAN.into()) });
    let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: None,
        layout: None,
        module: &module,
        entry_point: Some("main"),
        compilation_options: Default::default(),
        cache: None,
    });
    let data = (0..n).map(|i| i.wrapping_mul(2654435761) >> 24).collect();
    let gpu = Arc::new(Gpu { device: device.clone(), queue, pipeline, n, data });
    let mut code = 0;

    let t0 = Instant::now();
    for indirect in [false, true] {
        let w = gpu.work();
        gpu.dispatch(&w, indirect);
        let what = format!("compute {n} {}", if indirect { "indirect" } else { "direct" });
        match map_and_check(&gpu, &w) {
            None => println!("{what} ok"),
            Some(why) => {
                println!("{what} failed {why}");
                code = 1;
            }
        }
    }
    let dispatch_ms = t0.elapsed().as_secs_f64() * 1e3 / 2.0;

    let mut bad = None;
    let caught = in_scope(&device, || {
        bad = Some(device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("bad"),
            source: wgpu::ShaderSource::Wgsl("@compute @workgroup_size(1) fn main() { let x: u32 = 1.5; }".into()),
        }));
    });
    println!("bad-shader {caught}");
    let info = pollster::block_on(bad.expect("a module").get_compilation_info());
    let errors: Vec<_> = info.messages.iter().filter(|m| m.message_type == wgpu::CompilationMessageType::Error).collect();
    let at = errors.first().and_then(|m| m.location).map_or("-".into(), |l| format!("{}:{}", l.line_number, l.line_position));
    println!("compilation-info {} {at}", errors.len());

    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: None,
        size: wgpu::Extent3d { width: 4, height: 4, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    let caught = in_scope(&device, || {
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.clear_texture(&texture, &Default::default());
        drop(encoder);
    });
    println!("unsupported {caught}");
    println!("times dispatch-ms {dispatch_ms:.2}");

    match threads(&gpu, rounds) {
        Ok(t) if !t.is_empty() => println!("threads {rounds} ok min {:.1} median {:.1} max {:.1}", t[0], t[t.len() / 2], t[t.len() - 1]),
        Ok(_) => {}
        Err(why) => {
            println!("threads failed {why}");
            code = 1;
        }
    }

    let (tx, rx) = mpsc::channel();
    device.set_device_lost_callback(move |reason, message| drop(tx.send((reason, message))));
    device.destroy();
    let deadline = Instant::now() + Duration::from_secs(10);
    let lost = loop {
        // The loss comes with libwebgpu's events: a wait gives them.
        let _ = device.poll(wgpu::PollType::Wait { submission_index: None, timeout: Some(Duration::from_millis(100)) });
        match rx.try_recv() {
            Ok(l) => break Some(l),
            Err(_) if Instant::now() < deadline => continue,
            Err(_) => break None,
        }
    };
    match lost {
        Some((reason, message)) => println!("lost {reason:?} {}", message.replace('\n', " ")),
        None => {
            println!("not-lost");
            code = 1;
        }
    }
    exit(code);
}
