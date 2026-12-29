//! The page ([`View`]) and what it is made with.

use crate::sys;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::fmt;
use std::path::{Path, PathBuf};

/// Why a view could not be made.
#[derive(Debug, Clone)]
pub struct Error(pub String);

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

/// The OpenGL ES context of the scene that shows the view's frames.
#[derive(Debug, Clone, Copy, Default)]
pub enum Scene {
    /// No scene: the frames can only be read with [`View::grab`].
    #[default]
    None,
    /// The EGL context that is current on the thread that makes the view.
    Current,
    /// An `EGLDisplay` and an `EGLContext`, which must outlive the view.
    Egl { display: *mut c_void, context: *mut c_void },
}

/// What a view starts with.
#[derive(Debug, Clone)]
pub struct Options {
    pub scene: Scene,
    /// The size in CSS pixels.
    pub width: f64,
    pub height: f64,
    /// Device pixels per CSS pixel.
    pub device_pixel_ratio: f64,
    /// The page's address (`location.href`); `http://localhost/` when `None`.
    pub url: Option<String>,
    /// What relative script names and module addresses are resolved against:
    /// the address of a directory, as [`directory_url`] makes it.  The current
    /// directory when `None`.
    pub base_url: Option<String>,
    /// An import map as JSON text: `{"imports": {"three": "./three.module.js"}}`.
    pub import_map: Option<String>,
    /// V8's ICU data (`icudtl.dat`).  `None`: the file beside the library
    /// (it comes with the library); without the data `Intl` knows only the
    /// root locale.
    pub icu_data_file: Option<PathBuf>,
}

impl Default for Options {
    fn default() -> Self {
        Options { scene: Scene::None, width: 800.0, height: 600.0, device_pixel_ratio: 1.0, url: None, base_url: None, import_map: None, icu_data_file: None }
    }
}

/// `console.log()` and the like.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    Debug,
    Log,
    Info,
    Warn,
    Error,
}

/// What a view tells the application.  Every function may be called from a
/// thread of the view, at any time until the view is dropped.
#[derive(Default)]
pub struct Callbacks {
    /// The scene should render a frame.  It must return quickly and must not
    /// call the view.
    pub on_update: Option<Box<dyn Fn() + Send + Sync>>,
    /// The page called `embedder.postMessage(value)`; the argument is the value as JSON text.
    pub on_message: Option<Box<dyn Fn(&str) + Send + Sync>>,
    /// Without it, the console is written to stderr.
    pub on_console: Option<Box<dyn Fn(LogLevel, &str) + Send + Sync>>,
    /// A script failed: the message and the stack.  Without it, they are written to stderr.
    pub on_error: Option<Box<dyn Fn(&str, &str) + Send + Sync>>,
    /// The page locked the pointer (`Element.requestPointerLock()`), `true`,
    /// or the lock ended.  While it is locked the application hides the
    /// pointer and, if its toolkit can, sends the motion of the mouse with
    /// [`View::mouse_motion`].  An application that goes on sending positions
    /// with [`View::mouse`] works too: the page gets the motion between them.
    pub on_pointer_lock: Option<Box<dyn Fn(bool) + Send + Sync>>,
}

/// A frame of the page: an OpenGL texture (`GL_TEXTURE_2D`, RGBA,
/// premultiplied alpha, first row at the bottom) of the scene's context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frame {
    pub texture: std::num::NonZeroU32,
    pub width: u32,
    pub height: u32,
}

