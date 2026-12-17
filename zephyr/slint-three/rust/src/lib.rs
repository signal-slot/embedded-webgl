//! The Slint window of slint-three, for src/main.cpp: Slint without std, with
//! its FemtoVG renderer on the OpenGL ES context that main.cpp made and makes
//! current.  All functions are for one thread.  The library also carries
//! the runtime's graphics crate (Canvas 2D, images): a program holds only
//! one Rust static library.

#![no_std]

extern crate alloc;
// Canvas 2D and images: only its C functions (ewgfx_*), which main.cpp's
// runtime calls.
extern crate ewgl_graphics;

use alloc::boxed::Box;
use alloc::rc::{Rc, Weak};
use core::alloc::{GlobalAlloc, Layout};
use core::cell::{Cell, RefCell};
use core::ffi::{c_char, c_int, c_void, CStr};
use core::fmt::Write;
use core::num::NonZeroU32;
use i_slint_renderer_femtovg::opengl::OpenGLInterface;
use i_slint_renderer_femtovg::FemtoVGOpenGLRenderer;
use slint::platform::{Platform, Renderer, WindowAdapter};
use slint::{ComponentHandle, PhysicalSize, PlatformError, Window};

slint::include_modules!();

extern "C" {
    fn aligned_alloc(alignment: usize, size: usize) -> *mut c_void;
    fn free(pointer: *mut c_void);
    fn printk(format: *const c_char, ...);
    fn abort() -> !;
}

struct Malloc;

// SAFETY: the C library's allocator; the size is a multiple of the alignment.
unsafe impl GlobalAlloc for Malloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let alignment = layout.align().max(core::mem::size_of::<usize>());
        unsafe { aligned_alloc(alignment, layout.size().max(1).next_multiple_of(alignment)).cast() }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, _: Layout) {
        unsafe { free(pointer.cast()) }
    }
}

#[global_allocator]
static MALLOC: Malloc = Malloc;

/// Text for printk(), cut at the size of the buffer.
struct Line([u8; 256], usize);

impl Write for Line {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        for &byte in text.as_bytes() {
            if self.1 + 1 < self.0.len() {
                self.0[self.1] = byte;
                self.1 += 1;
            }
        }
        Ok(())
    }
}

fn print(arguments: core::fmt::Arguments) {
    let mut line = Line([0; 256], 0);
    let _ = line.write_fmt(arguments);
    // SAFETY: the buffer ends with a zero: write_str() never fills the last byte.
    unsafe { printk(c"slint-three: %s\n".as_ptr(), line.0.as_ptr()) };
}

#[panic_handler]
fn panic(info: &core::panic::PanicInfo) -> ! {
    print(format_args!("{info}"));
    unsafe { abort() }
}

type GetProcAddress = extern "C" fn(*const c_char) -> *const c_void;

/// main.cpp makes the context current, and swaps.
struct Context(GetProcAddress);

// SAFETY: the context is current whenever the renderer runs (main.cpp).
unsafe impl OpenGLInterface for Context {
    fn ensure_current(&self) -> Result<(), Box<dyn core::error::Error + Send + Sync>> {
        Ok(())
    }
    fn swap_buffers(&self) -> Result<(), Box<dyn core::error::Error + Send + Sync>> {
        Ok(())
    }
    fn resize(&self, _: NonZeroU32, _: NonZeroU32) -> Result<(), Box<dyn core::error::Error + Send + Sync>> {
        Ok(())
    }
    fn get_proc_address(&self, name: &CStr) -> *const c_void {
        (self.0)(name.as_ptr())
    }
}

struct Adapter {
    window: Window,
    renderer: FemtoVGOpenGLRenderer,
    size: PhysicalSize,
}

impl WindowAdapter for Adapter {
    fn window(&self) -> &Window {
        &self.window
    }
    fn size(&self) -> PhysicalSize {
        self.size
    }
    fn renderer(&self) -> &dyn Renderer {
        &self.renderer
    }
}

struct Ui {
    app: App,
    adapter: Rc<Adapter>,
    time: Rc<Cell<f64>>,
}

struct Board {
    get: GetProcAddress,
    size: PhysicalSize,
    time: Rc<Cell<f64>>,
    adapter: Rc<RefCell<Option<Rc<Adapter>>>>,
}

