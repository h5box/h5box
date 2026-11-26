//! A native eframe window for h5box. SPDX-License-Identifier: Apache-2.0 OR MIT
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use eframe::{App, Frame, NativeOptions, Renderer, egui};

#[cfg(not(any(feature = "wgpu", feature = "webgpu")))]
const NAME: &str = "egui-glow-demo";
#[cfg(all(feature = "wgpu", not(feature = "webgpu")))]
const NAME: &str = "egui-wgpu-demo";

const CJK: &str = "中文显示";
const MARKS: [(&str, egui::Pos2, egui::Color32); 2] = [
    ("blue", egui::pos2(24.0, 24.0), egui::Color32::from_rgb(32, 128, 224)),
    ("orange", egui::pos2(64.0, 24.0), egui::Color32::from_rgb(224, 80, 32)),
];

#[derive(Clone, Copy)]
struct Options {
    size: [f32; 2],
    frames: Option<u64>,
    continuous: bool,
}

fn options() -> Option<Options> {
    let mut options = Options {
        size: [640.0, 480.0],
        frames: None,
        continuous: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--size" => {
                let size = args.next()?;
                let (w, h) = size.split_once('x')?;
                options.size = [w.parse::<u16>().ok()?.into(), h.parse::<u16>().ok()?.into()];
                if options.size[0] < 200.0 || options.size[1] < 160.0 {
                    return None;
                }
            }
            "--frames" => options.frames = Some(args.next()?.parse().ok().filter(|&n| n > 0)?),
            "--continuous" => options.continuous = true,
            _ => return None,
        }
    }
    Some(options)
}

struct Demo {
    options: Options,
    clicks: u32,
    text: String,
    value: u32,
    layout: Option<[f32; 8]>,
    size: Option<egui::Vec2>,
    capture_started: Option<Instant>,
    captured: Arc<AtomicBool>,
}

impl App for Demo {
    fn ui(&mut self, ui: &mut egui::Ui, _: &mut Frame) {
        for (_, at, color) in MARKS {
            ui.painter().rect_filled(egui::Rect::from_center_size(at, egui::vec2(24.0, 24.0)), 0, color);
        }
        ui.add_space(48.0);
        ui.label("eframe");
        let button = ui.button("Click");
        if button.clicked() {
            self.clicks += 1;
            println!("clicks {}", self.clicks);
        }
        let text = ui.add(egui::TextEdit::singleline(&mut self.text).hint_text("Type here"));
        if text.changed() {
            println!("text {}", self.text.escape_debug());
        }
        ui.add(egui::Slider::new(&mut self.value, 0..=100).text("Value"));
        let font = egui::FontId::proportional(24.0);
        let cjk = ui.label(egui::RichText::new(CJK).font(font.clone())).rect;

        let button = button.rect.center();
        let text = text.rect.center();
        let layout = [button.x, button.y, text.x, text.y, cjk.min.x, cjk.min.y, cjk.width(), cjk.height()];
        if self.layout != Some(layout) {
            if self.layout.is_none() {
                println!("cjk-font {}", ui.ctx().fonts_mut(|fonts| fonts.has_glyphs(&font, CJK)));
            }
            let [bx, by, tx, ty, cx, cy, cw, ch] = layout;
            println!("layout button {bx:.0} {by:.0} text {tx:.0} {ty:.0} cjk {cx:.0} {cy:.0} {cw:.0} {ch:.0}");
            self.layout = Some(layout);
        }

        let ctx = ui.ctx();
        let size = ctx.input(|input| input.viewport_rect().size());
        if self.size != Some(size) {
            println!("size {:.0} {:.0}", size.x, size.y);
            self.size = Some(size);
        }
        if let Some(limit) = self.options.frames {
            if self.capture_started.is_none() && ctx.cumulative_frame_nr() + 1 == limit {
                self.capture_started = Some(Instant::now());
                let scale = ctx.pixels_per_point();
                let close = ctx.clone();
                let captured = self.captured.clone();
                ctx.request_screenshot(move |image| {
                    for (name, at, _) in MARKS {
                        let (x, y) = ((at.x * scale).round() as usize, (at.y * scale).round() as usize);
                        if x >= image.width() || y >= image.height() {
                            eprintln!("{NAME}: screenshot too small to sample the {name} mark");
                            close.send_viewport_cmd(egui::ViewportCommand::Close);
                            return;
                        }
                        let [r, g, b, a] = image[(x, y)].to_array();
                        println!("pixel {name} {r} {g} {b} {a}");
                    }
                    println!("frames {limit}");
                    captured.store(true, Ordering::Relaxed);
                    close.send_viewport_cmd(egui::ViewportCommand::Close);
                });
            }
            if self.capture_started.is_some_and(|t| t.elapsed() > Duration::from_secs(10)) {
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            }
            ctx.request_repaint();
        } else if self.options.continuous {
            ctx.request_repaint();
        }
    }
}