/// Pixels of a frame: RGBA, premultiplied, first row at the top.
pub struct Pixels {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseEvent {
    Move,
    Down,
    Up,
    Leave,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TouchEvent {
    Start,
    Move,
    End,
    Cancel,
}

/// A finger on the view.  `id` tells the fingers apart for as long as each
/// is down.  `x`, `y`: CSS pixels from the top left.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TouchPoint {
    pub id: i32,
    pub x: f64,
    pub y: f64,
}

/// Keys held during an input event: a sum of these.
pub mod modifiers {
    pub const SHIFT: u32 = 1;
    pub const CONTROL: u32 = 2;
    pub const ALT: u32 = 4;
    pub const META: u32 = 8;
}

/// A page on a thread of its own.  Dropping it ends the page.
pub struct View {
    raw: *mut sys::ewgl_view,
    // The C library keeps a pointer to it for the callbacks.
    _callbacks: Box<Callbacks>,
}

// The C interface may be called from any thread (runtime/capi/ewgl.h), and
// the callbacks are Send + Sync.
unsafe impl Send for View {}
unsafe impl Sync for View {}

fn c_string(text: &str) -> CString {
    // Text for the page has no zero bytes; one would end it there.
    CString::new(text.replace('\0', "\u{fffd}")).unwrap()
}

unsafe fn text<'a>(pointer: *const c_char) -> std::borrow::Cow<'a, str> {
    if pointer.is_null() { "".into() } else { unsafe { CStr::from_ptr(pointer) }.to_string_lossy() }
}

unsafe extern "C" fn on_update(user: *mut c_void) {
    let callbacks = unsafe { &*(user as *const Callbacks) };
    if let Some(f) = &callbacks.on_update {
        f();
    }
}

unsafe extern "C" fn on_message(user: *mut c_void, json: *const c_char) {
    let callbacks = unsafe { &*(user as *const Callbacks) };
    if let Some(f) = &callbacks.on_message {
        f(&unsafe { text(json) });
    }
}

unsafe extern "C" fn on_console(user: *mut c_void, level: c_int, line: *const c_char) {
    let callbacks = unsafe { &*(user as *const Callbacks) };
    let level = match level {
        0 => LogLevel::Debug,
        1 => LogLevel::Log,
        2 => LogLevel::Info,
        3 => LogLevel::Warn,
        _ => LogLevel::Error,
    };
    if let Some(f) = &callbacks.on_console {
        f(level, &unsafe { text(line) });
    }
}

unsafe extern "C" fn on_error(user: *mut c_void, message: *const c_char, stack: *const c_char) {
    let callbacks = unsafe { &*(user as *const Callbacks) };
    if let Some(f) = &callbacks.on_error {
        f(&unsafe { text(message) }, &unsafe { text(stack) });
    }
}

unsafe extern "C" fn on_pointer_lock(user: *mut c_void, locked: c_int) {
    let callbacks = unsafe { &*(user as *const Callbacks) };
    if let Some(f) = &callbacks.on_pointer_lock {
        f(locked != 0);
    }
}

impl View {
    /// Makes the page and starts its thread.
    pub fn new(options: &Options, callbacks: Callbacks) -> Result<View, Error> {
        let callbacks = Box::new(callbacks);
        let url = options.url.as_deref().map(c_string);
        let base_url = options.base_url.as_deref().map(c_string);
        let import_map = options.import_map.as_deref().map(c_string);
        let icu = options.icu_data_file.as_ref().map(|file| c_string(&file.to_string_lossy()));
        let pointer = |text: &Option<CString>| text.as_ref().map_or(std::ptr::null(), |text| text.as_ptr());
        let (egl_display, egl_context, egl_use_current) = match options.scene {
            Scene::None => (std::ptr::null_mut(), std::ptr::null_mut(), 0),
            Scene::Current => (std::ptr::null_mut(), std::ptr::null_mut(), 1),
            Scene::Egl { display, context } => (display, context, 0),
        };
        let raw_options = sys::ewgl_view_options {
            struct_size: std::mem::size_of::<sys::ewgl_view_options>(),
            egl_display,
            egl_context,
            width: options.width,
            height: options.height,
            device_pixel_ratio: options.device_pixel_ratio,
            url: pointer(&url),
            base_url: pointer(&base_url),
            import_map: pointer(&import_map),
            icu_data_file: pointer(&icu),
            user_data: &*callbacks as *const Callbacks as *mut c_void,
            on_update: Some(on_update),
            on_message: Some(on_message),
            // Null lets the library write to stderr.
            on_console: callbacks.on_console.is_some().then_some(on_console as _),
            on_error: callbacks.on_error.is_some().then_some(on_error as _),
            egl_use_current,
            on_pointer_lock: callbacks.on_pointer_lock.is_some().then_some(on_pointer_lock as _),
        };
        let mut error: *mut c_char = std::ptr::null_mut();
        let raw = unsafe { sys::ewgl_view_create(&raw_options, &mut error) };
        if raw.is_null() {
            let message = unsafe { text(error) }.into_owned();
            unsafe { sys::ewgl_free(error as *mut c_void) };
            return Err(Error(message));
        }
        Ok(View { raw, _callbacks: callbacks })
    }

