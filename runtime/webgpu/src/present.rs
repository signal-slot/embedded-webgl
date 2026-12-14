// A finished frame goes to the surface without passing through memory.
//
// The surface shows OpenGL ES textures: bottom row first, premultiplied.
// The texture of a canvas has its top row first, as WebGPU has it.  So a
// frame is drawn once more, upside down, into the surface's texture, with
// glBlitFramebuffer() in the OpenGL ES context of the page (egl.rs), which
// shares its textures with the surface.  What that blit reads from:
//
//   OpenGL ES device   the texture of the canvas itself: wgpu draws in the
//                      same context.
//   Vulkan device      an image that Vulkan and OpenGL ES both use
//                      (share.rs).  wgpu copies the canvas into it first.
//
// The surface must not show the frame before the GPU has drawn it.  It gets
// a sync object, made after the blit, and waits for that; nothing here
// waits for the GPU.
//
// When this cannot be done (no context that shares with the surface, a
// driver without the extensions, a format that cannot cross), present()
// answers None, once with a line on stderr, and the caller copies the frame
// through memory (pixels.rs, read_texture()).

use crate::desc::Id;
use crate::egl::GlContext;
use crate::{Context, Object, get};
use glow::HasContext as _;
use std::ffi::c_void;
use std::num::NonZeroU32;
use std::rc::Rc;

/// What present() answers (ewgl_webgpu.h, ewgpu_frame).
#[repr(C)]
pub struct Frame {
    /// The texture that holds the frame: the target, or one of the presenter's own.
    pub texture: u32,
    /// A GLsync: signaled when the GPU has drawn the frame.  The surface deletes it.
    pub sync: *mut c_void,
    /// How the frame got there, for the statistics.  A static C string.
    pub how: *const std::ffi::c_char,
}

/// Gives the texture of the surface that the frame is drawn into (`width`
/// x `height`, with alpha or without), or 0: the surface has none to give
/// (ewgl_webgpu.h, ewgpu_target_function).
pub type TargetFunction = unsafe extern "C" fn(user: *mut c_void, width: i32, height: i32, alpha: bool) -> u32;

/// What the blit of a frame reads from.
pub(crate) enum Source {
    Texture(glow::Texture),
    Renderbuffer(glow::Renderbuffer),
}

/// The presenter's own OpenGL ES objects, in the context of the page.
pub(crate) struct Presenter {
    gl: glow::Context,
    read: glow::Framebuffer,
    draw: glow::Framebuffer,
    /// For a surface that gives no texture: one of our own, with its size and whether it has alpha.
    own: Option<(glow::Texture, i32, i32, bool)>,
    /// The size, format and alpha of the frames that were seen to arrive without an OpenGL error.
    checked: Option<(i32, i32, wgpu::TextureFormat, bool)>,
    /// Frames cannot go this way; said once.
    failed: bool,
    pub(crate) vulkan: crate::share::Pool,
}

impl Presenter {
    /// With the context current.
    fn new(context: &GlContext) -> Result<Presenter, String> {
        // SAFETY: the context is current, and the addresses are its driver's.
        let gl = unsafe { glow::Context::from_loader_function(|name| context.function(name)) };
        // SAFETY: the context is current.
        let (read, draw) = unsafe { (gl.create_framebuffer()?, gl.create_framebuffer()?) };
        Ok(Presenter { gl, read, draw, own: None, checked: None, failed: false, vulkan: crate::share::Pool::default() })
    }

    /// With the context current: deletes the objects.
    pub(crate) fn release(&mut self) {
        // SAFETY: the context is current; the objects are ours.
        unsafe {
            self.gl.delete_framebuffer(self.read);
            self.gl.delete_framebuffer(self.draw);
            if let Some((texture, ..)) = self.own.take() {
                self.gl.delete_texture(texture);
            }
            self.vulkan.release(&self.gl);
        }
    }

    /// The OpenGL ES functions, and the images that a Vulkan device shares with them.
    pub(crate) fn parts(&mut self) -> (&glow::Context, &mut crate::share::Pool) {
        (&self.gl, &mut self.vulkan)
    }

