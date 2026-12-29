# slint-shader: a three.js page under a Slint ShaderEffect

Slint's experimental `ShaderEffect` runs a WGSL fragment shader over a part
of the window.  Here that part is a three.js page: the shader
(`ui/wave.wgsl`) bends the page's picture with waves around the pointer and
draws thin lines over it.  The switch in the bar turns the effect off and
on.  With `PANEL_PAGE` set to an address, the page of that address is
loaded in place of the scene.

The pointer, the keys and the fingers of a touch screen go to the page.
With `PANEL_WALK_PAD` set, the window has a pad of four keys of Slint's
own (W, A, S and D for the page), for a page where the keyboard walks and
the screen has none.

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
  The importer does not wait for the GPU: a fence follows the blit, and
  Slint gets the image when the fence has signaled, and shows the frame
  before until then (`GpuFrame::again`).  So a page that keeps the GPU
  busy for longer than a frame of the window does not hold the window back.
- **A copy** (`import()` in `src/main.rs`), where the drivers cannot share
  an image, or with `PANEL_COPY` set: the frame is read as pixels and
  written into a wgpu texture.

An image is shared only in a layout of the GPU's own.  Where the drivers
have only the linear layout in common, the frame is copied, because a GPU
can be slow with a linear image (the board below is).  `PANEL_SHARE_LINEAR`
shares it all the same, and `PANEL_SHARE_LOG` prints what the drivers say
about each layout.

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

Seen on a Verdin AM62P (PowerVR BXS-4-64, Torizon OS 7, in a container, on
the 1024x600 screen with `--features kms` and
`SLINT_BACKEND=linuxkms-femtovg-wgpu`) on 2026-12-28, the same view and
scene:

| | the window | Slint's drawing, a frame | of that, the importer |
| --- | --- | --- | --- |
| copy (what the program chooses there) | 53 frames per second | 8.5 ms | 5.3 ms |
| shared image, linear (`PANEL_SHARE_LINEAR`) | 46 to 48 | 15.3 ms | 1.2 ms |

The shader costs nothing that shows: the numbers are the same without it.
The Vulkan driver of that board exports only the linear layout, and Slint
is slow to draw from a linear image, also when OpenGL ES no longer draws
into it.  Of the copy, 3.7 ms are the reading of the pixels and 1.6 ms the
writing into the texture.

The page above in its mobile mode (`?mobile=1`) on that board, on
2026-12-29, with the copy that the program chooses there: the whole scene
under the waves, no out-of-memory error in three runs.  The page draws 7
frames per second and the window 7 to 8: the importer takes 40 to 60 ms
a frame, because the read of the pixels waits for the GPU, which the page
keeps busy.  The board has 1.8 GB; while the page loads, 30 to 50 MB
are left, and 230 MB some minutes later (docs/webgpu.md, Memory).  With
`PANEL_SHARE_LINEAR` the board ran out of memory while the page loaded.

What limits the page on that board is the GPU.  `EWGL_WEBGPU_STATS=gpu`
(docs/webgpu.md) gives about 135 ms of the GPU for a frame of 11 passes:
84 ms for the scene (61 draws of 2.3 million vertices into 976x512
Rgba16Float), and 51 ms for the ten passes after it, of one draw each.  At
627x287 pixels the scene still takes 63 ms, so most of it is the work for
the vertices; the same count of vertices with the simplest shaders takes
12 ms.  The page's thread needs about 71 ms for a frame beside that.
A browser gives the GPU the same work: Chrome 158 at 976x512 draws the
same 11 passes, with the same 61 draws of 2,334,345 vertices in the scene.

Seen on a NanoPC-T6 (RK3588, Mali-G610 MC4, Armbian trixie with Mesa
26.1.6: Vulkan by PanVK, OpenGL ES by Panfrost) on 2026-12-29, on its HDMI
output at 1280x720 and 60 Hz (`SLINT_DRM_MODE=1280x720@60
SLINT_SCALE_FACTOR=1.25`, the view 976x488), with `PANEL_SHARE_LINEAR`,
because the linear layout is the only one the two drivers share there:

| | the window | the page |
| --- | --- | --- |
| the page above (`?mobile=1`), copy (`PANEL_COPY`: the importer waits for the GPU) | 30 frames per second | 30 |
| the same, shared image (the importer does not wait) | 59.5 to 60 | 25.6 |
| the same, shared image, at 1920x1080 | 57 to 60 | 21 |

The page's frame takes the GPU 22 ms when nothing else draws
(`EWGL_WEBGPU_STATS=gpu`: 12 ms for the scene), so the page cannot reach
60 frames per second on that GPU with this driver.  The effect costs
nothing that shows (`PANEL_NO_EFFECT`: the same numbers).  Mesa 25.0.7 of
that system lost the Vulkan device while the page loaded (a fault of the
GPU's command stream).

The page's rate is counted in frames: a page with two animation loops
(this one) gets two callbacks a frame.  Before 2026-12-29 the program
counted callbacks, and printed twice the rate for such a page.

`PANEL_SECONDS` ends the program after that many seconds, the way a closed
window does: for a profile (`EWGL_PROFILE_DIR`) where there is no window
to close.

In a container the touch screen needs the host's udev data
(`-v /run/udev:/run/udev:ro` and `--device /dev/input`): without it Slint
finds no input device.  The fingers were not tried on that board yet.
