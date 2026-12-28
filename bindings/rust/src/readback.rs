//! An OpenGL ES context that stands in for the scene's when the scene is not
//! drawn with OpenGL (Slint on wgpu): the page's frames are textures this
//! context can use, and it reads them as pixels.
//!
//! The page keeps its own pace: a frame is taken with `View::take_frame`,
//! as an OpenGL scene takes it, and read here on the thread that renders
//! the scene.  Nothing waits for the page's thread.
//!
//! libEGL is opened at run time (the library of the page needs it anyway),
//! and the OpenGL ES functions come from `eglGetProcAddress`, so an
//! application links nothing more.

use crate::{Frame, Pixels, Scene};
use std::ffi::{CStr, c_char, c_int, c_uint, c_void};
use std::ptr::null_mut;

type EglDisplay = *mut c_void;
type EglContext = *mut c_void;
type EglSurface = *mut c_void;
type EglConfig = *mut c_void;

const EGL_PLATFORM_SURFACELESS_MESA: c_uint = 0x31DD;
const EGL_OPENGL_ES_API: c_uint = 0x30A0;
const EGL_EXTENSIONS: c_int = 0x3055;
const EGL_NONE: c_int = 0x3038;
const EGL_RENDERABLE_TYPE: c_int = 0x3040;
const EGL_OPENGL_ES3_BIT: c_int = 0x0040;
const EGL_SURFACE_TYPE: c_int = 0x3033;
const EGL_PBUFFER_BIT: c_int = 0x0001;
const EGL_RED_SIZE: c_int = 0x3024;
const EGL_GREEN_SIZE: c_int = 0x3023;
const EGL_BLUE_SIZE: c_int = 0x3022;
const EGL_ALPHA_SIZE: c_int = 0x3021;
const EGL_CONTEXT_MAJOR_VERSION: c_int = 0x3098;
const EGL_CONTEXT_MINOR_VERSION: c_int = 0x30FB;
const EGL_WIDTH: c_int = 0x3057;
const EGL_HEIGHT: c_int = 0x3056;

const GL_FRAMEBUFFER: c_uint = 0x8D40;
const GL_COLOR_ATTACHMENT0: c_uint = 0x8CE0;
const GL_TEXTURE_2D: c_uint = 0x0DE1;
const GL_FRAMEBUFFER_COMPLETE: c_uint = 0x8CD5;
const GL_RGBA: c_uint = 0x1908;
const GL_UNSIGNED_BYTE: c_uint = 0x1401;
const GL_PACK_ALIGNMENT: c_uint = 0x0D05;

const RTLD_NOW: c_int = 2;

