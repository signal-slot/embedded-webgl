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

### A page from its HTML document

`view.load_page(address)` loads a document as a browser does: `http:`,
`https:`, `file:` or `data:`, or an address relative to `base_url`. The
document becomes the page's document, `location` its address, and its
scripts run by the rules of HTML (classic, `defer`, `async`, modules, import
maps). Scripts and modules given before `load_page` run first; those given
after it run when the page's `load` event was dispatched. A view loads one
page. `docs/compatibility.md` 4.5 (Japanese) lists what is left out:
`document.write`, style sheets, `<iframe>`, forms and history among them.

```rust
view.load_page("https://example.org/page.html");
```

### Pointer lock

A page may lock the pointer (`element.requestPointerLock()`), as a game does
that turns its camera with the mouse.

- `WebGLView` hides the mouse cursor while the page has the pointer.
- The page gets `movementX` and `movementY` from the positions Slint
  reports, at the place where the lock began.
- Escape, the loss of the focus, and `view.pointer_lock_lost()` end the
  lock. `view.on_pointer_lock(...)` tells the application of both changes.

What is missing: Slint has no way to keep the pointer inside the window
(a pointer grab or a warp), and none to get the motion of the mouse without
a position. So the motion stops when the hidden pointer reaches an edge of
the view, and the pointer can leave the window. A page that needs endless
turning works only as far as the pointer can move.

With the plain `View` (no Slint), the application does this itself:
`Callbacks::on_pointer_lock` says when to hide the pointer, and
`View::mouse_motion` takes the motion from a toolkit that has it.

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
- Not there yet in this adapter: the store of HTTP responses on disk,
  image decoding (textures from PNG or JPEG files) and Canvas 2D. Modules and
  `data:` and `blob:` addresses work.
- Touch input arrives as mouse input.
