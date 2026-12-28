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
frame importer (`WebGlView::set_frame_importer`, `import()` in
`src/main.rs`).  The view then makes an OpenGL ES context of its own in
place of the scene's, reads each frame of the page from it as pixels, and
the importer copies them into a wgpu texture of Slint's device.  Slint
shows that texture as the image of the `WebGLView`.  The `WebGLView` is a
child of the `ShaderEffect`, so the shader reads it as `content`.

Each frame is copied twice: from the GPU to memory, and back into the wgpu
texture.  The page keeps its own pace; nothing waits for its thread.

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
view 976x512 pixels: the three.js scene under the waves and lines at 58 to
59 frames per second, and the page above (WebGPU) at 58 to 59.