fn install_cjk(ctx: &egui::Context) {
    const PATH: &str = "/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf";
    if let Ok(data) = std::fs::read(PATH) {
        let mut fonts = egui::FontDefinitions::default();
        let name = "Noto Sans SC".to_owned();
        fonts.font_data.insert(name.clone(), egui::FontData::from_owned(data).into());
        for family in fonts.families.values_mut() {
            family.push(name.clone());
        }
        ctx.set_fonts(fonts);
    }
}

fn main() -> ExitCode {
    let Some(options) = options() else {
        eprintln!("usage: {NAME} [--size WxH] [--frames N] [--continuous]");
        return ExitCode::from(2);
    };
    #[allow(unused_mut)] // only wgpu needs adapter options
    let mut native = NativeOptions {
        #[cfg(not(any(feature = "wgpu", feature = "webgpu")))]
        renderer: Renderer::Glow,
        #[cfg(any(feature = "wgpu", feature = "webgpu"))]
        renderer: Renderer::Wgpu,
        viewport: egui::ViewportBuilder::default()
            .with_app_id(NAME)
            .with_inner_size(options.size)
            .with_min_inner_size([200.0, 160.0]),
        system_font_fallback: false,
        dithering: false,
        ..Default::default()
    };
    #[cfg(feature = "wgpu")]
    {
        let mut setup = eframe::egui_wgpu::WgpuSetupCreateNew::without_display_handle();
        setup.instance_descriptor.backends = wgpu::Backends::GL;
        setup.device_descriptor = Arc::new(|adapter| wgpu::DeviceDescriptor {
            required_limits: wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits()),
            ..Default::default()
        });
        native.wgpu_options.wgpu_setup = eframe::egui_wgpu::WgpuSetup::CreateNew(setup);
    }
    // With wgpu besides, the GL setup above stays when WebGPU gives no adapter.
    #[cfg(feature = "webgpu")]
    match webgpu() {
        Ok(setup) => native.wgpu_options.wgpu_setup = setup,
        #[cfg(feature = "wgpu")]
        Err(why) => eprintln!("h5box-wgpu: backend gl ({why})"),
        #[cfg(not(feature = "wgpu"))]
        Err(why) => {
            eprintln!("{NAME}: display or renderer unavailable ({why})");
            return ExitCode::from(3);
        }
    }

    let captured = Arc::new(AtomicBool::new(false));
    let demo = Demo {
        options,
        clicks: 0,
        text: String::new(),
        value: 40,
        layout: None,
        size: None,
        capture_started: None,
        captured: captured.clone(),
    };
    let result = eframe::run_native(NAME, native, Box::new(move |context| {
        install_cjk(&context.egui_ctx);
        Ok(Box::new(demo))
    }));
    if let Err(err) = result {
        eprintln!("{NAME}: display or renderer unavailable ({err})");
        return ExitCode::from(3);
    }
    println!("close");
    if options.frames.is_some() && !captured.load(Ordering::Relaxed) {
        eprintln!("{NAME}: screenshot readback did not complete");
        return ExitCode::from(4);
    }
    ExitCode::SUCCESS
}

// The WebGPU builds' names after main, so that the lines before are those glow's and wgpu's were built from (their
// panic messages' places are in the programs).
#[cfg(all(feature = "webgpu", not(feature = "wgpu")))]
const NAME: &str = "egui-webgpu-demo";
#[cfg(all(feature = "webgpu", feature = "wgpu"))]
const NAME: &str = "egui-webgpu-gl-demo";

/// h5box's WebGPU (h5box-wgpu): the device for eframe to paint with, made before the window (WebGPU's adapter is not
/// the window's; eframe makes the window's surface on the instance). Says "h5box-wgpu: backend webgpu" on stderr.
/// Err: why WebGPU gives none ("webgpu: ...").
#[cfg(feature = "webgpu")]
fn webgpu() -> Result<eframe::egui_wgpu::WgpuSetup, String> {
    use eframe::egui_wgpu::{WgpuSetup, WgpuSetupExisting, wgpu};
    // No surface yet; GL is eframe's (above), so h5box-wgpu is built without its own.
    let gl = wgpu::InstanceDescriptor::new_without_display_handle;
    let h5box_wgpu::Picked { instance, adapter, .. } = h5box_wgpu::pick(wgpu::PowerPreference::None, gl, |_| Ok(None))?;
    let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
        required_limits: wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits()),
        ..Default::default()
    }))
    .map_err(|e| format!("webgpu: {e}"))?;
    Ok(WgpuSetup::Existing(WgpuSetupExisting { instance, adapter, device, queue }))
}
