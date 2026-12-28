# slint-shader: a three.js page under a Slint ShaderEffect

Slint's experimental `ShaderEffect` runs a WGSL fragment shader over a part
of the window.  Here that part is a three.js page: the shader
(`ui/wave.wgsl`) bends the page's picture with waves around the pointer and
draws thin lines over it.  A click turns the effect off and on.

`ShaderEffect` is not in a release of Slint.  `Cargo.toml` takes Slint from
the branch `simon/fx` of its repository; when the branch is gone, this
example needs the release that has `ShaderEffect`.

## How the page gets under the shader

`ShaderEffect` needs a Slint renderer on wgpu (here FemtoVG on wgpu 31, on
Vulkan).  The page draws with OpenGL ES, in a context of its own.  The
application gives the view a frame importer
(`WebGlView::set_frame_importer`, `import()` in `src/main.rs`): it copies
the pixels of each frame of the page into a wgpu texture of Slint's device,
and Slint shows that texture as the image of the `WebGLView`.  The
`WebGLView` is a child of the `ShaderEffect`, so the shader reads it as
`content`.

Each frame is copied twice: from the GPU to memory, and back into the wgpu
texture.

## Run it

    tools/fetch-three.sh                       # once, at the top of the repository
    mkdir web
    cp third_party/three/npm/build/three.module.js third_party/three/npm/build/three.core.js \
       zephyr/three-gl/src/scene.js web/
    cd examples/slint-shader
    PANEL_WEB=../../web PANEL_WINDOWED=1 cargo run --release

Seen on a PC (NVIDIA, Wayland) on 2026-12-28: the page under the waves and
lines, the page and the window at 52 to 57 frames per second for a view of
976x512 pixels.
