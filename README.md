# embedded-webgl

Runs JavaScript libraries that draw with WebGL or WebGPU inside an
application, without a web browser or a web engine.

The library runs unmodified on V8.  The runtime implements only the Web
APIs such a library uses (WebGL 2, WebGPU, a small DOM, Canvas 2D, Web
Audio, fetch, workers, ES modules) and draws into a texture that the application's UI
toolkit shows.  WebGL draws with OpenGL ES 3.  WebGPU draws with the
`wgpu` library, on Vulkan or OpenGL (`docs/webgpu.md`).  Sound goes to
ALSA or to Qt Multimedia (`docs/webaudio.md`).

## What runs

| Library | Version tested | Tests |
| --- | --- | --- |
| Mapbox GL JS | 3.35.0 | `render.*`, `module.render.*` |
| MapLibre GL JS | 5.24.1 and 6.20.0 | `maplibre.*`, `module.maplibre.*` |
| three.js (WebGLRenderer and addons) | 0.187.0 | `three.*` |
| three.js (WebGPURenderer on WebGPU) | 0.187.0 | `three.webgpu.*` |
| three.js (Audio, PositionalAudio, AudioAnalyser, AudioLoader) | 0.187.0 | `three.audio` |

## Where it can be embedded

| Toolkit | State |
| --- | --- |
| Qt 6 (Qt Quick item, standalone window) | Works (`runtime/quick`, `examples/`) |
| Slint | Works: Rust crate `bindings/rust` with a Slint component (`bindings/rust/README.md`) |
| Flutter | Works on Linux: plugin `bindings/flutter` (`bindings/flutter/README.md`) |
| Anything with an OpenGL ES context on EGL | C library `libembedded-webgl.so`, no Qt needed (`runtime/capi/ewgl.h`) |

Slint and Flutter are built on the C library.  A page runs on a thread of
its own and draws into OpenGL textures that the toolkit shows without a
copy (WebGL), or with one copy per frame (WebGPU, for now).

The platform is Linux (x86-64 and 64-bit Arm) with Wayland.

## Build

    tools/build-v8.sh                 # V8, once; needs several GB and some time
    cmake -S . -B build -G Ninja
    cmake --build build

Every build needs Rust (`cargo`, 1.87 or newer), also the build with Qt:
WebGPU (`runtime/webgpu`) is part of the core of the runtime and is
written in Rust.  So are Web Audio (`runtime/webaudio`) and Canvas 2D and
image files of the adapter without Qt (`runtime/platform/native/graphics`).
CMake builds them with cargo into one library (`runtime/rust`).  Cargo downloads its crates on the first
build.  `-DEWGL_RUST_PROFILE=quick` builds the Rust part faster and
slower to run, for development.

Sound needs nothing more to build.  The adapter without Qt loads ALSA
(`libasound.so.2`) when a page first makes an `AudioContext`; without it
the page runs and is not heard.  The Qt adapter plays through Qt Multimedia
when Qt has it in version 6.11 or newer, else through ALSA as well;
`-DEWGL_QT_MULTIMEDIA=OFF` builds it without Qt Multimedia.

The libraries are not part of this repository:

    tools/fetch-three.sh
    tools/fetch-maplibre.sh
    tools/fetch-mapbox.sh             # using Mapbox GL JS needs a Mapbox account

## Try it

    build/ewgl-run --window 800x600 --wait --timeout 0 \
        --import THREE=third_party/three/npm/build/three.module.js tests/three/scene.js

A page from its HTML document, as a browser loads it (its scripts run by
the rules of HTML; `docs/compatibility.md` 4.5 says what is left out):

    build/ewgl-run --window 800x600 --wait --timeout 0 --page https://example.org/page.html
    build/ewgl-run --window 800x600 --wait --timeout 0 --page path/to/index.html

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

`docs/webgpu.md` describes WebGPU: how it is built, what is missing, and
what the OpenGL backend cannot do.  `docs/webaudio.md` describes Web Audio:
the threads, where the sound goes, what is missing, and how exact it is.

The other documents in `docs/` are in Japanese.  `docs/overview.md` is the
place to start: the layers, the threads, how a page is started, and what
each other document is about.  `docs/compatibility.md` lists what works and
what differs from a browser.  `docs/architecture.md` is the first design,
from when the runtime ran Mapbox GL JS on Qt only.

## License

Licensed under either of

- Apache License, Version 2.0 (`LICENSE-APACHE`)
- MIT license (`LICENSE-MIT`)

at your option.

The libraries that the runtime is built with have their own licenses: V8,
Slint, Qt, wgpu and the others.  The pages you run have theirs too: three.js,
Mapbox GL JS, MapLibre GL JS.  This repository does not hold them.
