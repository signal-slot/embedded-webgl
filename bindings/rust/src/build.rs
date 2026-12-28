//! For the build script of an application (feature `build`, in
//! `[build-dependencies]`).
//!
//! ```toml
//! [dependencies]
//! embedded-webgl = "0.1"
//!
//! [build-dependencies]
//! embedded-webgl = { version = "0.1", default-features = false, features = ["build"] }
//! ```
//!
//! ```no_run
//! // build.rs
//! fn main() {
//!     embedded_webgl::build::compile("ui/app.slint");
//! }
//! ```

use std::path::{Path, PathBuf};

/// Compiles the application's `.slint` file, as `slint_build::compile` does,
/// with `@embedded-webgl/webgl.slint` known to it.  It also makes the
/// application's programs find `libembedded-webgl.so` where the build put it
/// and beside themselves (see [`link`]).
///
/// It ends the build script with a message when the file does not compile.
pub fn compile(file: impl AsRef<Path>) {
    compile_with_config(file, slint_build::CompilerConfiguration::new());
}

/// [`compile`] with the application's own settings of the Slint compiler.
/// The library path `embedded-webgl` is added to them.
pub fn compile_with_config(file: impl AsRef<Path>, config: slint_build::CompilerConfiguration) {
    let config = config.with_library_paths([("embedded-webgl".to_string(), slint_directory())].into());
    if let Err(error) = slint_build::compile_with_config(file, config) {
        eprintln!("{error}");
        std::process::exit(1);
    }
    link();
}

/// The directory of `webgl.slint`: the library path `embedded-webgl` for an
/// application that calls `slint_build` itself.
pub fn slint_directory() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("slint")
}

/// Makes the application's programs look for `libembedded-webgl.so` in two
/// places: beside the program (`$ORIGIN`, for a program that is copied to
/// another machine with the library next to it) and where the build put it
/// (so that the program runs from the build directory as it is).
///
/// [`compile`] calls it.  An application without a `.slint` file calls it
/// from its build script.
pub fn link() {
    println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN");
    // Set by cargo because the application depends on this crate with the
    // library in it (the `links` key).
    println!("cargo:rerun-if-env-changed=DEP_EMBEDDED_WEBGL_LIB_DIR");
    if let Ok(directory) = std::env::var("DEP_EMBEDDED_WEBGL_LIB_DIR") {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{directory}");
    }
}

/// Where the build has `libembedded-webgl.so` and `icudtl.dat`: the two
/// files to copy beside a program that goes to another machine.  `None`
/// when the application does not depend on this crate's runtime.
pub fn library_directory() -> Option<PathBuf> {
    std::env::var_os("DEP_EMBEDDED_WEBGL_LIB_DIR").map(PathBuf::from)
}
