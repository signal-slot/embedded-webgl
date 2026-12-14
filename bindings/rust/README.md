# embedded-webgl for Rust and Slint

A page with WebGL 2 inside a Rust application, without a browser: three.js,
MapLibre GL JS and other libraries run unchanged. The page draws into OpenGL
textures. The Slint scene shows them as an image, with Slint items under and
over it. The frames are not copied.

## Build

1. Build the repository with CMake (see the README at the top). This makes
   `build/libembedded-webgl.so`. It needs the `shared-pc` build of V8
   (`tools/build-v8.sh <version> shared-pc`).
2. Build the crate: `cargo build` in this directory.

The build script looks for the library in `../../build`. Set `EWGL_LIB_DIR`
to use another directory. At run time the application must find the library
too (`LD_LIBRARY_PATH` or an rpath).

## Use it in a Slint application

In the `.slint` file:

```slint
import { WebGLView, WebGL } from "@embedded-webgl/webgl.slint";
export { WebGL }

export component App inherits Window {
    WebGLView { }
}
```

In `build.rs`, tell slint-build where `@embedded-webgl` is:

```rust
let library = std::path::PathBuf::from(std::env::var("DEP_EMBEDDED_WEBGL_SLINT_DIR").unwrap());
let config = slint_build::CompilerConfiguration::new()
    .with_library_paths([("embedded-webgl".to_string(), library)].into());
slint_build::compile_with_config("ui/app.slint", config).unwrap();
```

In Rust:

```rust
let app = App::new()?;
let view = embedded_webgl::slint_view!(app, WebGL, embedded_webgl::Options {
    base_url: Some(embedded_webgl::directory_url("web")),
    import_map: Some(r#"{"imports": {"three": "./three.module.js"}}"#.into()),
    ..Default::default()
})?;
view.import_module("./main.mjs");
view.on_message(|json| println!("the page says {json}"));
app.run()?;
```

`WebGLView` sends mouse, wheel and key input to the page and tells it its
size. The page and the application talk with messages:

| Direction | Page | Application |
|---|---|---|
| page to application | `embedder.postMessage(value)` | `view.on_message(...)` gets JSON text |
| application to page | `addEventListener('message', e => e.data)` | `view.post_message(json)` |

## Example

```sh
tools/fetch-three.sh            # once, at the top of the repository
cd bindings/rust
cargo run --example three
```

## Limits

- The Slint renderer must draw with OpenGL ES on EGL: FemtoVG or Skia's
  OpenGL renderer, on Wayland or linuxkms. Tested with winit + FemtoVG on
  Wayland only.
- One `WebGLView` per window. The view uses the window's rendering
  notifier; an application that needs the notifier too sets its own with
  `WebGlView::set_rendering_notifier`.
- Pointer events go to the canvas the page draws on with WebGL. The runtime
  has no HTML layout.
- Not there yet in this adapter: network requests (`fetch` of `http:`),
  image decoding (textures from PNG or JPEG files) and Canvas 2D. Modules and
  `data:` and `blob:` addresses work.
- Touch input arrives as mouse input.
