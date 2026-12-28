//! The instrument panel of zephyr/slint-three on Linux: the same Slint
//! screen (zephyr/slint-three/ui/app.slint) and the same three.js scene
//! (zephyr/three-gl/src/scene.js), with the embedded-webgl crate.
//!
//! The page's files are in the directory `web` beside the program, or in the
//! directory PANEL_WEB names: three.module.js and three.core.js of three.js,
//! and scene.js.  README.md says how to fill it.
//!
//! With PANEL_PAGE set to an address, the page of that address is loaded
//! in place of the scene, as a browser loads it.
//!
//! PANEL_HEADING is the text in the bar.  With PANEL_WINDOWED set the window
//! is not made full screen.

use embedded_webgl::{Options, directory_url, file_url};
use slint::ComponentHandle;
use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

slint::include_modules!();

// Before the scene: counts the page's frames and the time inside its frame
// callbacks, and tells the application once a second.
const MEASURE: &str = r#"
(() => {
    const request = globalThis.requestAnimationFrame;
    let frames = 0, inside = 0, since = performance.now();
    globalThis.requestAnimationFrame = (callback) => request((time) => {
        const began = performance.now();
        callback(time);
        const now = performance.now();
        inside += now - began;
        if (++frames, now - since >= 1000) {
            embedder.postMessage({fps: frames * 1000 / (now - since), ms: inside / frames});
            frames = 0; inside = 0; since = now;
        }
    });
})();
"#;

fn number(json: &str, name: &str) -> Option<f32> {
    json.split(&format!("\"{name}\":")).nth(1)?.split([',', '}']).next()?.trim().parse().ok()
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let app = App::new()?;
    app.set_heading(std::env::var("PANEL_HEADING").unwrap_or_else(|_| "Slint on Linux".into()).into());
    let view = match std::env::var("PANEL_PAGE") {
        // A page from its address, as a browser loads it.
        Ok(address) => {
            app.set_page_name(address.as_str().into());
            // The page chooses WebGL or WebGPU itself.
            app.set_page_api("".into());
            let view = embedded_webgl::slint_view!(app, WebGL, Options::default())?;
            view.run_script(MEASURE, "measure.js");
            view.load_page(&address);
            view
        }
        // The scene of zephyr/three-gl.
        Err(_) => {
            let web = match std::env::var_os("PANEL_WEB") {
                Some(directory) => std::path::PathBuf::from(directory),
                None => std::env::current_exe()?.parent().ok_or("the program has no directory")?.join("web"),
            };
            let web = web.canonicalize().map_err(|_| format!("the page's files are not in {}: see README.md", web.display()))?;
            let scene = std::fs::read_to_string(web.join("scene.js"))?;
            let options = Options { base_url: Some(directory_url(&web)), ..Options::default() };
            app.set_page_name("three.js".into());
            let view = embedded_webgl::slint_view!(app, WebGL, options)?;
            view.import_module_as(&file_url(web.join("three.module.js")), "THREE");
            view.run_script(MEASURE, "measure.js");
            view.run_script(&scene, "scene.js");
            view
        }
    };

    view.on_error(|(message, stack)| eprintln!("page error: {message}\n{stack}"));
    view.on_message({
        let weak = app.as_weak();
        move |json| {
            let Some(app) = weak.upgrade() else { return };
            if let (Some(fps), Some(ms)) = (number(&json, "fps"), number(&json, "ms")) {
                app.set_page_ms(ms);
                println!("page {fps:.1} frames per second, {ms:.2} ms in its frame; window {:.1} frames per second", app.get_frames_per_second());
            }
        }
    });

    // Slint's own part: the time between BeforeRendering and AfterRendering,
    // and the number of windows drawn, over a second.
    let drawn = Rc::new(RefCell::new((0u32, Duration::ZERO, Instant::now(), Instant::now())));
    view.set_rendering_notifier({
        let (weak, drawn) = (app.as_weak(), drawn.clone());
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
                        *drawn = (0, Duration::ZERO, Instant::now(), Instant::now());
                        let weak = weak.clone();
                        let _ = slint::invoke_from_event_loop(move || {
                            if let Some(app) = weak.upgrade() {
                                app.set_frames_per_second(frames as f32 / over.as_secs_f32());
                                app.set_ui_ms(time.as_secs_f32() * 1000.0 / frames as f32);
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
    app.run()?;
    Ok(())
}
