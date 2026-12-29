//! A three.js page under a Slint ShaderEffect.  Slint renders with wgpu
//! (FemtoVG on wgpu 31); the page's frames reach it through a frame importer.

use embedded_webgl::{Options, Pixels, directory_url, file_url};
use slint::ComponentHandle;
use slint::wgpu_31::wgpu;
use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

mod share;

slint::include_modules!();

const MEASURE: &str = r#"
(() => {
    const request = globalThis.requestAnimationFrame;
    // A page can ask for more than one callback a frame (two loops): the
    // callbacks of one frame have the same time, and count as one frame.
    let frames = 0, inside = 0, since = performance.now(), last = -1;
    globalThis.requestAnimationFrame = (callback) => request((time) => {
        const began = performance.now();
        callback(time);
        const now = performance.now();
        inside += now - began;
        if (time !== last) {
            last = time;
            frames++;
        }
        if (frames && now - since >= 1000) {
            embedder.postMessage({fps: frames * 1000 / (now - since), ms: inside / frames});
            frames = 0; inside = 0; since = now;
        }
    });
})();
"#;

fn number(json: &str, name: &str) -> Option<f32> {
    json.split(&format!("\"{name}\":")).nth(1)?.split([',', '}']).next()?.trim().parse().ok()
}

/// Copies the pixels of a frame into a texture of Slint's wgpu device.  The
/// texture is made again when the size changes.
fn import(texture: &mut Option<wgpu::Texture>, pixels: &Pixels, api: &slint::GraphicsAPI) -> Option<slint::Image> {
    let slint::GraphicsAPI::WGPU31 { device, queue, .. } = api else { return None };
    let size = wgpu::Extent3d { width: pixels.width, height: pixels.height, depth_or_array_layers: 1 };
    if size.width == 0 || size.height == 0 {
        return None;
    }
    if texture.as_ref().is_none_or(|texture| texture.size() != size) {
        *texture = Some(device.create_texture(&wgpu::TextureDescriptor {
            label: Some("page frame"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            // What slint::Image asks of a texture, and COPY_DST for the copy.
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        }));
    }
    let texture = texture.as_ref()?;
    queue.write_texture(
        texture.as_image_copy(),
        &pixels.rgba,
        wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4 * pixels.width), rows_per_image: None },
        size,
    );
    slint::Image::try_from(texture.clone()).ok()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    slint::BackendSelector::new().require_wgpu_31(slint::wgpu_31::WGPUConfiguration::default()).select()?;
    let app = App::new()?;
    if let Ok(heading) = std::env::var("PANEL_HEADING") {
        app.set_heading(heading.into());
    }
    app.set_effect_on(std::env::var_os("PANEL_NO_EFFECT").is_none());
    app.set_walk_pad(std::env::var_os("PANEL_WALK_PAD").is_some());
    let page = std::env::var("PANEL_PAGE").ok();
    let web = match (&page, std::env::var_os("PANEL_WEB")) {
        (Some(_), _) => None,
        (None, Some(directory)) => Some(std::path::PathBuf::from(directory).canonicalize()?),
        (None, None) => Some(std::env::current_exe()?.parent().ok_or("the program has no directory")?.join("web").canonicalize()?),
    };
    let options = Options { base_url: web.as_ref().map(directory_url), ..Options::default() };
    let view = embedded_webgl::slint_view!(app, WebGL, options)?;
    // A frame goes to Slint in an image that Vulkan and OpenGL ES share
    // (share.rs).  Where the drivers cannot share, or with PANEL_COPY set,
    // its pixels are copied through memory (import()).
    let mut shared = if std::env::var_os("PANEL_COPY").is_some() { Some(Err("PANEL_COPY is set".to_string())) } else { None };
    let mut texture = None;
    let copy = Rc::new(RefCell::new(Duration::ZERO));
    view.set_gpu_frame_importer({
        let copy = copy.clone();
        move |frame, api| {
            let began = Instant::now();
            let slint::GraphicsAPI::WGPU31 { device, .. } = api else { return None };
            let state = shared.get_or_insert_with(|| share::Shared::new(frame));
            let image = match state.as_mut().map_err(|why| why.clone()).and_then(|shared| shared.import(frame, device)) {
                Ok(image) => image,
                Err(why) => {
                    if state.is_ok() || texture.is_none() {
                        eprintln!("the page's frames are copied through memory: {why}");
                    }
                    *state = Err(why);
                    import(&mut texture, frame.pixels()?, api)
                }
            };
            *copy.borrow_mut() += began.elapsed();
            image
        }
    });
    view.run_script(MEASURE, "measure.js");
    match (&page, &web) {
        // A page from its address, as a browser loads it.
        (Some(address), _) => view.load_page(address),
        // The scene of zephyr/three-gl.
        (None, Some(web)) => {
            view.import_module_as(&file_url(web.join("three.module.js")), "THREE");
            view.run_script(&std::fs::read_to_string(web.join("scene.js"))?, "scene.js");
        }
        (None, None) => {}
    }

    view.on_error(|(message, stack)| eprintln!("page error: {message}\n{stack}"));
    view.on_message({
        let weak = app.as_weak();
        move |json| {
            let Some(app) = weak.upgrade() else { return };
            if let (Some(fps), Some(ms)) = (number(&json, "fps"), number(&json, "ms")) {
                println!("page {fps:.1} frames per second, {ms:.2} ms in its frame; window {:.1} frames per second", app.get_frames_per_second());
            }
        }
    });

    // The window's rate, and per frame: the time from the notifier before
    // rendering to the one after it, and the importer's part.  The read of
    // the frame's pixels is before this notifier's BeforeRendering and is
    // in neither number.
    let drawn = Rc::new(RefCell::new((0u32, Duration::ZERO, Instant::now(), Instant::now())));
    view.set_rendering_notifier({
        let weak = app.as_weak();
        move |state, _| {
            let mut drawn = drawn.borrow_mut();
            match state {
                slint::RenderingState::BeforeRendering => drawn.3 = Instant::now(),
                slint::RenderingState::AfterRendering => {
                    drawn.0 += 1;
                    let took = drawn.3.elapsed();
                    drawn.1 += took;
                    let over = drawn.2.elapsed();
                    if over >= Duration::from_secs(1) {
                        let (frames, time) = (drawn.0, drawn.1);
                        let copied = std::mem::take(&mut *copy.borrow_mut());
                        *drawn = (0, Duration::ZERO, Instant::now(), Instant::now());
                        println!(
                            "window {:.1} frames per second, render {:.2} ms, import {:.2} ms a frame",
                            frames as f32 / over.as_secs_f32(),
                            time.as_secs_f32() * 1000.0 / frames as f32,
                            copied.as_secs_f32() * 1000.0 / frames as f32
                        );
                        let weak = weak.clone();
                        let _ = slint::invoke_from_event_loop(move || {
                            if let Some(app) = weak.upgrade() {
                                app.set_frames_per_second(frames as f32 / over.as_secs_f32());
                            }
                        });
                    }
                }
                _ => {}
            }
        }
    });

    if std::env::var_os("PANEL_WINDOWED").is_none() {
        app.window().set_fullscreen(true);
    }
    // For measurements: PANEL_SECONDS ends the program after that many
    // seconds, the way a closed window does (so that EWGL_PROFILE_DIR gets
    // its profile where there is no window to close).
    let _end = std::env::var("PANEL_SECONDS").ok().and_then(|seconds| seconds.parse().ok()).map(|seconds| {
        let timer = slint::Timer::default();
        let view = view.clone();
        timer.start(slint::TimerMode::SingleShot, Duration::from_secs(seconds), move || {
            // The KMS backend does not tear the renderer down: the page ends here.
            view.close();
            let _ = slint::quit_event_loop();
        });
        timer
    });
    app.run()?;
    Ok(())
}
