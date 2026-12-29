//! A [`View`] in a Slint window.
//!
//! The window's scene has a `WebGLView` (slint/webgl.slint of this crate),
//! and [`slint_view!`](crate::slint_view) connects it:
//!
//! ```ignore
//! let app = App::new()?;
//! let view = embedded_webgl::slint_view!(app, WebGL, embedded_webgl::Options::default())?;
//! view.import_module("./main.mjs");
//! app.run()?;
//! ```
//!
//! The page's frames are textures that Slint's renderer shows as an image:
//! they are not copied.  This needs a Slint renderer that draws with OpenGL
//! ES on EGL (FemtoVG or Skia's OpenGL renderer, on Wayland, on X11 with EGL,
//! or with the linuxkms backend).
//!
//! In a window that Slint renders in another way (wgpu on Vulkan, which
//! Slint's `ShaderEffect` needs), the view works when the application gives
//! it a frame importer ([`WebGlView::set_frame_importer`]).  The view then
//! makes an OpenGL ES context that stands in for the scene's, and each frame
//! of the page is copied: from the GPU to memory, and by the importer into
//! an image of Slint's renderer.
//!
//! Pointer lock: while the page has the pointer (`requestPointerLock()`), the
//! `WebGLView` hides the mouse cursor.  Slint has no way to keep the pointer
//! inside the window or to get motion without a position, so the page gets
//! the motion between the positions Slint reports: it stops when the hidden
//! pointer reaches an edge of the view.
//!
//! The view uses the window's rendering notifier
//! (`slint::Window::set_rendering_notifier`); a window has one.
//!
//! To find `@embedded-webgl/webgl.slint`, the application's build script gives
//! slint-build this crate's directory of .slint files, which cargo passes as
//! `DEP_EMBEDDED_WEBGL_SLINT_DIR`:
//!
//! ```ignore
//! let library = std::path::PathBuf::from(std::env::var("DEP_EMBEDDED_WEBGL_SLINT_DIR").unwrap());
//! let config = slint_build::CompilerConfiguration::new()
//!     .with_library_paths([("embedded-webgl".to_string(), library)].into());
//! slint_build::compile_with_config("ui/app.slint", config).unwrap();
//! ```

use crate::{Callbacks, Error, Frame, MouseEvent, Options, Pixels, Scene, TouchEvent, TouchPoint, View};
use slint::ComponentHandle;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Handler<A> = Arc<Mutex<Option<Arc<dyn Fn(A) + Send + Sync>>>>;
type Notifier = Box<dyn FnMut(slint::RenderingState, &slint::GraphicsAPI)>;
type Importer = Box<dyn FnMut(&mut GpuFrame, &slint::GraphicsAPI) -> Option<slint::Image>>;

/// A frame of the page, for a frame importer that works on the GPU
/// ([`WebGlView::set_gpu_frame_importer`]).  While the importer runs, the
/// view's own OpenGL ES 3 context is current on the thread; the frame's
/// texture is one of that context.  The context is the importer's to use:
/// it may keep objects in it and need not restore its state.
pub struct GpuFrame<'a> {
    frame: Frame,
    /// The importer has not seen this frame before.
    new: bool,
    /// The importer asked to be called again: see `again()`.
    again: &'a mut bool,
    readback: &'a mut crate::readback::Readback,
}

impl GpuFrame<'_> {
    /// The frame: an OpenGL ES texture (`GL_TEXTURE_2D`, RGBA, premultiplied
    /// alpha, first row at the bottom).  It stays as it is until the next
    /// frame is imported.
    pub fn frame(&self) -> Frame {
        self.frame
    }

    /// The importer has not seen this frame before.  It sees a frame a
    /// second time only after it called [`again`](Self::again).
    pub fn is_new(&self) -> bool {
        self.new
    }

    /// Asks for the importer to be called again when the window is rendered
    /// next, also when the page has no newer frame by then; the window is
    /// rendered again for it.  For an importer that does not wait for the
    /// GPU: it starts the work for a frame, gives the scene the image of an
    /// earlier frame (or none: the scene keeps what it has), and gives the
    /// image of this frame in a later call, when the GPU has finished it.
    pub fn again(&mut self) {
        *self.again = true;
    }

    /// The `EGLDisplay` of the context.
    pub fn egl_display(&self) -> *mut std::ffi::c_void {
        self.readback.display()
    }

    /// The address of a function of EGL or OpenGL ES, or null
    /// (`eglGetProcAddress`): what an OpenGL binding loads its functions with.
    pub fn function(&self, name: &std::ffi::CStr) -> *const std::ffi::c_void {
        self.readback.function(name)
    }

    /// The frame as pixels, first row at the top: read from the GPU now.
    pub fn pixels(&mut self) -> Option<&Pixels> {
        self.readback.read(self.frame)
    }
}

