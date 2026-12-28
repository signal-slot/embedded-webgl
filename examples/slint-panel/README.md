# slint-panel: the instrument panel on Linux

A small instrument panel drawn by Slint, with a three.js page as one part
of it.  It is the Linux version of `zephyr/slint-three`: the same Slint
screen (`zephyr/slint-three/ui/app.slint`) and the same three.js scene
(`zephyr/three-gl/src/scene.js`).  It uses the `embedded-webgl` crate from
crates.io, so the build needs no V8 and no CMake.

The bar shows the windows drawn per second.  The two meters show the time
of the page's JavaScript and of Slint's drawing for one frame.

## Run it on a desktop

    tools/fetch-three.sh                       # once, at the top of the repository
    mkdir web
    cp third_party/three/npm/build/three.module.js third_party/three/npm/build/three.core.js \
       zephyr/three-gl/src/scene.js web/
    cd examples/slint-panel
    PANEL_WEB=../../web PANEL_WINDOWED=1 cargo run --release

## A page from its address

With `PANEL_PAGE` the panel loads a page as a browser does, in place of the
scene:

    PANEL_PAGE=https://norio.github.io/tokyo-platform/ PANEL_WINDOWED=1 cargo run --release

Seen on a PC (NVIDIA) on 2026-12-28: that page, which draws with WebGPU,
inside the panel.  The label over the view still says "WebGL 2".

## Run it straight on a screen (KMS)

The feature `kms` adds Slint's `linuxkms` backend, for a system without a
compositor:

    cargo build --release --features kms
    SLINT_BACKEND=linuxkms-femtovg PANEL_WEB=... target/release/slint-panel

The renderer must be FemtoVG on OpenGL ES (`linuxkms-femtovg`): the page
gives its frames to Slint as OpenGL textures.

## What to copy to another machine

One directory with:

- `slint-panel`, the program;
- `libembedded-webgl.so.0` and `icudtl.dat`, from the directory
  `build/embedded-webgl-*/out/embedded-webgl` in cargo's target directory;
- `web/` with the three files above.

## In a container on Torizon OS (Toradex Verdin AM62P)

Run on 2026-12-28 on a Verdin AM62P with Torizon OS 7.6.1, on the board's
own display: the page and the window at 59 frames per second, drawn by the
GPU (PowerVR BXS-4-64, OpenGL ES 3.2).  The program was built on a PC for
`aarch64-unknown-linux-gnu` with the feature `kms`; the crate's build script
fetched the library for that target.

    docker run -d --name slint-panel --device /dev/dri --device /dev/input \
        -v /path/to/the/directory:/app:ro \
        -e SLINT_BACKEND=linuxkms-femtovg -e PANEL_HEADING="Slint on Torizon" \
        --entrypoint /app/slint-panel IMAGE

`IMAGE` is a Debian image with the graphics libraries of the board.  Two
things to know:

- **The image needs the GPU libraries of the AM62P**, the package
  `ti-img-rogue-umlibs-am62p`.  Toradex's `torizon/graphics-tests-am62:4` has
  the ones of the AM62 only (`ti-img-rogue-umlibs-am62`).  With them the
  PowerVR driver does not start, Mesa draws in software (llvmpipe) without an
  error, and the panel runs at 16 frames per second.  The page prints the
  renderer it got in its first line; check it.
- **Only one program can have the screen.**  Stop another container that
  draws with KMS first.

To build for the board on a PC, the linker needs the board's libraries
(libudev, libinput, libgbm, libxkbcommon, libfontconfig).  The libinput of
the image must be the one linked against: Slint uses functions of libinput
1.19.
