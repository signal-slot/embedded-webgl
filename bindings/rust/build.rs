//! Links libembedded-webgl.so, the C library with the runtime and V8 inside.
//!
//! EWGL_LIB_DIR names the directory that has it; without it, the build
//! directory of this repository (../../build).  EWGL_ICU_DATA names V8's ICU
//! data file (icudtl.dat) that views use when the application names none.

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=EWGL_LIB_DIR");
    println!("cargo:rerun-if-env-changed=EWGL_ICU_DATA");
    let repository = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("../..");
    let directory = std::env::var_os("EWGL_LIB_DIR").map(PathBuf::from).unwrap_or_else(|| repository.join("build"));
    let directory = directory.canonicalize().unwrap_or(directory);
    if !directory.join("libembedded-webgl.so").exists() {
        panic!(
            "libembedded-webgl.so is not in {}: build the repository with CMake first (README.md), or set EWGL_LIB_DIR",
            directory.display()
        );
    }
    println!("cargo:rerun-if-changed={}", directory.join("libembedded-webgl.so").display());
    println!("cargo:rustc-link-search=native={}", directory.display());
    println!("cargo:rustc-link-lib=dylib=embedded-webgl");
    // For this package's own examples.  An application says where
    // the library is at run time itself (rpath, LD_LIBRARY_PATH).
    println!("cargo:rustc-link-arg-examples=-Wl,-rpath,{}", directory.display());
    // For the build scripts of applications: DEP_EMBEDDED_WEBGL_LIB_DIR, and
    // DEP_EMBEDDED_WEBGL_SLINT_DIR with webgl.slint (src/slint.rs).
    println!("cargo:lib_dir={}", directory.display());
    println!("cargo:slint_dir={}", repository.join("bindings/rust/slint").canonicalize().unwrap().display());

    let icu = std::env::var_os("EWGL_ICU_DATA").map(PathBuf::from).or_else(|| {
        ["shared-pc", "mono-pc"]
            .iter()
            .map(|build| repository.join("third_party/v8-build/v8/out").join(build).join("icudtl.dat"))
            .find(|file| file.exists())
    });
    let icu = icu.and_then(|file| file.canonicalize().ok()).map(|file| file.display().to_string()).unwrap_or_default();
    println!("cargo:rustc-env=EWGL_DEFAULT_ICU_DATA={icu}");
}
