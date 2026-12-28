# embedded-webgl

embedded-webgl runs web pages that draw with WebGL 2 or WebGPU inside an
application, without a web browser or a web engine.  The JavaScript library
of the page (three.js, Mapbox GL JS, MapLibre GL JS) runs unmodified on V8.
The page draws into a texture, and the application's UI toolkit shows that
texture as one of its own items: Slint, Qt Quick or Flutter.  It runs on
Linux and on Zephyr.

The runtime is not a browser.  It implements only the Web APIs that such a
library uses: WebGL 2, WebGPU, a small DOM, Canvas 2D, Web Audio, fetch,
workers and ES modules.  It has no CSS, no layout and no HTML rendering.
What is seen is the canvas that the page draws with WebGL or WebGPU.

- WebGL draws with OpenGL ES 3.
- WebGPU draws with the `wgpu` library, on Vulkan or OpenGL
  (`docs/webgpu.md`).
- Sound goes to ALSA or to Qt Multimedia (`docs/webaudio.md`).

**Status: early.**  The project is between a proof of concept and a first
usable version.  What the tables below call "works" was run and tested, but
the interfaces are small and may change between versions.

## Status

### What runs

| Library | Version tested | Tests |
| --- | --- | --- |
| Mapbox GL JS | 3.35.0 | `render.*`, `module.render.*` |
| MapLibre GL JS | 5.24.1 and 6.20.0 | `maplibre.*`, `module.maplibre.*` |
| three.js (WebGLRenderer and addons) | 0.187.0 | `three.*` |
| three.js (WebGPURenderer on WebGPU) | 0.187.0 | `three.webgpu.*` |
| three.js (Audio, PositionalAudio, AudioAnalyser, AudioLoader) | 0.187.0 | `three.audio` |

### Where it can be embedded