    /// Runs a classic script, later, on the view's thread.  Scripts run in
    /// the order of the calls, after the modules imported before them.
    pub fn run_script(&self, source: &str, name: &str) {
        let (source, name) = (c_string(source), c_string(name));
        unsafe { sys::ewgl_view_run_script(self.raw, source.as_ptr(), name.as_ptr()) }
    }

    /// Imports an ES module as `import(address)` does: a full address, one
    /// relative to the base address (`./main.mjs`), or a name of the import map.
    pub fn import_module(&self, address: &str) {
        let address = c_string(address);
        unsafe { sys::ewgl_view_import_module(self.raw, address.as_ptr(), std::ptr::null()) }
    }

    /// The same; the module's namespace becomes the global variable `global`.
    pub fn import_module_as(&self, address: &str, global: &str) {
        let (address, global) = (c_string(address), c_string(global));
        unsafe { sys::ewgl_view_import_module(self.raw, address.as_ptr(), global.as_ptr()) }
    }

    /// Loads the HTML document at `address` (`http:`, `https:`, `file:`,
    /// `data:`, or relative to the base address) as a browser does: the
    /// document becomes the page's document, `location` its address, and its
    /// scripts run.  Scripts and modules given before this call run first;
    /// those given after it run when the page's `load` event was dispatched.
    /// A view loads one page.  A document or a script that cannot be read is
    /// reported with `on_error`.
    pub fn load_page(&self, address: &str) {
        let address = c_string(address);
        unsafe { sys::ewgl_view_load_page(self.raw, address.as_ptr()) }
    }

    /// Dispatches a `message` event on the page's window; `event.data` is the value of the JSON text.
    pub fn post_message(&self, json: &str) {
        let json = c_string(json);
        unsafe { sys::ewgl_view_post_message(self.raw, json.as_ptr()) }
    }

    /// What the scene shows from now on.  Call it once per frame of the
    /// scene, on the thread that renders the scene, before the scene draws.
    /// The texture stays as it is until the next call; after that the page
    /// may draw into it again.  `None` before the page's first frame.
    pub fn take_frame(&self) -> Option<Frame> {
        let mut frame = sys::ewgl_frame::default();
        unsafe { sys::ewgl_view_take_frame(self.raw, &mut frame) };
        Some(Frame { texture: std::num::NonZeroU32::new(frame.texture)?, width: frame.width.max(0) as u32, height: frame.height.max(0) as u32 })
    }

    /// The scene rendered a frame: the page's animation frame runs.
    pub fn scene_rendered(&self) {
        unsafe { sys::ewgl_view_scene_rendered(self.raw) }
    }

    /// The newest complete frame as pixels.  It waits for the GPU: for tests and screenshots.
    pub fn grab(&self) -> Option<Pixels> {
        let (mut width, mut height) = (0, 0);
        let pixels = unsafe { sys::ewgl_view_grab(self.raw, &mut width, &mut height) };
        if pixels.is_null() {
            return None;
        }
        let rgba = unsafe { std::slice::from_raw_parts(pixels, width as usize * height as usize * 4) }.to_vec();
        unsafe { sys::ewgl_free(pixels as *mut c_void) };
        Some(Pixels { width: width as u32, height: height as u32, rgba })
    }

    /// `x`, `y`: CSS pixels from the top left.  `button`, of `Down` and `Up`:
    /// 0 left, 1 middle, 2 right.  `buttons`, held after the event: 1 left,
    /// 2 right, 4 middle.  `click_count`: 2 for the second press of a double click.
    pub fn mouse(&self, event: MouseEvent, x: f64, y: f64, button: i32, buttons: u32, modifiers: u32, click_count: i32) {
        let kind = match event {
            MouseEvent::Move => 0,
            MouseEvent::Down => 1,
            MouseEvent::Up => 2,
            MouseEvent::Leave => 3,
        };
        unsafe { sys::ewgl_view_mouse(self.raw, kind, x, y, button, buttons, modifiers, click_count) }
    }