struct State {
    options: Options,
    view: Option<View>,
    /// What was asked for before the view existed.
    queued: Vec<Box<dyn FnOnce(&View)>>,
    /// Why there is no view and will be none.
    failed: Option<String>,
    size: Option<(f64, f64)>,
    scale: f64,
    shown: Option<Frame>,
    /// The importer asked to be called again (GpuFrame::again).
    again: bool,
    /// Asks the window to render again.
    redraw: Option<Box<dyn Fn()>>,
    buttons: u32,
    last_press: Option<(Instant, f64, f64, i32, i32)>, // when, where, button, click count
    /// The fingers on the view.
    touches: Vec<TouchPoint>,
    /// The application's own rendering notifier.
    notifier: Option<Notifier>,
    /// Makes an image of a frame's pixels, for a renderer without OpenGL.
    importer: Option<Importer>,
    /// The context that stands in for the scene's when Slint does not render
    /// with OpenGL: the page's frames are read from it for the importer.
    readback: Option<crate::readback::Readback>,
}

/// The page of a Slint window.  Clones are the same page.  For the thread of
/// the Slint event loop.
#[derive(Clone)]
pub struct WebGlView {
    state: Arc<Mutex<State>>,
    message: Handler<String>,
    error: Handler<(String, String)>,
    pointer_lock: Handler<bool>,
    /// Hides and shows the cursor of the WebGLView (slint_view! sets it).
    cursor: Handler<bool>,
}

