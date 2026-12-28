# slint-shader: a three.js page under a Slint ShaderEffect

Slint's experimental `ShaderEffect` runs a WGSL fragment shader over a part
of the window.  Here that part is a three.js page: the shader
(`ui/wave.wgsl`) bends the page's picture with waves around the pointer and
draws thin lines over it.  The switch in the bar turns the effect off and
on.  With `PANEL_PAGE` set to an address, the page of that address is
loaded in place of the scene.

`ShaderEffect` is not in a release of Slint.  `Cargo.toml` takes Slint from
the branch `simon/fx` of its repository; when the branch is gone, this
example needs the release that has `ShaderEffect`.

## How the page gets under the shader

`ShaderEffect` needs a Slint renderer on wgpu (here FemtoVG on wgpu 31, on
Vulkan).  The page draws with OpenGL ES.  The application gives the view a
frame importer (`WebGlView::set_gpu_frame_importer` in `src/main.rs`).  The
view then makes an OpenGL ES context of its own in place of the scene's and
calls the importer with each frame of the page, a texture of that context.
The importer gives Slint a wgpu texture, which Slint shows as the image of
the `WebGLView`.  The `WebGLView` is a child of the `ShaderEffect`, so the
shader reads it as `content`.

The importer has two ways:

- **A shared image** (`src/share.rs`).  Slint's Vulkan device makes an
  image whose memory is a dma-buf, and EGL imports it as an OpenGL ES
  texture.  OpenGL ES draws the frame into it with one blit, and Slint
  samples it.  The frame is not copied through memory.
- **A copy** (`import()` in `src/main.rs`), where the drivers cannot share
  an image, or with `PANEL_COPY` set: the frame is read as pixels and
  written into a wgpu texture.

The program says so on its error output when it copies.  In both ways the
page keeps its own pace; nothing waits for its thread.

## Run it

    tools/fetch-three.sh                       # once, at the top of the repository
    mkdir web
    cp third_party/three/npm/build/three.module.js third_party/three/npm/build/three.core.js \
       zephyr/three-gl/src/scene.js web/
    cd examples/slint-shader
    PANEL_WEB=../../web PANEL_WINDOWED=1 cargo run --release

To load a page from its address:

    PANEL_PAGE=https://norio.github.io/tokyo-platform/ PANEL_WINDOWED=1 cargo run --release

Seen on a PC (NVIDIA, a headless Wayland compositor) on 2026-12-28, the
view 976x512 pixels, under the waves and lines:

| | the window | the importer, a frame |
| --- | --- | --- |
| three.js scene, shared image | 56 to 59 frames per second | 0.9 to 1.2 ms |
| three.js scene, copy | 56 to 57 | 3.0 ms |
| the page above (WebGPU), shared image | 58 to 59 | 0.4 to 0.5 ms |

Not yet run on a board.
