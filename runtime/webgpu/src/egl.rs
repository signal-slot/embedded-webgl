// The OpenGL ES context of a page's WebGPU.
//
// wgpu's OpenGL backend can make a context itself, but that one is of no
// use here:
//
//   - Where EGL offers desktop OpenGL, wgpu asks for an OpenGL 3.3 context.
//     The NVIDIA driver gives exactly 3.3, which has no compute shaders,
//     and no device can be made.  Mesa gives a core profile, where wgpu
//     does not find the float render targets.  (docs/webgpu.md, "The
//     OpenGL ES context".)
//   - It shares nothing with the surface, so a frame has to be read back.
//
// So the runtime makes the context: OpenGL ES 3, in the share group of the
// surface's textures when the surface has one (`Share`), alone otherwise.
// wgpu gets it as a context from outside (gles::Adapter::new_external) and
// never touches EGL.
//
// Rules:
// - The context belongs to the thread of the page.  It is current there
//   only inside `enter()` ... drop of the guard; the guard puts back what
//   was current before, so an application that keeps a context of its own
//   current on that thread still has it after every call.
// - Everything of wgpu that was made with this context is used and dropped
//   inside a guard.

use khronos_egl as egl;
use std::ffi::c_void;
use std::rc::Rc;
use std::sync::{Arc, OnceLock};

type Egl = egl::DynamicInstance<egl::EGL1_4>;

const PLATFORM_SURFACELESS_MESA: egl::Enum = 0x31DD;

/// What a surface gives so that a context can share its textures: the EGL
/// display, a context of the share group, and the configuration of that
/// context (null: it was made without one, EGL_KHR_no_config_context).
/// All null: there is nothing to share with.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Share {
    pub display: *mut c_void,
    pub context: *mut c_void,
    pub config: *mut c_void,
}

/// libEGL, loaded once for the process.  None when the system has none.
fn library() -> Option<Arc<Egl>> {
    static LIBRARY: OnceLock<Option<Arc<Egl>>> = OnceLock::new();
    LIBRARY
        .get_or_init(|| {
            // SAFETY: libEGL is the system's EGL library; loading it runs its initializers.
            unsafe { Egl::load_required() }.ok().map(Arc::new)
        })
        .clone()
}

fn has_extension(list: &str, name: &str) -> bool {
    list.split_ascii_whitespace().any(|extension| extension == name)
}

pub struct GlContext {
    egl: Arc<Egl>,
    display: egl::Display,
    context: egl::Context,
    /// Where a context cannot be current without a surface: a small one that is never drawn on.
    pbuffer: Option<egl::Surface>,
    /// Whether the context is in the share group of the surface.
    pub shared: bool,
}

impl GlContext {
    /// A new OpenGL ES 3 context, not current.  With `share`, in that share
    /// group; without, on a display that needs no window system.
    pub fn new(share: Option<Share>) -> Result<GlContext, String> {
        let egl = library().ok_or("libEGL cannot be loaded")?;
        let (display, share_context, share_config) = match share {
            // SAFETY: the surface's promise: the handles are valid and outlive this context.
            Some(share) => unsafe {
                (egl::Display::from_ptr(share.display), Some(egl::Context::from_ptr(share.context)), Some(egl::Config::from_ptr(share.config)))
            },
            None => (Self::own_display(&egl)?, None, None),
        };
        let extensions = egl.query_string(Some(display), egl::EXTENSIONS).map(|list| list.to_string_lossy().into_owned()).unwrap_or_default();

        // A context shares with one of the same configuration.
        let config = match share_config {
            Some(config) => config,
            None => {
                let wanted = [
                    egl::RENDERABLE_TYPE, egl::OPENGL_ES3_BIT, egl::SURFACE_TYPE, egl::PBUFFER_BIT,
                    egl::RED_SIZE, 8, egl::GREEN_SIZE, 8, egl::BLUE_SIZE, 8, egl::ALPHA_SIZE, 8, egl::NONE,
                ];
                egl.choose_first_config(display, &wanted).ok().flatten().ok_or("no EGL configuration for OpenGL ES 3")?
            }
        };

        // The client API that eglCreateContext() makes a context for is a
        // state of the thread; an application's choice is put back.
        let api = egl.query_api();
        egl.bind_api(egl::OPENGL_ES_API).map_err(|error| format!("eglBindAPI(EGL_OPENGL_ES_API) failed: {error}"))?;
        // The newest version first: WebGPU needs compute shaders (OpenGL ES
        // 3.1), and a driver may give exactly the version that was asked for.
        let mut made = Err(egl::Error::BadMatch);
        for minor in [2, 1, 0] {
            let attributes = [egl::CONTEXT_MAJOR_VERSION, 3, egl::CONTEXT_MINOR_VERSION, minor, egl::NONE];
            made = egl.create_context(display, config, share_context, &attributes);
            if made.is_ok() {
                break;
            }
        }
        let _ = egl.bind_api(api);
        let context = made.map_err(|error| format!("eglCreateContext (OpenGL ES 3) failed: {error}"))?;

        let pbuffer = if has_extension(&extensions, "EGL_KHR_surfaceless_context") {
            None
        } else {
            let made = if config.as_ptr().is_null() {
                Err("the EGL context cannot be current without a surface, and has no configuration to make one with".to_string())
            } else {
                egl.create_pbuffer_surface(display, config, &[egl::WIDTH, 1, egl::HEIGHT, 1, egl::NONE])
                    .map_err(|error| format!("eglCreatePbufferSurface failed: {error}"))
            };
            match made {
                Ok(surface) => Some(surface),
                Err(message) => {
                    let _ = egl.destroy_context(display, context);
                    return Err(message);
                }
            }
        };
        Ok(GlContext { egl, display, context, pbuffer, shared: share.is_some() })
    }