impl WebGlView {
    /// Connects a page to the window of `app`.  `set_frame` gives the scene
    /// the image to show, each time the page has drawn a new frame.
    ///
    /// The page begins when the window is first rendered, since it shares the
    /// renderer's OpenGL context; what is asked of it before waits until then.
    /// [`Options::scene`] is not used.
    ///
    /// Most applications use [`slint_view!`](crate::slint_view), which also
    /// connects the input.
    pub fn new<T: ComponentHandle + 'static>(app: &T, options: Options, set_frame: impl Fn(&T, slint::Image) + 'static) -> Result<WebGlView, Error> {
        let this = WebGlView {
            state: Arc::new(Mutex::new(State {
                options,
                view: None,
                queued: Vec::new(),
                failed: None,
                size: None,
                scale: 1.0,
                shown: None,
                again: false,
                redraw: None,
                buttons: 0,
                last_press: None,
                touches: Vec::new(),
                notifier: None,
                importer: None,
                readback: None,
            })),
            message: Arc::default(),
            error: Arc::default(),
            pointer_lock: Arc::default(),
            cursor: Arc::default(),
        };
        let weak = app.as_weak();
        let view = this.clone();
        app.window()
            .set_rendering_notifier(move |state, api| {
                let Some(app) = weak.upgrade() else { return };
                match state {
                    slint::RenderingState::RenderingSetup => view.begin(&app, api),
                    slint::RenderingState::BeforeRendering => {
                        if let Some(image) = view.next_image(app.window().scale_factor() as f64, api) {
                            set_frame(&app, image);
                        }
                    }
                    slint::RenderingState::AfterRendering => {
                        if let Some(page) = &view.state.lock().unwrap().view {
                            page.scene_rendered();
                        }
                    }
                    slint::RenderingState::RenderingTeardown => {
                        // The textures belong to the renderer's share group: the page ends before it.
                        let page = {
                            let mut state = view.state.lock().unwrap();
                            state.shown = None;
                            state.failed.get_or_insert_with(|| "the window's renderer is gone".into());
                            state.view.take()
                        };
                        set_frame(&app, slint::Image::default());
                        drop(page);
                        // The context that had the page's frames, after the page.
                        view.state.lock().unwrap().readback = None;
                    }
                    _ => {}
                }
                // The application's notifier, after the view's own work and
                // not while the state is locked: it may call the view.
                let notifier = view.state.lock().unwrap().notifier.take();
                if let Some(mut notifier) = notifier {
                    notifier(state, api);
                    view.state.lock().unwrap().notifier.get_or_insert(notifier);
                }
            })
            .map_err(|error| Error(format!("the window's rendering notifier cannot be set: {error}")))?;
        Ok(this)
    }

    /// On the render thread, with the renderer's context current: makes the page.
    fn begin<T: ComponentHandle + 'static>(&self, app: &T, api: &slint::GraphicsAPI) {
        let mut state = self.state.lock().unwrap();
        let mut options = state.options.clone();
        if matches!(api, slint::GraphicsAPI::NativeOpenGL { .. }) {
            // The page's frames are textures of the renderer's context.
            options.scene = Scene::Current;
        } else if state.importer.is_some() {
            // A context of the view's own takes the frames, and they are copied.
            match crate::readback::Readback::new() {
                Ok(readback) => {
                    options.scene = readback.scene();
                    state.readback = Some(readback);
                }
                Err(error) => {
                    drop(state);
                    self.fail(format!("no OpenGL ES context for the page's frames: {error}"));
                    return;
                }
            }
        } else {
            drop(state);
            self.fail(
                "the Slint renderer does not draw with OpenGL: use renderer-femtovg or renderer-skia-opengl, \
                 or give the view a frame importer (WebGlView::set_frame_importer)"
                    .into(),
            );
            return;
        }
        state.scale = app.window().scale_factor() as f64;
        options.device_pixel_ratio = state.scale;
        if let Some((width, height)) = state.size {
            (options.width, options.height) = (width, height);
        }
        let weak = app.as_weak();
        state.redraw = Some(Box::new({
            let weak = weak.clone();
            move || {
                let _ = weak.upgrade_in_event_loop(|app| app.window().request_redraw());
            }
        }));
        let (message, error) = (self.message.clone(), self.error.clone());
        let (pointer_lock, cursor) = (self.pointer_lock.clone(), self.cursor.clone());
        let callbacks = Callbacks {
            on_update: Some(Box::new(move || {
                let _ = weak.upgrade_in_event_loop(|app| app.window().request_redraw());
            })),
            on_message: Some(Box::new(move |json| {
                if let Some(handler) = message.lock().unwrap().clone() {
                    let json = json.to_string();
                    let _ = slint::invoke_from_event_loop(move || handler(json));
                }
            })),
            on_console: None,
            on_error: Some(Box::new(move |text, stack| match error.lock().unwrap().clone() {
                Some(handler) => {
                    let report = (text.to_string(), stack.to_string());
                    let _ = slint::invoke_from_event_loop(move || handler(report));
                }
                None => eprintln!("embedded-webgl: {text}\n{stack}"),
            })),
            on_pointer_lock: Some(Box::new(move |locked| {
                let handlers = [cursor.lock().unwrap().clone(), pointer_lock.lock().unwrap().clone()];
                let _ = slint::invoke_from_event_loop(move || {
                    for handler in handlers.into_iter().flatten() {
                        handler(locked);
                    }
                });
            })),
        };
        match View::new(&options, callbacks) {
            Ok(page) => {
                for task in std::mem::take(&mut state.queued) {
                    task(&page);
                }
                state.view = Some(page);
            }
            Err(error) => {
                drop(state);
                self.fail(error.0);
            }
        }
    }

    fn fail(&self, reason: String) {
        {
            let mut state = self.state.lock().unwrap();
            state.queued.clear();
            state.failed = Some(reason.clone());
        }
        match self.error.lock().unwrap().clone() {
            Some(handler) => handler((reason, String::new())),
            None => eprintln!("embedded-webgl: {reason}"),
        }
    }

    /// On the render thread, before the scene is rendered: the image of the
    /// page's newest frame, when it is not the one the scene has.
    fn next_image(&self, scale: f64, api: &slint::GraphicsAPI) -> Option<slint::Image> {
        let mut state = self.state.lock().unwrap();
        if state.scale != scale {
            state.scale = scale;
            if let (Some(page), Some((width, height))) = (&state.view, state.size) {
                page.resize(width, height, scale);
            }
        }
        if state.readback.is_some() {
            return Self::copied_image(state, api);
        }
        let frame = state.view.as_ref()?.take_frame();
        let frame = frame?;
        if state.shown == Some(frame) {
            return None;
        }
        state.shown = Some(frame);
        // The texture is one of the renderer's share group and stays as it is
        // until the next frame is taken (View::take_frame): the scene that is
        // rendered now shows this one.
        let image = unsafe {
            slint::BorrowedOpenGLTextureBuilder::new_gl_2d_rgba_texture(frame.texture, (frame.width, frame.height).into())
                .origin(slint::BorrowedOpenGLTextureOrigin::BottomLeft)
                .build()
        };
        Some(image)
    }

    /// next_image() for a renderer without OpenGL: the newest frame is read
    /// as pixels and the importer makes the image.
    fn copied_image(mut state: std::sync::MutexGuard<State>, api: &slint::GraphicsAPI) -> Option<slint::Image> {
        let mut readback = state.readback.take()?;
        let image = (|| {
            if !readback.make_current() {
                return None;
            }
            let frame = state.view.as_ref()?.take_frame()?;
            let new = state.shown != Some(frame);
            if !new && !state.again {
                return None;
            }
            state.shown = Some(frame);
            // The importer is the application's: it has the state for itself.
            let mut importer = state.importer.take()?;
            let mut again = false;
            let image = importer(&mut GpuFrame { frame, new, again: &mut again, readback: &mut readback }, api);
            state.importer.get_or_insert(importer);
            state.again = again;
            if again && let Some(redraw) = &state.redraw {
                redraw();
            }
            image
        })();
        readback.release();
        state.readback = Some(readback);
        image
    }

    /// Runs `task` with the page, now or when the page begins.
    fn with(&self, task: impl FnOnce(&View) + 'static) {
        let mut state = self.state.lock().unwrap();
        match &state.view {
            Some(page) => task(page),
            None if state.failed.is_none() => state.queued.push(Box::new(task)),
            None => {}
        }
    }

    /// The view uses the window's one rendering notifier.  An application
    /// that needs it too sets its own here: it is called for every state,
    /// after the view has done its part.
    pub fn set_rendering_notifier(&self, notifier: impl FnMut(slint::RenderingState, &slint::GraphicsAPI) + 'static) {
        self.state.lock().unwrap().notifier = Some(Box::new(notifier));
    }

    /// For a window that Slint does not render with OpenGL: `importer` makes
    /// the image that shows a frame of the page from the frame's pixels, with
    /// the renderer's own means (for wgpu: a texture of the device in
    /// `GraphicsAPI`, written with `Queue::write_texture`).  It is called on
    /// the render thread before each frame of the window.  Set it before the
    /// window is first rendered.  It is not used when Slint renders with
    /// OpenGL.
    pub fn set_frame_importer(&self, mut importer: impl FnMut(&Pixels, &slint::GraphicsAPI) -> Option<slint::Image> + 'static) {
        self.set_gpu_frame_importer(move |frame, api| importer(frame.pixels()?, api));
    }

    /// As [`set_frame_importer`](Self::set_frame_importer), for an importer
    /// that gets the frame as an OpenGL ES texture and need not copy it
    /// through memory: it can draw the texture into an image that the
    /// renderer shares with OpenGL ES (a dma-buf of a Vulkan device, for
    /// example).  [`GpuFrame::pixels`] is still there for a renderer that
    /// cannot share.
    pub fn set_gpu_frame_importer(&self, importer: impl FnMut(&mut GpuFrame, &slint::GraphicsAPI) -> Option<slint::Image> + 'static) {
        self.state.lock().unwrap().importer = Some(Box::new(importer));
    }

    /// Ends the page now.  For the thread of the Slint event loop, when the
    /// window is about to go (just before the event loop ends, for example):
    /// a backend that does not tear its renderer down at the end of the
    /// program would otherwise never end the page.  The image that the view
    /// showed last is not to be drawn after this.
    pub fn close(&self) {
        let page = {
            let mut state = self.state.lock().unwrap();
            state.shown = None;
            state.failed.get_or_insert_with(|| "the page was closed".into());
            state.view.take()
        };
        drop(page);
        // The context that had the page's frames, after the page.
        self.state.lock().unwrap().readback = None;
    }

    /// Why the page could not begin, if it could not.
    pub fn failure(&self) -> Option<String> {
        self.state.lock().unwrap().failed.clone()
    }

    /// See [`View::run_script`].
    pub fn run_script(&self, source: &str, name: &str) {
        let (source, name) = (source.to_string(), name.to_string());
        self.with(move |page| page.run_script(&source, &name));
    }

    /// See [`View::import_module`].
    pub fn import_module(&self, address: &str) {
        let address = address.to_string();
        self.with(move |page| page.import_module(&address));
    }

    /// See [`View::import_module_as`].
    pub fn import_module_as(&self, address: &str, global: &str) {
        let (address, global) = (address.to_string(), global.to_string());
        self.with(move |page| page.import_module_as(&address, &global));
    }

    /// See [`View::load_page`].
    pub fn load_page(&self, address: &str) {
        let address = address.to_string();
        self.with(move |page| page.load_page(&address));
    }

    /// See [`View::post_message`].
    pub fn post_message(&self, json: &str) {
        let json = json.to_string();
        self.with(move |page| page.post_message(&json));
    }

    /// `handler` gets what the page gives `embedder.postMessage()`, as JSON
    /// text.  It is called on the thread of the Slint event loop.
    pub fn on_message(&self, handler: impl Fn(String) + Send + Sync + 'static) {
        *self.message.lock().unwrap() = Some(Arc::new(handler));
    }

    /// `handler` gets the message and the stack of a script that failed, or
    /// the reason why the page could not begin.  It is called on the thread
    /// of the Slint event loop.  Without one, errors are written to stderr.
    pub fn on_error(&self, handler: impl Fn((String, String)) + Send + Sync + 'static) {
        *self.error.lock().unwrap() = Some(Arc::new(handler));
    }

    /// `handler` is told when the page locks the pointer (`true`) and when
    /// the lock ends.  The `WebGLView` hides its cursor by itself; this is for
    /// an application that shows the state or offers its own way out.  It is
    /// called on the thread of the Slint event loop.
    pub fn on_pointer_lock(&self, handler: impl Fn(bool) + Send + Sync + 'static) {
        *self.pointer_lock.lock().unwrap() = Some(Arc::new(handler));
    }

    /// Ends the page's pointer lock, as the Escape key does.  See [`View::pointer_lock_lost`].
    pub fn pointer_lock_lost(&self) {
        self.with(|page| page.pointer_lock_lost());
    }

    /// The newest frame as pixels; `None` before the first.  See [`View::grab`].
    pub fn grab(&self) -> Option<crate::Pixels> {
        self.state.lock().unwrap().view.as_ref().and_then(View::grab)
    }

    // What follows is for the WebGL global of slint/webgl.slint; slint_view! connects it.

    #[doc(hidden)]
    pub fn on_cursor(&self, handler: impl Fn(bool) + Send + Sync + 'static) {
        *self.cursor.lock().unwrap() = Some(Arc::new(handler));
    }

    #[doc(hidden)]
    pub fn pointer(&self, kind: i32, x: f32, y: f32, button: i32, modifiers: i32) {
        let (x, y, modifiers) = (x as f64, y as f64, modifiers as u32);
        let mut state = self.state.lock().unwrap();
        // MouseEvent.buttons: 1 left, 2 right, 4 middle.
        let mask = [1, 4, 2][button.clamp(0, 2) as usize];
        let (event, click_count) = match kind {
            1 => {
                state.buttons |= mask;
                // Slint does not count the clicks.
                let now = Instant::now();
                let count = match state.last_press {
                    Some((when, px, py, pressed, count))
                        if pressed == button && now.duration_since(when) < Duration::from_millis(500) && (x - px).abs() < 5.0 && (y - py).abs() < 5.0 =>
                    {
                        count + 1
                    }
                    _ => 1,
                };
                state.last_press = Some((now, x, y, button, count));
                (MouseEvent::Down, count)
            }
            2 => {
                state.buttons &= !mask;
                (MouseEvent::Up, state.last_press.map_or(1, |press| press.4))
            }
            3 => {
                state.buttons = 0;
                (MouseEvent::Leave, 1)
            }
            _ => (MouseEvent::Move, 1),
        };
        let button = if matches!(event, MouseEvent::Down | MouseEvent::Up) { button } else { 0 };
        if let Some(page) = &state.view {
            page.mouse(event, x, y, button, state.buttons, modifiers, click_count);
        }
    }

    /// A finger of a touch screen.  `kind` as in [`WebGlView::pointer`];
    /// `finger` is Slint's id of the finger.
    #[doc(hidden)]
    pub fn touch(&self, kind: i32, finger: i32, x: f32, y: f32, modifiers: i32) {
        let point = TouchPoint { id: finger, x: x as f64, y: y as f64 };
        let mut state = self.state.lock().unwrap();
        let known = state.touches.iter().position(|touch| touch.id == finger);
        let event = match (kind, known) {
            (1, Some(index)) => {
                // Slint told no end of the finger's last touch.
                state.touches[index] = point;
                TouchEvent::Move
            }
            (1, None) => {
                state.touches.push(point);
                TouchEvent::Start
            }
            (0, Some(index)) => {
                state.touches[index] = point;
                TouchEvent::Move
            }
            (2 | 3, Some(index)) => {
                state.touches.remove(index);
                if kind == 2 { TouchEvent::End } else { TouchEvent::Cancel }
            }
            // A finger that is not down has nothing to move or to end.
            _ => return,
        };
        if let Some(page) = &state.view {
            page.touch(event, &[point], &state.touches, modifiers as u32);
        }
    }

    #[doc(hidden)]
    pub fn wheel(&self, x: f32, y: f32, delta_x: f32, delta_y: f32, modifiers: i32) {
        let state = self.state.lock().unwrap();
        if let Some(page) = &state.view {
            page.wheel(x as f64, y as f64, delta_x as f64, delta_y as f64, state.buttons, modifiers as u32);
        }
    }

    #[doc(hidden)]
    pub fn key(&self, down: bool, text: &str, repeat: bool, modifiers: i32) {
        let Some(key) = keys::from_slint(text) else { return };
        if let Some(page) = &self.state.lock().unwrap().view {
            page.key(down, &key.key, &key.code, key.key_code, key.location, repeat, modifiers as u32);
        }
    }

    #[doc(hidden)]
    pub fn resized(&self, width: f32, height: f32) {
        let mut state = self.state.lock().unwrap();
        let size = (width as f64, height as f64);
        if size.0 <= 0.0 || size.1 <= 0.0 || state.size == Some(size) {
            return;
        }
        state.size = Some(size);
        if let Some(page) = &state.view {
            page.resize(size.0, size.1, state.scale);
        }
    }

    #[doc(hidden)]
    pub fn focused(&self, focused: bool) {
        if let Some(page) = &self.state.lock().unwrap().view {
            page.set_focus(focused);
        }
    }
}