    /// The mouse moved by (`delta_x`, `delta_y`) CSS pixels while the page has
    /// the pointer locked ([`Callbacks::on_pointer_lock`]).  Ignored when it
    /// is not locked.  Buttons are still sent with [`View::mouse`]; the page
    /// does not see their position while the pointer is locked.
    pub fn mouse_motion(&self, delta_x: f64, delta_y: f64, buttons: u32, modifiers: u32) {
        unsafe { sys::ewgl_view_mouse_motion(self.raw, delta_x, delta_y, buttons, modifiers) }
    }

    /// The application no longer keeps the pointer for the page: the lock
    /// ends.  Not needed for the Escape key ([`View::key`]) and for the loss
    /// of the focus ([`View::set_focus`]), which end it by themselves.
    pub fn pointer_lock_lost(&self) {
        unsafe { sys::ewgl_view_pointer_lock_lost(self.raw) }
    }

    /// Fingers on a touch screen.  `changed`: the fingers this event is
    /// about.  `active`: every finger on the view after the event.  The page
    /// gets pointer events of the type "touch" and touch events.
    pub fn touch(&self, event: TouchEvent, changed: &[TouchPoint], active: &[TouchPoint], modifiers: u32) {
        let kind = match event {
            TouchEvent::Start => 0,
            TouchEvent::Move => 1,
            TouchEvent::End => 2,
            TouchEvent::Cancel => 3,
        };
        // A finger that is down presses; the screen tells no more of it.
        let force = if matches!(event, TouchEvent::Start | TouchEvent::Move) { 1.0 } else { 0.0 };
        let points = |points: &[TouchPoint]| -> Vec<sys::ewgl_touch_point> {
            points.iter().map(|point| sys::ewgl_touch_point { id: point.id, x: point.x, y: point.y, force, ..Default::default() }).collect()
        };
        let (changed, active) = (points(changed), points(active));
        unsafe { sys::ewgl_view_touch(self.raw, kind, changed.as_ptr(), changed.len(), active.as_ptr(), active.len(), modifiers) }
    }

    /// `delta_x`, `delta_y`: pixels; positive scrolls right and down.
    pub fn wheel(&self, x: f64, y: f64, delta_x: f64, delta_y: f64, buttons: u32, modifiers: u32) {
        unsafe { sys::ewgl_view_wheel(self.raw, x, y, delta_x, delta_y, buttons, modifiers) }
    }

    /// `key`, `code`, `key_code`, `location`: as in `KeyboardEvent`.
    #[allow(clippy::too_many_arguments)]
    pub fn key(&self, down: bool, key: &str, code: &str, key_code: i32, location: i32, repeat: bool, modifiers: u32) {
        let (key, code) = (c_string(key), c_string(code));
        unsafe { sys::ewgl_view_key(self.raw, down as c_int, key.as_ptr(), code.as_ptr(), key_code, location, repeat as c_int, modifiers) }
    }

    /// The view has a new size (CSS pixels) or pixel ratio.
    pub fn resize(&self, width: f64, height: f64, device_pixel_ratio: f64) {
        unsafe { sys::ewgl_view_resize(self.raw, width, height, device_pixel_ratio) }
    }

    pub fn set_focus(&self, focused: bool) {
        unsafe { sys::ewgl_view_set_focus(self.raw, focused as c_int) }
    }

    /// Whether the scene shows the view; a hidden view animates slowly.
    pub fn set_visible(&self, visible: bool) {
        unsafe { sys::ewgl_view_set_visible(self.raw, visible as c_int) }
    }
}

impl Drop for View {
    fn drop(&mut self) {
        unsafe { sys::ewgl_view_destroy(self.raw) }
    }
}

/// The `file:` address of a directory, for [`Options::base_url`].
pub fn directory_url(directory: impl AsRef<Path>) -> String {
    let mut url = file_url(directory);
    if !url.ends_with('/') {
        url.push('/');
    }
    url
}

/// The `file:` address of a file.  A relative path is taken from the current directory.
pub fn file_url(path: impl AsRef<Path>) -> String {
    let path = path.as_ref();
    let absolute = if path.is_absolute() { path.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(path) };
    let mut url = String::from("file://");
    for byte in absolute.to_string_lossy().bytes() {
        if byte.is_ascii_alphanumeric() || b"/-._~!$&'()*+,;=:@".contains(&byte) {
            url.push(byte as char);
        } else {
            url.push_str(&format!("%{byte:02X}"));
        }
    }
    url
}
