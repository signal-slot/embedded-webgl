# embedded-webgl for Rust and Slint

A page with WebGL 2 inside a Rust application, without a browser: three.js,
MapLibre GL JS and other libraries run unchanged. The page draws into OpenGL
textures. The Slint scene shows them as an image, with Slint items under and
over it. The frames are not copied.

**Status: early.**  The project is between a proof of concept and a first
usable version.  The interface is small and may change between versions.

## Use it in a Slint application

`Cargo.toml`:

```toml
[dependencies]
embedded-webgl = "0.1"
slint = "1.19"

[build-dependencies]
embedded-webgl = { version = "0.1", default-features = false, features = ["build"] }
```

`build.rs`:

```rust
fn main() {
    embedded_webgl::build::compile("ui/app.slint");
}
```

`ui/app.slint`:

```slint
import { WebGLView, WebGL } from "@embedded-webgl/webgl.slint";
export { WebGL }

export component App inherits Window {
    WebGLView { }
}
```

That is all the set-up.  The build gets the library with the runtime and V8
inside (`libembedded-webgl.so`) for your target by itself, and `cargo run`
finds it.  You do not build V8.

`embedded_webgl::build::compile` is `slint_build::compile` with
`@embedded-webgl` known to the Slint compiler.  An application that calls
`slint_build` itself gives it the library path
`embedded_webgl::build::slint_directory()` and calls
`embedded_webgl::build::link()`.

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

`WebGLView` sends mouse, touch, wheel and key input to the page and tells it its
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

## Where the library comes from

The build script of the crate takes the first of these:

1. `EWGL_LIB_DIR`: a directory with your own build of
   `libembedded-webgl.so` (the README at the top of the repository says how
   to build it).
2. The crate inside its repository, when the repository is built with CMake:
   the directory `build` of the repository.
3. The library made for the crate's version and your target.  The build
   script downloads its archive from the release on GitHub and checks its
   SHA-256 against the list in the crate (`prebuilt.sha256`).
   `EWGL_PREBUILT_ARCHIVE` names the archive as a file, for a build without
   a network.  `EWGL_PREBUILT_URL` names another place to download from.

`prebuilt.sha256` names the targets that a version has a library for.  For
another target, build the library yourself and set `EWGL_LIB_DIR`.

### A build without a network

The build script uses the network only for the download in step 3, and only
when the library is not in the build directory yet.  Where a build must not
use the network (a package build, a closed build machine), download the
archive once and set `EWGL_PREBUILT_ARCHIVE` to the file, or set
`EWGL_LIB_DIR` to your own build.  The SHA-256 is checked in both download
cases.  On docs.rs the build script does nothing.

### What the library needs where it runs

The library in the archive is built against Debian 11 with its C++ library
inside (`tools/build-dist.sh` in the repository makes it, from the sources
there).  It needs:

- Linux with glibc 2.31 or later, on x86-64 or 64-bit Arm;
- EGL with OpenGL ES 3 (`libEGL.so.1`);
- for pages over HTTP, libcurl 7.68 or later (`libcurl.so.4` or
  `libcurl-gnutls.so.4`), loaded when the first request is made.
- for text in Canvas 2D, font files where the system keeps them
  (`/usr/share/fonts`, `/usr/local/share/fonts`, `~/.fonts`,
  `~/.local/share/fonts`).
  Without any font the text is not drawn.

## A program on another machine

Copy three files into one directory: the program, `libembedded-webgl.so.0`
and `icudtl.dat` (V8's data for `Intl`).  The last two are in the directory
that `embedded_webgl::build::library_directory()` returns in your build
script; the licences of what the library contains are there too, in
`LICENSES`.  The program looks for the library beside itself, and the
library looks for `icudtl.dat` beside itself.

## Example

In the repository:

```sh
tools/fetch-three.sh            # once, at the top of the repository
cd bindings/rust
cargo run --example three
```

## Limits

- The Slint renderer must draw with OpenGL ES on EGL: FemtoVG or Skia's
  OpenGL renderer, on Wayland or linuxkms. Tested with winit + FemtoVG on
  Wayland and with linuxkms + FemtoVG.
  With another renderer (wgpu on Vulkan, which Slint's `ShaderEffect`
  needs) the view works when the application gives it a frame importer
  (`WebGlView::set_frame_importer` for one that copies the pixels,
  `set_gpu_frame_importer` for one that shares an image with OpenGL ES).
  `examples/slint-shader` of the repository shows both. Not in 0.1.0.
- One `WebGLView` per window. The view uses the window's rendering
  notifier; an application that needs the notifier too sets its own with
  `WebGlView::set_rendering_notifier`.
- Pointer events go to the canvas the page draws on with WebGL. The runtime
  has no HTML layout.
- Responses over HTTP are not stored on disk: each start of the application
  downloads again.  Canvas 2D, image decoding (PNG, JPEG and others, for
  textures), modules and `data:` and `blob:` addresses work.
- A finger on a touch screen is a pointer of the type "touch" for the page,
  with touch events, where Slint says that a pointer event is a finger's
  (`PointerEvent.touch-finger-id`). Not in 0.1.0, where touch input arrives
  as mouse input.
