// The one Rust library of the runtime (see Cargo.toml).  It has no code of
// its own: the C interfaces are in the crates it joins.
//
//   ewgl_graphics   ewgfx_* (platform/native/graphics/ewgl_graphics.h)
//   ewgl_webgpu     ewgpu_* (webgpu/ewgl_webgpu.h)
//   ewgl_webaudio   ewa_* (webaudio/ewgl_webaudio.h)

pub use ewgl_graphics::*;
// By name: the crate has types with the names of types of ewgl_webgpu (Span, Reply).
pub use ewgl_webaudio::{ewa_call, ewa_context_free, ewa_context_new, ewa_names, ewa_render};
pub use ewgl_webgpu::*;