unsafe extern "C" {
    fn dlopen(name: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(library: *mut c_void, name: *const c_char) -> *mut c_void;
}

/// `address` as the function pointer type `F` that the place it goes to names.
///
/// # Safety
/// `address` is the address of a function of that type.
unsafe fn function_of<F: Copy>(address: *mut c_void) -> F {
    const { assert!(size_of::<F>() == size_of::<*mut c_void>()) };
    unsafe { std::mem::transmute_copy(&address) }
}

/// The functions of EGL and OpenGL ES that the context needs.
struct Functions {
    get_proc_address: unsafe extern "C" fn(*const c_char) -> *mut c_void,
    get_platform_display: unsafe extern "C" fn(c_uint, *mut c_void, *const isize) -> EglDisplay,
    get_display: unsafe extern "C" fn(*mut c_void) -> EglDisplay,
    initialize: unsafe extern "C" fn(EglDisplay, *mut c_int, *mut c_int) -> c_uint,
    query_string: unsafe extern "C" fn(EglDisplay, c_int) -> *const c_char,
    bind_api: unsafe extern "C" fn(c_uint) -> c_uint,
    choose_config: unsafe extern "C" fn(EglDisplay, *const c_int, *mut EglConfig, c_int, *mut c_int) -> c_uint,
    create_context: unsafe extern "C" fn(EglDisplay, EglConfig, EglContext, *const c_int) -> EglContext,
    create_pbuffer_surface: unsafe extern "C" fn(EglDisplay, EglConfig, *const c_int) -> EglSurface,
    make_current: unsafe extern "C" fn(EglDisplay, EglSurface, EglSurface, EglContext) -> c_uint,
    destroy_context: unsafe extern "C" fn(EglDisplay, EglContext) -> c_uint,
    destroy_surface: unsafe extern "C" fn(EglDisplay, EglSurface) -> c_uint,
    get_error: unsafe extern "C" fn() -> c_int,
    gen_framebuffers: unsafe extern "C" fn(c_int, *mut c_uint),
    delete_framebuffers: unsafe extern "C" fn(c_int, *const c_uint),
    bind_framebuffer: unsafe extern "C" fn(c_uint, c_uint),
    framebuffer_texture_2d: unsafe extern "C" fn(c_uint, c_uint, c_uint, c_uint, c_int),
    check_framebuffer_status: unsafe extern "C" fn(c_uint) -> c_uint,
    pixel_storei: unsafe extern "C" fn(c_uint, c_int),
    read_pixels: unsafe extern "C" fn(c_int, c_int, c_int, c_int, c_uint, c_uint, *mut c_void),
}

impl Functions {
    fn load() -> Result<Functions, String> {
        let library = unsafe { dlopen(c"libEGL.so.1".as_ptr(), RTLD_NOW) };
        if library.is_null() {
            return Err("libEGL.so.1 cannot be opened".into());
        }
        // Of libEGL itself.
        macro_rules! egl {
            ($name:literal) => {{
                let function = unsafe { dlsym(library, $name.as_ptr()) };
                if function.is_null() {
                    return Err(format!("libEGL.so.1 has no {}", $name.to_string_lossy()));
                }
                unsafe { function_of(function) }
            }};
        }
        let get_proc_address: unsafe extern "C" fn(*const c_char) -> *mut c_void = egl!(c"eglGetProcAddress");
        // Of OpenGL ES, which EGL finds (EGL 1.5).
        macro_rules! gl {
            ($name:literal) => {{
                let function = unsafe { get_proc_address($name.as_ptr()) };
                if function.is_null() {
                    return Err(format!("EGL does not find {}", $name.to_string_lossy()));
                }
                unsafe { function_of(function) }
            }};
        }
        Ok(Functions {
            get_proc_address,
            get_platform_display: egl!(c"eglGetPlatformDisplay"),
            get_display: egl!(c"eglGetDisplay"),
            initialize: egl!(c"eglInitialize"),
            query_string: egl!(c"eglQueryString"),
            bind_api: egl!(c"eglBindAPI"),
            choose_config: egl!(c"eglChooseConfig"),
            create_context: egl!(c"eglCreateContext"),
            create_pbuffer_surface: egl!(c"eglCreatePbufferSurface"),
            make_current: egl!(c"eglMakeCurrent"),
            destroy_context: egl!(c"eglDestroyContext"),
            destroy_surface: egl!(c"eglDestroySurface"),
            get_error: egl!(c"eglGetError"),
            gen_framebuffers: gl!(c"glGenFramebuffers"),
            delete_framebuffers: gl!(c"glDeleteFramebuffers"),
            bind_framebuffer: gl!(c"glBindFramebuffer"),
            framebuffer_texture_2d: gl!(c"glFramebufferTexture2D"),
            check_framebuffer_status: gl!(c"glCheckFramebufferStatus"),
            pixel_storei: gl!(c"glPixelStorei"),
            read_pixels: gl!(c"glReadPixels"),
        })
    }

    fn has_extension(&self, display: EglDisplay, name: &str) -> bool {
        let extensions = unsafe { (self.query_string)(display, EGL_EXTENSIONS) };
        !extensions.is_null() && unsafe { CStr::from_ptr(extensions) }.to_string_lossy().split(' ').any(|extension| extension == name)
    }
}

/// The context and what it reads into.  It belongs to the thread that made
/// it: the one that renders the scene.
pub(crate) struct Readback {
    functions: Functions,
    display: EglDisplay,
    context: EglContext,
    /// For a driver whose contexts cannot be current without a surface; never drawn on.
    surface: EglSurface,
    framebuffer: c_uint,
    /// As OpenGL ES gives the frame: first row at the bottom.
    rows: Vec<u8>,
    pixels: Pixels,
}

impl Readback {
    /// Makes the context, on a display that needs no window system when the
    /// driver has one (as the library of the page does for a view without a
    /// scene).  The context is not current afterwards.
    pub(crate) fn new() -> Result<Readback, String> {
        let functions = Functions::load()?;
        let error = |what: &str| format!("{what} failed (EGL error {:#x})", unsafe { (functions.get_error)() });
        let mut display = null_mut();
        if functions.has_extension(null_mut(), "EGL_MESA_platform_surfaceless") {
            display = unsafe { (functions.get_platform_display)(EGL_PLATFORM_SURFACELESS_MESA, null_mut(), std::ptr::null()) };
        }
        if display.is_null() {
            display = unsafe { (functions.get_display)(null_mut()) };
        }
        if display.is_null() || unsafe { (functions.initialize)(display, null_mut(), null_mut()) } == 0 {
            return Err(error("eglInitialize"));
        }
        if unsafe { (functions.bind_api)(EGL_OPENGL_ES_API) } == 0 {
            return Err(error("eglBindAPI(EGL_OPENGL_ES_API)"));
        }
        #[rustfmt::skip]
        let wanted = [
            EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
            EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE,
        ];
        let (mut config, mut count) = (null_mut(), 0);
        if unsafe { (functions.choose_config)(display, wanted.as_ptr(), &mut config, 1, &mut count) } == 0 || count != 1 {
            return Err("no EGL configuration for OpenGL ES 3".into());
        }
        let version = [EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE];
        let context = unsafe { (functions.create_context)(display, config, null_mut(), version.as_ptr()) };
        if context.is_null() {
            return Err(error("eglCreateContext (OpenGL ES 3)"));
        }
        let mut surface = null_mut();
        if !functions.has_extension(display, "EGL_KHR_surfaceless_context") {
            let size = [EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE];
            surface = unsafe { (functions.create_pbuffer_surface)(display, config, size.as_ptr()) };
            if surface.is_null() {
                let error = error("eglCreatePbufferSurface");
                unsafe { (functions.destroy_context)(display, context) };
                return Err(error);
            }
        }
        let mut this =
            Readback { functions, display, context, surface, framebuffer: 0, rows: Vec::new(), pixels: Pixels { width: 0, height: 0, rgba: Vec::new() } };
        if !this.make_current() {
            return Err(format!("eglMakeCurrent failed (EGL error {:#x})", unsafe { (this.functions.get_error)() }));
        }
        unsafe { (this.functions.gen_framebuffers)(1, &mut this.framebuffer) };
        this.release();
        Ok(this)
    }

    /// What the view is made with: its frames are textures of this context.
    pub(crate) fn scene(&self) -> Scene {
        Scene::Egl { display: self.display, context: self.context }
    }

    /// The `EGLDisplay` of the context.
    pub(crate) fn display(&self) -> *mut c_void {
        self.display
    }

    /// The address of a function of EGL or OpenGL ES, or null (`eglGetProcAddress`).
    pub(crate) fn function(&self, name: &CStr) -> *const c_void {
        unsafe { (self.functions.get_proc_address)(name.as_ptr()) }
    }

    pub(crate) fn make_current(&self) -> bool {
        unsafe { (self.functions.make_current)(self.display, self.surface, self.surface, self.context) != 0 }
    }

    /// No context is current on the thread afterwards.
    pub(crate) fn release(&self) {
        unsafe { (self.functions.make_current)(self.display, null_mut(), null_mut(), null_mut()) };
    }

    /// The pixels of `frame`, first row at the top.  The context is current.
    pub(crate) fn read(&mut self, frame: Frame) -> Option<&Pixels> {
        let (width, height) = (frame.width as usize, frame.height as usize);
        if width == 0 || height == 0 {
            return None;
        }
        let functions = &self.functions;
        self.rows.resize(width * height * 4, 0);
        let complete = unsafe {
            (functions.bind_framebuffer)(GL_FRAMEBUFFER, self.framebuffer);
            (functions.framebuffer_texture_2d)(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, frame.texture.get(), 0);
            let complete = (functions.check_framebuffer_status)(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
            if complete {
                (functions.pixel_storei)(GL_PACK_ALIGNMENT, 1);
                (functions.read_pixels)(0, 0, width as c_int, height as c_int, GL_RGBA, GL_UNSIGNED_BYTE, self.rows.as_mut_ptr().cast());
            }
            // The texture is the page's again after the next frame is taken.
            (functions.framebuffer_texture_2d)(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
            (functions.bind_framebuffer)(GL_FRAMEBUFFER, 0);
            complete
        };
        if !complete {
            return None;
        }
        self.pixels.width = frame.width;
        self.pixels.height = frame.height;
        self.pixels.rgba.resize(self.rows.len(), 0);
        for (to, from) in self.pixels.rgba.chunks_exact_mut(width * 4).zip(self.rows.chunks_exact(width * 4).rev()) {
            to.copy_from_slice(from);
        }
        Some(&self.pixels)
    }
}

impl Drop for Readback {
    fn drop(&mut self) {
        // The display stays initialized: EGL has one per process, and other
        // parts of the process may use it.
        unsafe {
            if self.make_current() {
                (self.functions.delete_framebuffers)(1, &self.framebuffer);
            }
            self.release();
            (self.functions.destroy_context)(self.display, self.context);
            if !self.surface.is_null() {
                (self.functions.destroy_surface)(self.display, self.surface);
            }
        }
    }
}
