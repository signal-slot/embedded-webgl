//! embedded-webgl: a page with WebGL 2 inside a Rust application, without a
//! browser.  The page is a JavaScript engine (V8) with the Web APIs that
//! libraries such as three.js use; it draws into OpenGL textures that the
//! application's own scene shows.
//!
//! [`View`] is the page, for any toolkit.  [`slint::WebGlView`] (feature
//! `slint`, on by default) connects one to a Slint window.
//!
//! The library with the runtime and V8 inside (`libembedded-webgl.so`) comes
//! with the crate: the build script downloads the one for the target.  See
//! the README for what an application's `Cargo.toml` and `build.rs` hold.

#[cfg(feature = "runtime")]
pub mod sys;
#[cfg(feature = "runtime")]
mod view;
#[cfg(feature = "runtime")]
pub use view::*;

#[cfg(feature = "slint")]
mod readback;
#[cfg(feature = "slint")]
pub mod slint;

#[cfg(feature = "build")]
pub mod build;