    fn fail(&mut self, why: &str) {
        if !self.failed {
            eprintln!("ewgl: webgpu: frames are copied through memory: {why}");
        }
        self.failed = true;
    }

    /// The texture of our own that frames go to when the surface gives none.
    fn own_target(&mut self, width: i32, height: i32, alpha: bool) -> Result<glow::Texture, String> {
        if let Some((texture, w, h, a)) = self.own {
            if (w, h, a) == (width, height, alpha) {
                return Ok(texture);
            }
            // SAFETY: the context is current.
            unsafe { self.gl.delete_texture(texture) };
            self.own = None;
        }
        let gl = &self.gl;
        // SAFETY: the context is current.  The binding of unit 0 is put back to none, where wgpu leaves it.
        let texture = unsafe {
            let texture = gl.create_texture()?;
            gl.bind_texture(glow::TEXTURE_2D, Some(texture));
            gl.tex_storage_2d(glow::TEXTURE_2D, 1, if alpha { glow::RGBA8 } else { glow::RGB8 }, width, height);
            for (name, value) in [
                (glow::TEXTURE_MIN_FILTER, glow::LINEAR),
                (glow::TEXTURE_MAG_FILTER, glow::LINEAR),
                (glow::TEXTURE_WRAP_S, glow::CLAMP_TO_EDGE),
                (glow::TEXTURE_WRAP_T, glow::CLAMP_TO_EDGE),
            ] {
                gl.tex_parameter_i32(glow::TEXTURE_2D, name, value as i32);
            }
            gl.bind_texture(glow::TEXTURE_2D, None);
            texture
        };
        self.own = Some((texture, width, height, alpha));
        Ok(texture)
    }

    /// With the context current: draws `source` upside down into the
    /// surface's texture and makes the sync object of the frame.
    #[allow(clippy::too_many_arguments)]
    fn blit(
        &mut self, source: Source, size: (i32, i32), format: wgpu::TextureFormat, opaque: bool, target: TargetFunction, user: *mut c_void, how: &'static std::ffi::CStr,
    ) -> Result<Frame, String> {
        let (width, height) = size;
        // An opaque canvas goes into a texture without alpha: it reads as 1 there.
        let alpha = !opaque;
        // SAFETY: the caller of ewgpu_present() keeps the function and its argument valid during the call.
        let given = unsafe { target(user, width, height, alpha) };
        let texture = match NonZeroU32::new(given) {
            Some(name) => glow::NativeTexture(name),
            None => self.own_target(width, height, alpha)?,
        };
        let gl = &self.gl;
        let first = self.checked != Some((width, height, format, alpha));
        // SAFETY: the context is current.  What is changed here (the bound
        // framebuffers, the scissor test) wgpu sets again before it draws
        // (wgpu-hal, gles/queue.rs, reset_state()).
        let sync = unsafe {
            if first {
                // Errors of before are not this frame's.
                while gl.get_error() != glow::NO_ERROR {}
            }
            gl.bind_framebuffer(glow::READ_FRAMEBUFFER, Some(self.read));
            match source {
                Source::Texture(raw) => gl.framebuffer_texture_2d(glow::READ_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, Some(raw), 0),
                Source::Renderbuffer(raw) => gl.framebuffer_renderbuffer(glow::READ_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::RENDERBUFFER, Some(raw)),
            }
            gl.bind_framebuffer(glow::DRAW_FRAMEBUFFER, Some(self.draw));
            gl.framebuffer_texture_2d(glow::DRAW_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, Some(texture), 0);
            gl.disable(glow::SCISSOR_TEST);
            let complete = !first
                || (gl.check_framebuffer_status(glow::READ_FRAMEBUFFER) == glow::FRAMEBUFFER_COMPLETE
                    && gl.check_framebuffer_status(glow::DRAW_FRAMEBUFFER) == glow::FRAMEBUFFER_COMPLETE);
            if complete {
                gl.blit_framebuffer(0, 0, width, height, 0, height, width, 0, glow::COLOR_BUFFER_BIT, glow::NEAREST);
            }
            // The framebuffers keep nothing alive.
            gl.framebuffer_texture_2d(glow::DRAW_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, None, 0);
            match source {
                Source::Texture(_) => gl.framebuffer_texture_2d(glow::READ_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, None, 0),
                Source::Renderbuffer(_) => gl.framebuffer_renderbuffer(glow::READ_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::RENDERBUFFER, None),
            }
            gl.bind_framebuffer(glow::FRAMEBUFFER, None);
            if first {
                let error = gl.get_error();
                if !complete || error != glow::NO_ERROR {
                    return Err(format!("the driver cannot draw a {format:?} frame into the surface's texture (OpenGL error 0x{error:04x})"));
                }
            }
            let sync = gl.fence_sync(glow::SYNC_GPU_COMMANDS_COMPLETE, 0)?;
            // The surface waits for the sync in another context, which sees it only after a flush.
            gl.flush();
            sync
        };
        self.checked = Some((width, height, format, alpha));
        Ok(Frame { texture: texture.0.get(), sync: sync.0 as *mut c_void, how: how.as_ptr() })
    }
}

