//! A thread of its own draws frames with OpenGL ES 3 into textures; the Slint
//! scene shows them as an `Image`, under and over other Slint items.
//!
//! The thread's context shares objects with the context of Slint's renderer
//! (EGL share group), so a finished texture is handed over by name: no copy,
//! and Slint's own GL state is never touched.
//!
//! Usage: slint-texture [OUTPUT.png]
//! After 60 frames the window's own pixels are read back and written to
//! OUTPUT.png, and the program ends.  Without an argument it keeps running.

use glow::HasContext;
use khronos_egl as egl;
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

slint::slint! {
    export component App inherits Window {
        in property <image> scene;
        in property <string> info;
        width: 640px;
        height: 480px;
        background: #203040;
        Image {
            x: 40px; y: 60px; width: 400px; height: 300px;
            source: scene;
        }
        // Over the scene, half transparent: the scene must show through.
        Rectangle {
            x: 300px; y: 240px; width: 240px; height: 160px;
            background: #ff000080;
            border-radius: 20px;
        }
        Text { x: 8px; y: 8px; text: info; color: white; }
    }
}

const WIDTH: i32 = 400;
const HEIGHT: i32 = 300;
const TEXTURES: usize = 3;

/// What the two threads agree on.  A texture is in one of three states:
/// free (the drawing thread may draw into it), published (finished, waiting
/// for the scene) or held (the scene shows it).
#[derive(Default)]
struct Frames {
    names: [u32; TEXTURES],
    published: Option<usize>,
    held: Option<usize>,
    drawn: u64,
    error: Option<String>,
}

/// EGL handles of Slint's context, read on Slint's thread.
struct Share {
    display: egl::Display,
    context: egl::Context,
    config_id: egl::Int,
    client_type: egl::Int,
}
// The handles are plain pointers owned by EGL, valid on any thread.
unsafe impl Send for Share {}

type Egl = egl::DynamicInstance<egl::EGL1_4>;

fn load_egl() -> Result<Egl, String> {
    unsafe { Egl::load_required() }.map_err(|e| format!("libEGL: {e}"))
}

