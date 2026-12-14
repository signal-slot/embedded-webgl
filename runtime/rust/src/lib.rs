// The one Rust library of the runtime (see Cargo.toml).  It has no code of
// its own: the C interfaces are in the crates it joins.
//
//   ewgl_graphics   ewgfx_* (platform/native/graphics/ewgl_graphics.h)
//   ewgl_webgpu     ewgpu_* (webgpu/ewgl_webgpu.h)

pub use ewgl_graphics::*;
pub use ewgl_webgpu::*;
