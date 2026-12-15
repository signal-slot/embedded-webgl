//! Compiles ui/app.slint.  The fonts go into the image as bitmaps of the
//! sizes the file uses: without std Slint has no font engine.

fn main() {
    let app = std::env::var("APP_SLINT").expect("APP_SLINT: the .slint file (CMakeLists.txt gives it)");
    let library = std::env::var("EWGL_SLINT_DIR").expect("EWGL_SLINT_DIR: the directory of webgl.slint");
    println!("cargo:rerun-if-env-changed=APP_SLINT");
    println!("cargo:rerun-if-env-changed=EWGL_SLINT_DIR");
    let config = slint_build::CompilerConfiguration::new()
        .with_library_paths([("embedded-webgl".to_string(), library.into())].into())
        .embed_resources(slint_build::EmbedResourcesKind::EmbedForSoftwareRenderer);
    slint_build::compile_with_config(app, config).unwrap();
}