fn draw_thread(share: Share, frames: Arc<Mutex<Frames>>, stop: Arc<AtomicBool>, window: slint::Weak<App>) -> Result<(), String> {
    let egl = load_egl()?;
    let mut configs = Vec::with_capacity(1);
    egl.choose_config(share.display, &[egl::CONFIG_ID, share.config_id, egl::NONE], &mut configs)
        .map_err(|e| format!("eglChooseConfig: {e}"))?;
    let config = *configs.first().ok_or("the config of Slint's context was not found")?;

    // The binding of the client API is per thread: this does not change Slint's.
    let api = if share.client_type == egl::OPENGL_API as egl::Int { egl::OPENGL_API } else { egl::OPENGL_ES_API };
    egl.bind_api(api).map_err(|e| format!("eglBindAPI: {e}"))?;
    let attributes: &[egl::Int] = if api == egl::OPENGL_ES_API {
        &[egl::CONTEXT_MAJOR_VERSION, 3, egl::CONTEXT_MINOR_VERSION, 0, egl::NONE]
    } else {
        &[egl::CONTEXT_MAJOR_VERSION, 3, egl::CONTEXT_MINOR_VERSION, 3, egl::NONE]
    };
    let context = egl
        .create_context(share.display, config, Some(share.context), attributes)
        .map_err(|e| format!("eglCreateContext (shared): {e}"))?;
    // No surface: the thread only draws into framebuffer objects.
    egl.make_current(share.display, None, None, Some(context))
        .map_err(|e| format!("eglMakeCurrent without a surface: {e}"))?;
    let gl = unsafe {
        glow::Context::from_loader_function(|name| egl.get_proc_address(name).map_or(std::ptr::null(), |f| f as *const _))
    };

    unsafe {
        eprintln!("drawing thread: {}", gl.get_parameter_string(glow::VERSION));
        let mut textures = [None; TEXTURES];
        for texture in &mut textures {
            let t = gl.create_texture()?;
            gl.bind_texture(glow::TEXTURE_2D, Some(t));
            gl.tex_storage_2d(glow::TEXTURE_2D, 1, glow::RGBA8, WIDTH, HEIGHT);
            gl.tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_MIN_FILTER, glow::LINEAR as i32);
            gl.tex_parameter_i32(glow::TEXTURE_2D, glow::TEXTURE_MAG_FILTER, glow::LINEAR as i32);
            *texture = Some(t);
        }
        frames.lock().unwrap().names = textures.map(|t| t.unwrap().0.get());
        let framebuffer = gl.create_framebuffer()?;
        gl.bind_framebuffer(glow::FRAMEBUFFER, Some(framebuffer));

        let version = if api == egl::OPENGL_ES_API { "#version 300 es" } else { "#version 330" };
        let program = gl.create_program()?;
        for (kind, source) in [
            (glow::VERTEX_SHADER, "in vec2 p; in vec3 c; out vec3 v; uniform float a;
              void main() { v = c; float s = sin(a), k = cos(a);
                gl_Position = vec4(p.x * k - p.y * s, p.x * s + p.y * k, 0.0, 1.0); }"),
            (glow::FRAGMENT_SHADER, "precision mediump float; in vec3 v; out vec4 o; void main() { o = vec4(v, 1.0); }"),
        ] {
            let shader = gl.create_shader(kind)?;
            gl.shader_source(shader, &format!("{version}\n{source}"));
            gl.compile_shader(shader);
            if !gl.get_shader_compile_status(shader) {
                return Err(gl.get_shader_info_log(shader));
            }
            gl.attach_shader(program, shader);
        }
        gl.bind_attrib_location(program, 0, "p");
        gl.bind_attrib_location(program, 1, "c");
        gl.link_program(program);
        if !gl.get_program_link_status(program) {
            return Err(gl.get_program_info_log(program));
        }
        gl.use_program(Some(program));
        let angle = gl.get_uniform_location(program, "a");
        let vertices: [f32; 15] = [0.0, 0.8, 1.0, 0.0, 0.0, -0.7, -0.4, 0.0, 1.0, 0.0, 0.7, -0.4, 0.0, 0.0, 1.0];
        let bytes = std::slice::from_raw_parts(vertices.as_ptr().cast::<u8>(), std::mem::size_of_val(&vertices));
        let array = gl.create_vertex_array()?;
        gl.bind_vertex_array(Some(array));
        let buffer = gl.create_buffer()?;
        gl.bind_buffer(glow::ARRAY_BUFFER, Some(buffer));
        gl.buffer_data_u8_slice(glow::ARRAY_BUFFER, bytes, glow::STATIC_DRAW);
        gl.enable_vertex_attrib_array(0);
        gl.vertex_attrib_pointer_f32(0, 2, glow::FLOAT, false, 20, 0);
        gl.enable_vertex_attrib_array(1);
        gl.vertex_attrib_pointer_f32(1, 3, glow::FLOAT, false, 20, 8);
        gl.viewport(0, 0, WIDTH, HEIGHT);

        let mut frame = 0u64;
        while !stop.load(Ordering::Relaxed) {
            let target = {
                let f = frames.lock().unwrap();
                (0..TEXTURES).find(|i| Some(*i) != f.published && Some(*i) != f.held).unwrap()
            };
            gl.framebuffer_texture_2d(glow::FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, textures[target], 0);
            // A transparent background, so that the window shows through the scene's corners.
            gl.clear_color(0.0, 0.0, 0.0, 0.0);
            gl.clear(glow::COLOR_BUFFER_BIT);
            gl.uniform_1_f32(angle.as_ref(), frame as f32 * 0.02);
            gl.draw_arrays(glow::TRIANGLES, 0, 3);
            // The scene must only sample a finished frame.  A fence would do
            // without stopping this thread; the experiment keeps it simple.
            gl.finish();
            {
                let mut f = frames.lock().unwrap();
                f.published = Some(target);
                f.drawn += 1;
            }
            frame += 1;
            let _ = window.upgrade_in_event_loop(|app| app.window().request_redraw());
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
    }
    egl.make_current(share.display, None, None, None).ok();
    egl.destroy_context(share.display, context).ok();
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let output = std::env::args().nth(1);
    let app = App::new()?;
    let frames = Arc::new(Mutex::new(Frames::default()));
    let stop = Arc::new(AtomicBool::new(false));
    let mut thread = None;
    let mut shown = 0u32;
    let weak = app.as_weak();

    app.window().set_rendering_notifier({
        let (frames, stop) = (frames.clone(), stop.clone());
        move |state, api| {
            let slint::GraphicsAPI::NativeOpenGL { get_proc_address } = api else {
                eprintln!("the renderer is not OpenGL");
                return;
            };
            let Some(app) = weak.upgrade() else { return };
            match state {
                slint::RenderingState::RenderingSetup => {
                    let gl = unsafe { glow::Context::from_loader_function_cstr(|name| get_proc_address(name)) };
                    let version = unsafe { gl.get_parameter_string(glow::VERSION) };
                    eprintln!("slint: {version}");
                    let share = load_egl().and_then(|egl| {
                        let display = egl.get_current_display().ok_or("Slint's context is not an EGL context")?;
                        let context = egl.get_current_context().ok_or("no current EGL context")?;
                        let query = |attribute| egl.query_context(display, context, attribute).map_err(|e| format!("eglQueryContext: {e}"));
                        Ok(Share { display, context, config_id: query(egl::CONFIG_ID)?, client_type: query(egl::CONTEXT_CLIENT_TYPE)? })
                    });
                    match share {
                        Ok(share) => {
                            let (frames, stop, weak) = (frames.clone(), stop.clone(), weak.clone());
                            thread = Some(std::thread::spawn(move || {
                                if let Err(error) = draw_thread(share, frames.clone(), stop, weak) {
                                    eprintln!("drawing thread failed: {error}");
                                    frames.lock().unwrap().error = Some(error);
                                }
                            }));
                        }
                        Err(error) => eprintln!("cannot share: {error}"),
                    }
                }
                slint::RenderingState::BeforeRendering => {
                    let mut f = frames.lock().unwrap();
                    if let Some(index) = f.published.take() {
                        f.held = Some(index);
                        let image = unsafe {
                            slint::BorrowedOpenGLTextureBuilder::new_gl_2d_rgba_texture(
                                NonZeroU32::new(f.names[index]).unwrap(),
                                (WIDTH as u32, HEIGHT as u32).into(),
                            )
                            .origin(slint::BorrowedOpenGLTextureOrigin::BottomLeft)
                            .build()
                        };
                        app.set_scene(image);
                        app.set_info(format!("frames drawn: {}", f.drawn).into());
                        shown += 1;
                    }
                }
                slint::RenderingState::AfterRendering => {
                    let failed = frames.lock().unwrap().error.is_some();
                    if let Some(path) = output.as_deref().filter(|_| shown == 60 || failed) {
                        let gl = unsafe { glow::Context::from_loader_function_cstr(|name| get_proc_address(name)) };
                        let size = app.window().size();
                        let (w, h) = (size.width as i32, size.height as i32);
                        let mut pixels = vec![0u8; (w * h * 4) as usize];
                        unsafe {
                            gl.read_pixels(0, 0, w, h, glow::RGBA, glow::UNSIGNED_BYTE, glow::PixelPackData::Slice(Some(&mut pixels)));
                        }
                        // OpenGL's first row is the bottom one.
                        let rows: Vec<u8> = pixels.chunks((w * 4) as usize).rev().flatten().copied().collect();
                        let mut encoder = png::Encoder::new(std::fs::File::create(path).unwrap(), w as u32, h as u32);
                        encoder.set_color(png::ColorType::Rgba);
                        encoder.write_header().unwrap().write_image_data(&rows).unwrap();
                        eprintln!("wrote {path} ({w}x{h}) after {shown} frames shown");
                        shown += 1;
                        slint::quit_event_loop().ok();
                    }
                }
                slint::RenderingState::RenderingTeardown => {
                    stop.store(true, Ordering::Relaxed);
                    if let Some(thread) = thread.take() {
                        thread.join().ok();
                    }
                }
                _ => {}
            }
        }
    })?;

    app.run()?;
    stop.store(true, Ordering::Relaxed);
    Ok(())
}