/// Connects the `WebGLView` of a window to a new page:
/// `slint_view!(app, WebGL, options)` gives a `Result<WebGlView, Error>`.
/// `app` is the window's component and `WebGL` the global of
/// slint/webgl.slint as the application exports it.
#[macro_export]
macro_rules! slint_view {
    ($app:expr, $global:ty, $options:expr) => {{
        use ::slint::ComponentHandle as _;
        let app = &$app;
        $crate::slint::WebGlView::new(app, $options, |app, image| app.global::<$global>().set_frame(image)).map(|view| {
            let global = app.global::<$global>();
            let page = view.clone();
            global.on_pointer(move |kind, x, y, button, modifiers| page.pointer(kind, x, y, button, modifiers));
            let page = view.clone();
            global.on_touch(move |kind, finger, x, y, modifiers| page.touch(kind, finger, x, y, modifiers));
            let page = view.clone();
            global.on_wheel(move |x, y, delta_x, delta_y, modifiers| page.wheel(x, y, delta_x, delta_y, modifiers));
            let page = view.clone();
            global.on_key(move |down, text, repeat, modifiers| page.key(down, text.as_str(), repeat, modifiers));
            let page = view.clone();
            global.on_resized(move |width, height| page.resized(width, height));
            // The view may have its size already, and never get another.
            if global.get_width() > 0.0 && global.get_height() > 0.0 {
                view.resized(global.get_width(), global.get_height());
            }
            let page = view.clone();
            global.on_focused(move |focused| page.focused(focused));
            let weak = app.as_weak();
            view.on_cursor(move |locked| {
                if let Some(app) = weak.upgrade() {
                    app.global::<$global>().set_pointer_locked(locked);
                }
            });
            view
        })
    }};
}