| Toolkit | State |
| --- | --- |
| Slint | Works on Linux: Rust crate [`embedded-webgl`](https://crates.io/crates/embedded-webgl) (`bindings/rust`) with a Slint component.  Its build script downloads the prebuilt library for x86-64 or 64-bit Arm Linux, so an application does not build V8 ([bindings/rust/README.md](bindings/rust/README.md)).  Works on Zephyr: `zephyr/slint-three` ([docs/zephyr.md](docs/zephyr.md)) |
| Qt 6 (Qt Quick item, standalone window) | Works on Linux (`runtime/quick`, `examples/`, [docs/quick.md](docs/quick.md)) |
| Flutter | Works on Linux: plugin `bindings/flutter` ([bindings/flutter/README.md](bindings/flutter/README.md)) |
| Anything with an OpenGL ES context on EGL | C library `libembedded-webgl.so`, no Qt needed (`runtime/capi/ewgl.h`) |

Slint and Flutter are built on the C library.  A page runs on a thread of
its own and draws into OpenGL textures that the toolkit shows without a
copy (WebGL), or with one copy per frame (WebGPU, for now).

### Platforms

| Platform | State |
| --- | --- |
| Linux, x86-64 and 64-bit Arm, with Wayland | Works.  Measured on a Raspberry Pi 4 ([docs/rpi4.md](docs/rpi4.md)) and a NanoPC-T6 ([docs/nanopc-t6.md](docs/nanopc-t6.md)) |
| Zephyr, 64-bit Arm | Run on four boards: Toradex Verdin AM62P, Raspberry Pi 4, reTerminal and Armadillo-X2.  It draws with [YakoGL](https://github.com/signal-slot/yakogl).  [docs/zephyr.md](docs/zephyr.md) has the settings, the results and the known problems for each board |

### Not there yet

- [docs/compatibility.md](docs/compatibility.md) (Japanese) lists what
  differs from a browser.

## Try it

The quickest way is the Slint example of the Rust crate, which needs no
build of V8 (it downloads the library):

    tools/fetch-three.sh
    cd bindings/rust
    cargo run --example three

For the other programs, build from source (next section).  Then show a
three.js scene in a window:

    tools/fetch-three.sh
    build/ewgl-run --window 800x600 --wait --timeout 0 \
        --import THREE=third_party/three/npm/build/three.module.js tests/three/scene.js

A page from its HTML document, as a browser loads it (its scripts run by
the rules of HTML; `docs/compatibility.md` 4.5 says what is left out):

    build/ewgl-run --window 800x600 --wait --timeout 0 --page https://example.org/page.html
    build/ewgl-run --window 800x600 --wait --timeout 0 --page path/to/index.html

The same kind of scene inside a Slint window
([bindings/rust/README.md](bindings/rust/README.md)):

    cd bindings/rust
    cargo run --example three

## Build from source

You need:

- Linux with Wayland, and OpenGL ES 3 on EGL.
- CMake 3.21 or newer, Ninja, a C++23 compiler and pkg-config.
- Rust (`cargo`, 1.87 or newer).
- Qt 6 (Core, Gui, Network, OpenGL, Svg) for the Qt adapter and `ewgl-run`.
  `-DEWGL_QT=OFF` builds without Qt: the core, the C library and
  `ewgl-run-native`.  The tests are not registered in that build.
- Room and time for V8.  `tools/build-v8.sh` downloads V8 and its build
  tools into `third_party/` (several GB) and compiles it.  Each of its two
  builds took 87 minutes on a busy machine with 22 threads.

Then:

    tools/build-v8.sh                 # V8, once
    cmake -S . -B build -G Ninja
    cmake --build build

Every build needs Rust, also the build with Qt: WebGPU (`runtime/webgpu`)
is part of the core of the runtime and is written in Rust.  So are Web
Audio (`runtime/webaudio`) and Canvas 2D and image files of the adapter
without Qt (`runtime/platform/native/graphics`).  CMake builds them with
cargo into one library (`runtime/rust`).  Cargo downloads its crates on the
first build.  `-DEWGL_RUST_PROFILE=quick` builds the Rust part faster and
slower to run, for development.

Sound needs nothing more to build.  The adapter without Qt loads ALSA
(`libasound.so.2`) when a page first makes an `AudioContext`; without it
the page runs and is not heard.  The Qt adapter plays through Qt Multimedia
when Qt has it in version 6.11 or newer, else through ALSA as well;
`-DEWGL_QT_MULTIMEDIA=OFF` builds it without Qt Multimedia.

The JavaScript libraries are not part of this repository.  These scripts
download them into `third_party/`:

    tools/fetch-three.sh
    tools/fetch-maplibre.sh
    tools/fetch-mapbox.sh             # read "Mapbox GL JS" below first

Cross-building for 64-bit Arm is described in `docs/rpi4.md` and
`docs/nanopc-t6.md`, the build for Zephyr in `docs/zephyr.md`.

## Test

    cd build && ctest

The tests that draw need an OpenGL ES 3 context; without one they are
skipped.  `tools/run-headless.sh ctest` runs them inside a headless Weston,
without showing anything on the display.
The tests of the Slint and Flutter examples open a window, so they run only
inside `tools/run-headless.sh` and are skipped otherwise.
No test makes a sound or needs a sound card: every test runs with
`EWGL_AUDIO=null` (`docs/webaudio.md`).

## Documents

In English:

| Document | Content |
| --- | --- |
| [bindings/rust/README.md](bindings/rust/README.md) | The Rust crate and the Slint component |
| [bindings/flutter/README.md](bindings/flutter/README.md) | The Flutter plugin |
| [docs/webgpu.md](docs/webgpu.md) | WebGPU: how it is built, what is missing, what the OpenGL backend cannot do |
| [docs/webaudio.md](docs/webaudio.md) | Web Audio: the threads, where the sound goes, what is missing, how exact it is |
| `runtime/capi/ewgl.h` | The C interface |

In Japanese:

| Document | Content |
| --- | --- |
| [docs/overview.md](docs/overview.md) | The place to start: the layers, the threads, how a page is started |
| [docs/compatibility.md](docs/compatibility.md) | What works and what differs from a browser |
| [docs/zephyr.md](docs/zephyr.md) | Zephyr: the build, the settings, the results for each board |
| [docs/quick.md](docs/quick.md) | The Qt Quick item |
| [docs/glthread.md](docs/glthread.md) | How WebGL calls go to a thread of their own |
| [docs/performance.md](docs/performance.md), [docs/rpi4.md](docs/rpi4.md), [docs/nanopc-t6.md](docs/nanopc-t6.md) | Measurements |
| [docs/release.md](docs/release.md) | How a release is made: the library archives and the crate |
| `docs/research/` | Studies made before the runtime was written.  Each is a record of its date, not a description of the runtime as it is now |

## License

Licensed under either of

- Apache License, Version 2.0 (`LICENSE-APACHE`)
- MIT license (`LICENSE-MIT`)

at your option.

### Software with its own license

The runtime is built with other software, and the pages you run are other
software too.  Each has its own license.  This repository does not hold
them: the build and the `tools/fetch-*.sh` scripts download them.

| Software | License, as its project states it | Note |
| --- | --- | --- |
| V8 | BSD 3-Clause, with parts under other licenses (ICU, Abseil and others) | Linked into the runtime, with this project's patches (`zephyr/v8/patches`, applied by `tools/v8-patches.sh`) |
| Rust crates (`wgpu`, `tiny-skia`, `symphonia` and others) | Most are MIT or Apache-2.0; `symphonia` is MPL-2.0 | The `Cargo.lock` files name them all |
| Qt 6 | LGPLv3, GPL or commercial | Only for the Qt adapter and the Qt Quick item |
| Slint | GPLv3, Slint's royalty-free license, or commercial | Read Slint's terms to see which of them fits your product |
| Flutter | BSD 3-Clause | Only for the Flutter plugin |
| three.js | MIT | |
| MapLibre GL JS | BSD 3-Clause | |
| Mapbox GL JS | Mapbox Terms of Service.  **Not open source** from version 2 on | See below |

A program that you give to others with V8 or these crates inside must
carry their license texts.

### Mapbox GL JS

Mapbox GL JS 2 and later is not open source.  You may use it only under the
Mapbox Terms of Service, with a Mapbox account and a Mapbox access token.
Mapbox counts each map load on the account of the token.

This repository does not contain Mapbox GL JS and gives you no right to use
it.  `tools/fetch-mapbox.sh` only downloads the package that Mapbox
publishes on npm.  Read Mapbox's terms yourself before you use it, and
again before you put it into a product.  The maps it shows are Mapbox's
data: keep pictures, tiles and styles from Mapbox out of a repository.

The Linux programs here that need a token read it from the environment variable
`MAPBOX_ACCESS_TOKEN`.  For a map without Mapbox's services, use MapLibre
GL JS.

`docs/research/licenses.md` (Japanese) is the record of how this project
read these terms on 2026-11-20.  It is not legal advice.

### Test data

The font, tile, picture and sound files under `tests/` are small synthetic
files made for this repository.  None is copied from Mapbox or from a font.
