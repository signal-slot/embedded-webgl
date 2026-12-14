# embedded-webgl

Runs JavaScript libraries that draw with WebGL inside an application,
without a web browser or a web engine.

The library runs unmodified on V8.  The runtime implements only the Web
APIs such a library uses (WebGL 2, a small DOM, Canvas 2D, fetch, workers,
ES modules) and draws with OpenGL ES 3 into a texture that the
application's UI toolkit shows.

## What runs

| Library | Version tested | Tests |
| --- | --- | --- |
| Mapbox GL JS | 3.35.0 | `render.*`, `module.render.*` |
| MapLibre GL JS | 5.24.1 and 6.20.0 | `maplibre.*`, `module.maplibre.*` |
| three.js (WebGLRenderer and addons) | 0.187.0 | `three.*` |

## Where it can be embedded

| Toolkit | State |
| --- | --- |
| Qt 6 (Qt Quick item, standalone window) | Works (`runtime/quick`, `examples/`) |
| Slint | Planned.  The way to share a texture is checked (`experiments/slint-texture`) |
| Flutter | Planned |

The platform is Linux (x86-64 and 64-bit Arm) with Wayland.

## Build

    tools/build-v8.sh                 # V8, once; needs several GB and some time
    cmake -S . -B build -G Ninja
    cmake --build build

The build needs Rust (`cargo`): Canvas 2D and image files of the adapter
without Qt are a Rust library (`runtime/platform/native/graphics`), which
CMake builds with cargo.  Cargo downloads its crates on the first build.

The libraries are not part of this repository:

    tools/fetch-three.sh
    tools/fetch-maplibre.sh
    tools/fetch-mapbox.sh             # using Mapbox GL JS needs a Mapbox account

## Try it

    build/ewgl-run --window 800x600 --wait --timeout 0 \
        --import THREE=third_party/three/npm/build/three.module.js tests/three/scene.js

## Test

    cd build && ctest

The tests that draw need an OpenGL ES 3 context; without one they are
skipped.  `tools/run-headless.sh ctest` runs them inside a headless Weston,
without showing anything on the display.

## Documents

The documents in `docs/` are in Japanese.  They were written when the
runtime ran Mapbox GL JS on Qt only: `docs/architecture.md` (design),
`docs/compatibility.md` (what works), `docs/quick.md` (the Qt Quick item).