    /// A display that needs no window system where the driver has one, as
    /// the surfaces of the runtime choose it.  It stays initialized: others
    /// in the process may use the same one, and EGL counts no references.
    fn own_display(egl: &Arc<Egl>) -> Result<egl::Display, String> {
        let client = egl.query_string(None, egl::EXTENSIONS).map(|list| list.to_string_lossy().into_owned()).unwrap_or_default();
        let mut display = None;
        if has_extension(&client, "EGL_MESA_platform_surfaceless")
            && let Some(egl15) = egl.upcast::<egl::EGL1_5>()
        {
            // SAFETY: the surfaceless platform takes no native display.
            display = unsafe { egl15.get_platform_display(PLATFORM_SURFACELESS_MESA, egl::DEFAULT_DISPLAY, &[egl::ATTRIB_NONE]) }.ok();
        }
        // SAFETY: the default display.
        let display = display.or_else(|| unsafe { egl.get_display(egl::DEFAULT_DISPLAY) }).ok_or("no EGL display")?;
        egl.initialize(display).map_err(|error| format!("eglInitialize failed: {error}"))?;
        Ok(display)
    }

    /// The EGL display of the context.
    pub fn display(&self) -> *mut c_void {
        self.display.as_ptr()
    }

    /// The address of an OpenGL ES or EGL function, or null.
    pub fn function(&self, name: &str) -> *const c_void {
        self.egl.get_proc_address(name).map_or(std::ptr::null(), |function| function as *const c_void)
    }

    /// The extensions of the display.
    pub fn display_extensions(&self) -> String {
        self.egl.query_string(Some(self.display), egl::EXTENSIONS).map(|list| list.to_string_lossy().into_owned()).unwrap_or_default()
    }

    /// Makes the context current on this thread while the guard lives.
    /// Guards may nest.
    ///
    /// When another context was current, it is current again after the
    /// guard.  When none was, this context stays current: a page makes
    /// thousands of calls for one frame, and eglMakeCurrent twice for each of
    /// them took most of the frame's time (measured: docs/webgpu.md).
    /// Nobody relies on "no context" there: code that needs a context makes
    /// its own current.
    pub fn enter(self: &Rc<Self>) -> Current {
        let egl = &self.egl;
        let before = egl.get_current_context();
        if before == Some(self.context) {
            return Current { gl: self.clone(), before: None };
        }
        let before = Before {
            display: egl.get_current_display(),
            draw: egl.get_current_surface(egl::DRAW),
            read: egl.get_current_surface(egl::READ),
            context: before,
        };
        if let Err(error) = egl.make_current(self.display, self.pbuffer, self.pbuffer, Some(self.context)) {
            // wgpu then calls OpenGL ES without a context, which does nothing.
            eprintln!("ewgl: webgpu: eglMakeCurrent failed: {error}");
        }
        // Without a context before there is nothing to go back to.
        Current { gl: self.clone(), before: before.context.is_some().then_some(before) }
    }
}

impl Drop for GlContext {
    fn drop(&mut self) {
        // Every guard is gone, but the context may have stayed current (enter()).
        if self.egl.get_current_context() == Some(self.context) {
            let _ = self.egl.make_current(self.display, None, None, None);
        }
        let _ = self.egl.destroy_context(self.display, self.context);
        if let Some(pbuffer) = self.pbuffer {
            let _ = self.egl.destroy_surface(self.display, pbuffer);
        }
    }
}

struct Before {
    display: Option<egl::Display>,
    draw: Option<egl::Surface>,
    read: Option<egl::Surface>,
    context: Option<egl::Context>,
}

/// The context is current while this lives (GlContext::enter()).
pub struct Current {
    gl: Rc<GlContext>,
    /// The other context that was current before; None when this context was
    /// current already, or when no context was.
    before: Option<Before>,
}

impl Drop for Current {
    fn drop(&mut self) {
        let Some(before) = self.before.take() else {
            return;
        };
        let egl = &self.gl.egl;
        let result = match (before.display, before.context) {
            (Some(display), Some(context)) => egl.make_current(display, before.draw, before.read, Some(context)),
            // A context without a display cannot be: enter() keeps `before` only with a context.
            _ => egl.make_current(self.gl.display, None, None, None),
        };
        if let Err(error) = result {
            eprintln!("ewgl: webgpu: eglMakeCurrent (back to the context before) failed: {error}");
        }
    }
}