impl Context {
    /// Shows what the texture of a canvas holds: see the head of this file.
    /// None: the caller has to copy the frame through memory.
    pub(crate) fn present(&mut self, device_id: Id, texture_id: Id, opaque: bool, target: TargetFunction, user: *mut c_void) -> Option<Frame> {
        if self.presenter.as_ref().is_some_and(|presenter| presenter.failed) {
            return None;
        }
        let texture = get!(self, Texture, texture_id).ok()?.clone();
        let Some(Object::Device(state)) = self.objects.get(&device_id) else {
            return None;
        };
        let (device, queue, backend) = (state.device.clone(), state.queue.clone(), state.backend);
        if !matches!(texture.format(), wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba16Float) {
            return None;
        }
        let size = (i32::try_from(texture.width()).ok()?, i32::try_from(texture.height()).ok()?);

        let context: Rc<GlContext> = self.gl()?.context.clone();
        let _current = context.enter();
        if self.presenter.is_none() {
            // Only once: a presenter that failed stays, and says so.
            let mut presenter = Presenter::new(&context).ok()?;
            if !context.shared {
                presenter.fail("the surface has no EGL context to share textures with");
            }
            // For tests and for measuring: the way that every machine has.
            if std::env::var("EWGL_WEBGPU_PRESENT").is_ok_and(|value| value == "copy") {
                presenter.fail("EWGL_WEBGPU_PRESENT=copy");
            }
            self.presenter = Some(presenter);
        }
        let presenter = self.presenter.as_mut()?;
        if presenter.failed {
            return None;
        }

        let result = match backend {
            wgpu::Backend::Gl => {
                // SAFETY: the texture is one of wgpu's OpenGL backend; it is only read here, in its context.
                let source = match unsafe { texture.as_hal::<wgpu::hal::api::Gles>() }.as_deref().map(|texture| texture.inner.clone()) {
                    Some(wgpu::hal::gles::TextureInner::Texture { raw, target: glow::TEXTURE_2D }) => Ok(Source::Texture(raw)),
                    Some(wgpu::hal::gles::TextureInner::Renderbuffer { raw }) => Ok(Source::Renderbuffer(raw)),
                    _ => Err("the texture of the canvas is not a 2D texture of OpenGL ES".to_string()),
                };
                source.and_then(|source| presenter.blit(source, size, texture.format(), opaque, target, user, c"drawn into the surface's texture"))
            }
            wgpu::Backend::Vulkan => match crate::share::copy(presenter, &context, &device, &queue, &texture) {
                Ok(Some(source)) => {
                    let frame = presenter.blit(source, size, texture.format(), opaque, target, user, c"through an image shared by Vulkan and OpenGL ES");
                    let (gl, pool) = presenter.parts();
                    pool.read(gl);
                    frame
                }
                // Not this frame (the device is lost); nothing is wrong with the way.
                Ok(None) => return None,
                Err(why) => Err(why),
            },
            _ => Err("the backend has no way to the surface".to_string()),
        };
        match result {
            Ok(frame) => Some(frame),
            Err(why) => {
                presenter.fail(&why);
                None
            }
        }
    }
}