/// Slint's keys as the DOM names them.
mod keys {
    use slint::platform::Key;

    pub struct DomKey {
        pub key: String,
        pub code: String,
        pub key_code: i32,
        pub location: i32,
    }

    /// `text`: the text of a Slint `KeyEvent`.  `None` when it names no key.
    pub fn from_slint(text: &str) -> Option<DomKey> {
        let first = text.chars().next()?;
        // Slint's special keys are single characters (slint::platform::Key).
        const SPECIAL: &[(Key, &str, &str, i32, i32)] = &[
            (Key::Backspace, "Backspace", "Backspace", 8, 0),
            (Key::Tab, "Tab", "Tab", 9, 0),
            (Key::Backtab, "Tab", "Tab", 9, 0),
            (Key::Return, "Enter", "Enter", 13, 0),
            (Key::Escape, "Escape", "Escape", 27, 0),
            (Key::Delete, "Delete", "Delete", 46, 0),
            (Key::Shift, "Shift", "ShiftLeft", 16, 1),
            (Key::ShiftR, "Shift", "ShiftRight", 16, 2),
            (Key::Control, "Control", "ControlLeft", 17, 1),
            (Key::ControlR, "Control", "ControlRight", 17, 2),
            (Key::Alt, "Alt", "AltLeft", 18, 1),
            (Key::AltGr, "AltGraph", "AltRight", 225, 2),
            (Key::Meta, "Meta", "MetaLeft", 91, 1),
            (Key::MetaR, "Meta", "MetaRight", 92, 2),
            (Key::CapsLock, "CapsLock", "CapsLock", 20, 0),
            (Key::Space, " ", "Space", 32, 0),
            (Key::UpArrow, "ArrowUp", "ArrowUp", 38, 0),
            (Key::DownArrow, "ArrowDown", "ArrowDown", 40, 0),
            (Key::LeftArrow, "ArrowLeft", "ArrowLeft", 37, 0),
            (Key::RightArrow, "ArrowRight", "ArrowRight", 39, 0),
            (Key::Insert, "Insert", "Insert", 45, 0),
            (Key::Home, "Home", "Home", 36, 0),
            (Key::End, "End", "End", 35, 0),
            (Key::PageUp, "PageUp", "PageUp", 33, 0),
            (Key::PageDown, "PageDown", "PageDown", 34, 0),
            (Key::ScrollLock, "ScrollLock", "ScrollLock", 145, 0),
            (Key::Pause, "Pause", "Pause", 19, 0),
            (Key::Menu, "ContextMenu", "ContextMenu", 93, 0),
            (Key::F1, "F1", "F1", 112, 0),
            (Key::F2, "F2", "F2", 113, 0),
            (Key::F3, "F3", "F3", 114, 0),
            (Key::F4, "F4", "F4", 115, 0),
            (Key::F5, "F5", "F5", 116, 0),
            (Key::F6, "F6", "F6", 117, 0),
            (Key::F7, "F7", "F7", 118, 0),
            (Key::F8, "F8", "F8", 119, 0),
            (Key::F9, "F9", "F9", 120, 0),
            (Key::F10, "F10", "F10", 121, 0),
            (Key::F11, "F11", "F11", 122, 0),
            (Key::F12, "F12", "F12", 123, 0),
        ];
        for (special, key, code, key_code, location) in SPECIAL {
            if char::from(*special) == first {
                return Some(DomKey { key: key.to_string(), code: code.to_string(), key_code: *key_code, location: *location });
            }
        }
        if first.is_control() || ('\u{f700}'..='\u{f8ff}').contains(&first) {
            return None; // a special key the table does not have
        }
        // A character.  The code names the key of a US keyboard that types
        // it, which is all that can be known from the character.
        let (code, key_code) = match first {
            'a'..='z' | 'A'..='Z' => (format!("Key{}", first.to_ascii_uppercase()), first.to_ascii_uppercase() as i32),
            '0'..='9' => (format!("Digit{first}"), first as i32),
            '-' | '_' => ("Minus".into(), 189),
            '=' | '+' => ("Equal".into(), 187),
            ',' | '<' => ("Comma".into(), 188),
            '.' | '>' => ("Period".into(), 190),
            '/' | '?' => ("Slash".into(), 191),
            ';' | ':' => ("Semicolon".into(), 186),
            '\'' | '"' => ("Quote".into(), 222),
            '[' | '{' => ("BracketLeft".into(), 219),
            ']' | '}' => ("BracketRight".into(), 221),
            '\\' | '|' => ("Backslash".into(), 220),
            '`' | '~' => ("Backquote".into(), 192),
            _ => (String::new(), 0),
        };
        Some(DomKey { key: text.to_string(), code, key_code, location: 0 })
    }
}
