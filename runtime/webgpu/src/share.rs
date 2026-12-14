// Stub, filled in next.
use crate::egl::GlContext;
use crate::present::{Presenter, Source};

#[derive(Default)]
pub(crate) struct Pool;

impl Pool {
    pub(crate) fn release(&mut self, _gl: &glow::Context) {}
}

pub(crate) fn copy(_presenter: &mut Presenter, _context: &GlContext, _device: &wgpu::Device, _queue: &wgpu::Queue, _texture: &wgpu::Texture) -> Result<Source, String> {
    Err("Vulkan frames are not shared with OpenGL ES yet".into())
}