impl Platform for Board {
    fn create_window_adapter(&self) -> Result<Rc<dyn WindowAdapter>, PlatformError> {
        let renderer = FemtoVGOpenGLRenderer::new(Context(self.get))?;
        let adapter = Rc::new_cyclic(|weak: &Weak<Adapter>| Adapter { window: Window::new(weak.clone()), renderer, size: self.size });
        *self.adapter.borrow_mut() = Some(adapter.clone());
        Ok(adapter)
    }
    fn duration_since_start(&self) -> core::time::Duration {
        core::time::Duration::from_micros((self.time.get() * 1000.0) as u64)
    }
}

/// What src/main.cpp gives and measured (the same struct is there).
#[repr(C)]
pub struct UiFrame {
    /// Milliseconds since the start, for Slint's animations.
    time: f64,
    /// The page's newest frame (EglSceneSurface::Frame); 0: none yet.
    texture: u32,
    texture_width: u32,
    texture_height: u32,
    frames_per_second: f32,
    page_ms: f32,
    ui_ms: f32,
}

/// The window, in the context that is current.  Null when it cannot be made.
#[no_mangle]
pub extern "C" fn ui_open(get: GetProcAddress, width: u32, height: u32) -> *mut Ui {
    let size = PhysicalSize::new(width, height);
    let time = Rc::new(Cell::new(0.0));
    let adapter = Rc::new(RefCell::new(None));
    if slint::platform::set_platform(Box::new(Board { get, size, time: time.clone(), adapter: adapter.clone() })).is_err() {
        return core::ptr::null_mut();
    }
    let app = match App::new() {
        Ok(app) => app,
        Err(error) => {
            print(format_args!("the Slint window: {error}"));
            return core::ptr::null_mut();
        }
    };
    app.window().set_size(size);
    if let Err(error) = app.show() {
        print(format_args!("the Slint window: {error}"));
        return core::ptr::null_mut();
    }
    let Some(adapter) = adapter.borrow_mut().take() else { return core::ptr::null_mut() };
    Box::into_raw(Box::new(Ui { app, adapter, time }))
}

/// Draws the window.  0, or -1 when the renderer failed.
///
/// # Safety
/// `ui` is from ui_open(); the texture stays as it is until the next call.
#[no_mangle]
pub unsafe extern "C" fn ui_render(ui: *mut Ui, frame: &UiFrame) -> c_int {
    let ui = unsafe { &*ui };
    ui.time.set(frame.time);
    if let Some(texture) = NonZeroU32::new(frame.texture) {
        let size = (frame.texture_width, frame.texture_height).into();
        // SAFETY: the texture is of the share group of the renderer's context.
        let image = unsafe { slint::BorrowedOpenGLTextureBuilder::new_gl_2d_rgba_texture(texture, size) }
            .origin(slint::BorrowedOpenGLTextureOrigin::BottomLeft)
            .build();
        ui.app.global::<WebGL>().set_frame(image);
    }
    ui.app.set_frames_per_second(frame.frames_per_second);
    ui.app.set_page_ms(frame.page_ms);
    ui.app.set_ui_ms(frame.ui_ms);
    slint::platform::update_timers_and_animations();
    match ui.adapter.renderer.render() {
        Ok(_) => 0,
        Err(error) => {
            print(format_args!("drawing the Slint window: {error}"));
            -1
        }
    }
}

/// The size of the WebGLView in pixels, as of the last ui_render().
///
/// # Safety
/// `ui` is from ui_open().
#[no_mangle]
pub unsafe extern "C" fn ui_view_size(ui: *mut Ui, width: &mut f32, height: &mut f32) {
    let global = unsafe { &*ui }.app.global::<WebGL>();
    (*width, *height) = (global.get_width(), global.get_height());
}

/// Where the WebGLView is in the window, in pixels from its top left corner.
///
/// # Safety
/// `ui` is from ui_open().
#[no_mangle]
pub unsafe extern "C" fn ui_view_position(ui: *mut Ui, x: &mut f32, y: &mut f32) {
    let app = &unsafe { &*ui }.app;
    let scale = app.window().scale_factor();
    (*x, *y) = (app.get_view_x() * scale, app.get_view_y() * scale);
}

/// Names the page's library in the title bar.
///
/// # Safety
/// `ui` is from ui_open(); `name` is `length` bytes of UTF-8.
#[no_mangle]
pub unsafe extern "C" fn ui_set_page_name(ui: *mut Ui, name: *const u8, length: usize) {
    let bytes = unsafe { core::slice::from_raw_parts(name, length) };
    let name = core::str::from_utf8(bytes).unwrap_or("?");
    unsafe { &*ui }.app.set_page_name(name.into());
}
