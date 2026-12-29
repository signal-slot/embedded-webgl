//! A three.js scene in a Slint window, between Slint's own items.
//!
//! Run it from bindings/rust:
//!
//!     cargo run --example three
//!
//! It needs three.js in third_party/three/npm of the repository
//! (tools/fetch-three.sh), or in the directory EWGL_THREE_DIR names.
//!
//! `--self-test OUTPUT.png` is for the repository's tests: it sends input as
//! a user would, checks what the page answers, writes the pixels of the
//! window's framebuffer to OUTPUT.png and ends, with 0 when all was as expected.

use embedded_webgl::{Options, directory_url, file_url};
use slint::ComponentHandle;
use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI32, Ordering};

slint::slint! {
    #[edition = "1.19"]
    import { WebGLView, WebGL } from "../../slint/webgl.slint";
    import { Button, Switch } from "std-widgets.slint";
    export { WebGL }

    export component App inherits Window {
        in property <string> status: "starting";
        callback knot-color(string);
        callback spinning(bool);
        title: "embedded-webgl: three.js in Slint";
        preferred-width: 800px;
        preferred-height: 600px;
        background: @linear-gradient(180deg, #1b2838 0%, #101820 100%);

        // Under the page: it shows through where the page draws nothing.
        Text {
            x: 16px; y: 12px;
            text: "Slint text under the page";
            color: #ffffff40;
            font-size: 28px;
        }

        view := WebGLView { }

        // Over the page.
        Rectangle {
            x: 12px;
            y: parent.height - self.height - 12px;
            width: bar.preferred-width + 24px;
            height: bar.preferred-height + 16px;
            background: #000000a0;
            border-radius: 8px;
            bar := HorizontalLayout {
                padding: 8px;
                spacing: 8px;
                Button { text: "Orange"; clicked => { root.knot-color("#ff7733"); } }
                Button { text: "Blue"; clicked => { root.knot-color("#3388ff"); } }
                Switch { checked: true; toggled => { root.spinning(self.checked); } }
                Text { text: "Spin"; color: white; vertical-alignment: center; }
                Text { text: root.status; color: white; vertical-alignment: center; }
            }
        }
    }
}

/// `"camera":[x,y,z]` of the page's message.
fn camera(json: &str) -> Option<[f64; 3]> {
    let list = json.split("\"camera\":[").nth(1)?.split(']').next()?;
    let mut values = list.split(',').filter_map(|value| value.trim().parse().ok());
    Some([values.next()?, values.next()?, values.next()?])
}

fn number(json: &str, name: &str) -> Option<f64> {
    let rest = json.split(&format!("\"{name}\":")).nth(1)?;
    rest.split([',', '}']).next()?.trim().parse().ok()
}

// The handler of the page's messages must be Send, which the view is not; it
// runs on the UI thread, where the view lives.
thread_local!(static PAGE: RefCell<Option<embedded_webgl::slint::WebGlView>> = const { RefCell::new(None) });

/// What the self test ends the process with; the first result counts.
static SELF_TEST_EXIT: AtomicI32 = AtomicI32::new(-1);

/// Ends the self test.  It does not call `std::process::exit` here: the page
/// still draws on its own threads, and exiting under them crashes in the
/// OpenGL driver.  The event loop ends instead, and `main` destroys the view.
fn end_self_test(code: i32) {
    let _ = SELF_TEST_EXIT.compare_exchange(-1, code, Ordering::SeqCst, Ordering::SeqCst);
    let _ = slint::quit_event_loop();
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let arguments: Vec<String> = std::env::args().collect();
    let self_test = arguments.iter().position(|a| a == "--self-test").map(|i| arguments.get(i + 1).cloned().ok_or("--self-test needs a file name")).transpose()?;

    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let three = std::env::var_os("EWGL_THREE_DIR").map(PathBuf::from).unwrap_or_else(|| here.join("../../third_party/three/npm"));
    let three = three.canonicalize().map_err(|_| format!("three.js is not in {}: run tools/fetch-three.sh, or set EWGL_THREE_DIR", three.display()))?;
    let options = Options {
        base_url: Some(directory_url(here.join("../../examples/three"))),
        import_map: Some(format!(
            r#"{{"imports": {{"three": "{}", "three/addons/": "{}"}}}}"#,
            file_url(three.join("build/three.module.js")),
            directory_url(three.join("examples/jsm"))
        )),
        ..Options::default()
    };

    let app = App::new()?;
    let view = embedded_webgl::slint_view!(app, WebGL, options)?;
    view.import_module("./scene.mjs");

    app.on_knot_color({
        let view = view.clone();
        move |color| view.post_message(&format!(r#"{{"color": "{color}"}}"#))
    });
    app.on_spinning({
        let view = view.clone();
        move |spinning| view.post_message(&format!(r#"{{"spinning": {spinning}}}"#))
    });

    view.on_error({
        let (weak, self_test) = (app.as_weak(), self_test.is_some());
        move |(message, stack)| {
            eprintln!("page error: {message}\n{stack}");
            if let Some(app) = weak.upgrade() {
                app.set_status(message.into());
            }
            if self_test {
                end_self_test(1);
            }
        }
    });
    view.on_message({
        let weak = app.as_weak();
        let self_test = self_test.clone();
        PAGE.set(Some(view.clone()));
        move |json| {
            let Some(app) = weak.upgrade() else { return };
            let position = camera(&json).unwrap_or_default();
            app.set_status(format!("{} frames, camera {:.1} {:.1} {:.1}", number(&json, "frames").unwrap_or(0.0), position[0], position[1], position[2]).into());
            if self_test.is_none() {
                return;
            }
            // The handler runs on the UI thread; the test's state lives there:
            // the step it is at, and the camera before the drag.
            thread_local!(static STEP: RefCell<(u32, [f64; 3])> = const { RefCell::new((0, [0.0; 3])) });
            let finish = |result: Result<(), String>| {
                if let Err(reason) = &result {
                    eprintln!("self test FAILED: {reason}");
                }
                end_self_test(if result.is_ok() { 0 } else { 1 });
            };
            STEP.with_borrow_mut(|(step, before)| {
                use slint::platform::{PointerEventButton, WindowEvent};
                let window = app.window();
                let at = |x: f32, y: f32| slint::LogicalPosition::new(x, y);
                match *step {
                    0 => {
                        // The canvas has the size of the item, in device pixels.
                        let size = window.size();
                        let (width, height) = (number(&json, "width").unwrap_or(0.0), number(&json, "height").unwrap_or(0.0));
                        if (width, height) != (size.width as f64, size.height as f64) {
                            finish(Err(format!("the canvas is {width}x{height}, the window {}x{}", size.width, size.height)));
                        }
                        *before = position;
                        // A drag with the left button turns the camera (OrbitControls); a key is counted.
                        window.dispatch_event(WindowEvent::PointerMoved { position: at(400.0, 300.0) });
                        window.dispatch_event(WindowEvent::PointerPressed { position: at(400.0, 300.0), button: PointerEventButton::Left });
                        window.dispatch_event(WindowEvent::PointerMoved { position: at(520.0, 340.0) });
                        window.dispatch_event(WindowEvent::PointerReleased { position: at(520.0, 340.0), button: PointerEventButton::Left });
                        window.dispatch_event(WindowEvent::KeyPressed { text: "a".into() });
                        window.dispatch_event(WindowEvent::KeyReleased { text: "a".into() });
                        app.invoke_knot_color("#3388ff".into());
                        *step = 1;
                    }
                    1..=30 => {
                        let moved = (0..3).map(|i| (position[i] - before[i]).abs()).sum::<f64>();
                        let keys = number(&json, "keys").unwrap_or(0.0);
                        let blue = json.contains("\"color\":\"#3388ff\"");
                        if moved > 0.5 && keys >= 1.0 && blue {
                            eprintln!("self test: the drag moved the camera by {moved:.2}, {keys} key, the colour is blue");
                            // Next, pointer lock: the page asks for it when it is pressed, and tells what it gets.
                            let page = PAGE.with_borrow(|page| page.clone()).expect("the handler runs on the thread of the view");
                            page.run_script(
                                "document.addEventListener('pointerlockchange', () => embedder.postMessage({lockTest: document.pointerLockElement ? 'locked' : 'unlocked'}));
                                 addEventListener('pointerdown', (event) => event.target.requestPointerLock(), {once: true});
                                 addEventListener('mousemove', (event) => {
                                     if (document.pointerLockElement) embedder.postMessage({lockTest: 'moved', by: [event.movementX, event.movementY], at: [event.clientX, event.clientY]});
                                 });",
                                "lock-test.js",
                            );
                            window.dispatch_event(WindowEvent::PointerMoved { position: at(400.0, 300.0) });
                            window.dispatch_event(WindowEvent::PointerPressed { position: at(400.0, 300.0), button: PointerEventButton::Left });
                            window.dispatch_event(WindowEvent::PointerReleased { position: at(400.0, 300.0), button: PointerEventButton::Left });
                            *step = 40;
                        } else if *step == 30 {
                            finish(Err(format!("after the input: camera moved {moved:.2}, keys {keys}, blue {blue}: {json}")));
                        } else {
                            *step += 1;
                        }
                    }
                    40..=99 => {
                        // The frames of the scene go on; the answers of the lock test are among them.
                        let hidden = app.global::<WebGL>().get_pointer_locked();
                        if json.contains(r#""lockTest":"locked""#) {
                            if !hidden {
                                finish(Err("the page has the pointer, but the view still shows the cursor".into()));
                            }
                            // Slint reports positions; the page gets the way between them, where the lock began.
                            window.dispatch_event(WindowEvent::PointerMoved { position: at(430.0, 290.0) });
                        } else if json.contains(r#""lockTest":"moved""#) {
                            if !json.contains(r#""by":[30,-10],"at":[400,300]"#) {
                                finish(Err(format!("a move by (30, -10) with the pointer locked at (400, 300) arrived as {json}")));
                            }
                            // Escape gives the pointer back.
                            let escape: slint::SharedString = slint::platform::Key::Escape.into();
                            window.dispatch_event(WindowEvent::KeyPressed { text: escape.clone() });
                            window.dispatch_event(WindowEvent::KeyReleased { text: escape });
                        } else if json.contains(r#""lockTest":"unlocked""#) {
                            if hidden {
                                finish(Err("the lock ended, but the view still hides the cursor".into()));
                            }
                            eprintln!("self test: the page locked the pointer, got the motion, and Escape ended the lock");
                            *step = 100;
                        } else if *step == 99 {
                            finish(Err("the pointer lock test got no answer from the page".into()));
                        } else {
                            *step += 1;
                        }
                    }
                    100 => {
                        // Next, a finger: down, a move and up, as the WebGLView tells them of a touch screen.
                        // Slint's public events have no finger, so the test begins at the view's callback.
                        let page = PAGE.with_borrow(|page| page.clone()).expect("the handler runs on the thread of the view");
                        page.run_script(
                            "(() => {
                                 const seen = [];
                                 for (const type of ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove', 'touchend']) {
                                     addEventListener(type, (event) => {
                                         seen.push(type.startsWith('touch') ? `${type}:${event.touches.length}` : `${type}:${event.pointerType}:${event.clientX},${event.clientY}`);
                                         if (type === 'touchend') embedder.postMessage({touchTest: seen.join(' ')});
                                     });
                                 }
                             })();",
                            "touch-test.js",
                        );
                        let view = app.global::<WebGL>();
                        view.invoke_touch(1, 7, 300.0, 200.0, 0);
                        view.invoke_touch(0, 7, 340.0, 220.0, 0);
                        view.invoke_touch(2, 7, 340.0, 220.0, 0);
                        *step = 110;
                    }
                    110..=169 => {
                        if json.contains(r#""touchTest":"#) {
                            let expected = "pointerdown:touch:300,200 touchstart:1 pointermove:touch:340,220 touchmove:1 pointerup:touch:340,220 touchend:0";
                            if !json.contains(expected) {
                                finish(Err(format!("a finger down at (300, 200), moved to (340, 220) and up arrived as {json}")));
                            }
                            eprintln!("self test: the page got the finger as a pointer of the type touch, with touch events");
                            *step = 170;
                        } else if *step == 169 {
                            finish(Err("the touch test got no answer from the page".into()));
                        } else {
                            *step += 1;
                        }
                    }
                    170 => {
                        // The window's own pixels are read after its next frame (below).
                        SNAPSHOT.set(true);
                        window.request_redraw();
                        *step = 200;
                        return;
                    }
                    _ => {}
                }
            });
        }
    });

    // The self test's last step: what the window shows, with Slint's items
    // under and over the page, read from the window's framebuffer.
    thread_local!(static SNAPSHOT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });
    if let Some(output) = self_test.clone() {
        let weak = app.as_weak();
        view.set_rendering_notifier(move |state, api| {
            let (slint::RenderingState::AfterRendering, slint::GraphicsAPI::NativeOpenGL { get_proc_address }, Some(app)) = (state, api, weak.upgrade()) else { return };
            if !SNAPSHOT.get() {
                return;
            }
            type ReadPixels = unsafe extern "C" fn(i32, i32, i32, i32, u32, u32, *mut std::ffi::c_void);
            let read_pixels: ReadPixels = unsafe { std::mem::transmute(get_proc_address(c"glReadPixels")) };
            let size = app.window().size();
            let (width, height) = (size.width as usize, size.height as usize);
            let mut pixels = vec![0u8; width * height * 4];
            const RGBA: u32 = 0x1908;
            const UNSIGNED_BYTE: u32 = 0x1401;
            unsafe { read_pixels(0, 0, width as i32, height as i32, RGBA, UNSIGNED_BYTE, pixels.as_mut_ptr().cast()) };
            // OpenGL's first row is the bottom one.
            let rows: Vec<u8> = pixels.chunks(width * 4).rev().flatten().copied().collect();
            let result = std::fs::File::create(&output).map_err(|e| e.to_string()).and_then(|file| {
                let mut encoder = png::Encoder::new(file, width as u32, height as u32);
                encoder.set_color(png::ColorType::Rgba);
                encoder.write_header().and_then(|mut writer| writer.write_image_data(&rows)).map_err(|e| e.to_string())
            });
            match result {
                Ok(()) => {
                    eprintln!("self test: wrote {output} ({width}x{height})");
                    end_self_test(0);
                }
                Err(reason) => {
                    eprintln!("self test FAILED: {output}: {reason}");
                    end_self_test(1);
                }
            }
        });
    }

    app.run()?;
    // The page has threads of its own that draw.  They must be gone before
    // the process exits: destroy every view first.
    PAGE.set(None);
    drop(view);
    drop(app);
    match SELF_TEST_EXIT.load(Ordering::SeqCst) {
        -1 | 0 => Ok(()),
        code => std::process::exit(code),
    }
}
