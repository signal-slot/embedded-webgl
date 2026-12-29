# WebGPU

The runtime implements the WebGPU JavaScript API (https://www.w3.org/TR/webgpu/).
A page that draws with WebGPU runs unmodified, like a page that draws with WebGL.
This document says how it is built, what the rules are, and what is missing.

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| JavaScript classes | `runtime/webapi/js/36-webgpu.js` | `navigator.gpu` and every `GPU*` class. Keeps what a page can read back, the error scopes, the mapping state of buffers. |
| Bridge | `runtime/webgpu/webgpu.cpp` | Carries one call from JavaScript to Rust. Shows a finished frame on the surface. |
| Library | `runtime/webgpu/src` (crate `ewgl-webgpu`) | Does the work with the `wgpu` crate, version 31. |
| C interface | `runtime/webgpu/ewgl_webgpu.h` | The few functions between the bridge and the library. |

wgpu validates every call and runs it on Vulkan or on OpenGL ES.
The runtime does not validate again, with one exception that "What the OpenGL backend cannot do" names.

### One call

The JavaScript classes reach the library through one function:

    call(operation, numbers..., text, bytes...)

- An object of the page (a `GPUBuffer`, a `GPUTexture`) is a number in the library.
- A descriptor goes as JSON. The JavaScript side replaces objects by their numbers.
  The library reads the JSON with serde into structs that have the WebGPU names (`src/desc.rs`).
- Bulk data goes as the memory of an `ArrayBuffer`. It is read or filled during the call and not kept.
- A render pass, a compute pass and a render bundle encoder record their commands as numbers.
  They hand the whole list over in one call when they end (`src/pass.rs`).

The list of operations is in `src/ops.rs`. Each function there says what it takes and what it answers.
The numbers of the operations come from the library (`ewgpu_names()`), so the two sides cannot disagree.

When the garbage collector takes a JavaScript object, the library drops its object (`FinalizationRegistry`).

### One Rust library

A program can hold only one Rust static library.
So `runtime/rust` joins the two Rust crates of the runtime into one: `ewgl-webgpu` and `ewgl-graphics` (Canvas 2D and images of the adapter without Qt).
CMake builds it with cargo and links it into the core library.
This is why every build needs cargo, also the build with Qt.

`-DEWGL_RUST_PROFILE=quick` builds the Rust library without link-time optimization. The Rust part then builds in about half the time. This is for development.

## Threads

Everything runs on the thread of the page.

- wgpu is called on that thread only.
- A promise settles in a task of its own on that thread.
  `requestAdapter`, `requestDevice`, `popErrorScope`, `getCompilationInfo` and `create*PipelineAsync` have their answer at once and settle in the next task.
  `mapAsync`, `onSubmittedWorkDone` and `device.lost` wait for the GPU.
  A timer asks the library what has finished (`Poll`) while one of them is pending.
  The callbacks of wgpu only put an event in a list; they never call into JavaScript.
- The surfaces of the runtime run OpenGL ES on a thread of their own (`docs/glthread.md`).
  wgpu never runs there. A frame of WebGPU reaches the surface as a texture (see "Presentation").

### The OpenGL ES context of the library

The library makes one OpenGL ES context for each page (`src/egl.rs`), when the page first needs it. It is used for two things:

- wgpu's OpenGL backend draws in it. wgpu gets it as a context from outside (`wgpu::hal::gles::Adapter::new_external`) and never calls EGL itself.
- A frame is drawn into the surface's texture in it, with either backend.

The context is in the share group of the surface: `Surface::eglShare()` gives the display, a context and a config, and the library makes its context with these.
So a texture of the surface is a texture of the library too.
The library asks for OpenGL ES 3.2, then 3.1, then 3.0. It needs `EGL_KHR_surfaceless_context`, or else it makes a pbuffer of one pixel.
A surface without EGL gives nothing. The library then makes a context of its own (on the surfaceless platform of EGL if there is one), and frames are copied through memory.

The rule about what is current:

- The library makes the context current on the thread of the page inside a call: `ewgpu_call()`, `ewgpu_present()` and `ewgpu_context_free()`.
- When another context was current before the call, that context and its surfaces are current again when the call returns.
  So an application may keep an EGL context of its own current on the thread of the page. It does not have to make it current again.
- When no context was current before the call, the context of the library stays current after it, until `ewgpu_context_free()`.
  A page makes thousands of calls for one frame, and `eglMakeCurrent` twice for each call was most of the time of a frame:
  for a scene of 200 objects on the NVIDIA driver, `render()` of three.js took 54 ms with it and 20 ms without.
- Code on the thread of the page that needs "no context" must release the context itself. Nothing in the runtime does.

The context is made when the page asks for an adapter and no Vulkan adapter with a GPU suits, or when the first frame is shown.

## Errors

wgpu reports an error to a handler of the device.
The library keeps the errors in a list.
After a call that left errors, the JavaScript side takes them and gives each to the innermost error scope of its kind, or else to the `uncapturederror` event.
The error scopes live in JavaScript, so `pushErrorScope` and `popErrorScope` cost no call.

- `GPUValidationError`, `GPUOutOfMemoryError` and `GPUInternalError` carry the message of wgpu.
- `create*PipelineAsync` rejects with a `GPUPipelineError`. The pipeline is made at once; only the answer is late.
- A lost device reports no errors, as the standard says.
- An out-of-memory error of a call that makes an object or writes data is reported only after the call was made again (see Memory).
- A wrong type in a descriptor (an unknown format, a missing member) is a `TypeError`, thrown by the call.

## Memory

On a board the GPU takes its memory from the same RAM as the page.
A page that loads keeps much garbage for a while (arrays, canvases, decoded images), and the engine does not know that the GPU needs that memory.
Three parts of the runtime work against this.

- The engine is told how much memory the machine has, or the container when its limit is lower. V8 sets its limits by that.
- A watch reads the memory in use four times a second (`runtime/platform/memorywatch.h`). Above three quarters it asks every engine to collect, also inside a running task. Above seven eighths the collection is done at once.
- When the GPU has no memory for a new object (a buffer, a texture, a pipeline) or for the data of a write, the call is taken back, the engine collects once in that task, and the call is made again. The page sees an error only when the second call fails too.

The pixels of an image go to a texture in bands of 4 MB, and the copy that the runtime made of a canvas is freed as soon as the texture has it.

Two defaults of wgpu do not fit a board, and the runtime does not use them.

- wgpu asks a Vulkan driver for memory in blocks of 128 to 256 MB. A texture of 1 MB then fails when no such block is left, with 200 MB still free. The runtime asks for blocks of 8 to 64 MB (`MemoryHints::MemoryUsage`).
- wgpu loses the device when it has no memory for the data of `Queue::write_texture()` or `Queue::write_buffer()`. After that the page draws nothing. The runtime puts the data of `writeTexture()`, of `copyExternalImageToTexture()` and of a `writeBuffer()` of more than 16 KiB into a buffer of its own (`src/staging.rs`) and copies from it. Without memory for that buffer the page gets an out-of-memory error, and the device lives.

- wgpu also loses the device when it has no memory for a buffer that is made with `mappedAtCreation` and without `MAP_WRITE`: it fills such a buffer through a buffer of its own. The runtime makes the buffer unmapped and copies the data at `unmap()` through its own buffer (`src/staging.rs`). Without memory the page gets an out-of-memory error at `createBuffer()` or at `unmap()`, and the device lives. To the page the buffer is as it asked for: it is written only by the usage the page gave, and not while it is mapped.

`EWGL_MEMORY_WATCH=log` prints a line for each ask, for each second call, and for each call in which the GPU had no memory. `EWGL_MEMORY_WATCH=off` stops the watch.

What was measured on a board with 2 GB (Verdin AM62P, Torizon, about 480 MB in use before the page starts), with a three.js page of a train station in its mobile mode:

| | |
| --- | --- |
| Textures and buffers the page asks for | about 780 MB |
| The process at the peak of the load | about 700 MB, of which 290 MB are the page's canvases and 220 MB its arrays |
| The process after the load | about 460 MB |

With wgpu's blocks of 128 to 256 MB, 15 to 20 of the page's buffers and textures got no memory at the peak, and parts of the scene were missing.
With blocks of 8 to 64 MB every buffer and texture is made (three runs under a Slint `ShaderEffect`, no out-of-memory error).
At the peak the board has 30 to 50 MB left and reads its programs from the disk again and again; some minutes later, when the page has let go of its sources, 230 MB are free.
The page then draws 12 to 15 frames per second.
The runtime's own share at the peak was two copies of each image on its way to the GPU: one is gone, the other is freed right after the upload.

## Mapped buffers

`getMappedRange()` gives a copy, not the memory of the GPU.

- A read mapping: the `ArrayBuffer` is filled from the buffer when `getMappedRange()` is called.
- A write mapping and `mappedAtCreation`: the `ArrayBuffer` is written into the buffer at `unmap()`.
  A buffer with `MAP_WRITE` keeps a second copy in the library, so that a later mapping shows what was written before.
- `unmap()` detaches every `ArrayBuffer` of the mapping.

## Small writes

`GPUQueue.writeBuffer()` with at most 16 KiB of data does not go to wgpu at once (`src/writes.rs`).
The library gathers such writes. It sends them together: one staging buffer with all the bytes, and one command buffer that copies them.

- Why: wgpu makes a staging buffer for every write. On OpenGL ES that is a buffer of the driver, made, mapped and deleted each time.
  three.js with its `WebGPURenderer` writes two uniform buffers for each object it draws.
- The page cannot see the difference. The gathered writes are sent before every other operation, except the release of an object and the reading of errors.
  So a write is in the buffer before a `submit()`, a mapping or a copy that comes after it.
- Only a write that wgpu is sure to accept is gathered: the buffer has `COPY_DST`, is not mapped and not destroyed, and the range is inside it and a multiple of 4.
  Every other write goes to wgpu directly, and wgpu reports the error.
- A write of more than 16 KiB that wgpu is sure to accept is sent by itself, through a buffer of the runtime (see Memory).

Measured with a scene of 200 objects (403 writes for one frame), time of `render()` of three.js on the NVIDIA driver: 13.7 ms before and 5.4 ms after on Vulkan, 21.6 ms and 5.6 ms on OpenGL ES.

## Presentation

A canvas with a WebGPU context shows the texture of `getCurrentTexture()` when the animation frame ends.
This is the same moment at which WebGL presents its drawing buffer.
A draw outside an animation frame is shown after its task.

The texture of the canvas is an ordinary wgpu texture. How it gets to the surface depends on the backend.
In every case the surface gives the texture that the frame goes into (`Surface::drawingTexture()`), as it does for WebGL, and takes the frame with `Surface::presentShared()`.
The code is in `src/present.rs`; `Presenter` in `webgpu.cpp` is the surface's side of it.

**OpenGL backend.** The texture of the canvas is a texture (or a renderbuffer) of the library's context.
One `glBlitFramebuffer` draws it into the surface's texture, upside down: WebGPU has the first row at the top, and the surface wants the bottom row first.
Nothing leaves the GPU. A blit and not a hand-over of the texture itself, because the orientation must change, and because the page may read the texture again.

**Vulkan backend.** The frame crosses from Vulkan to OpenGL ES through an image that both use (`src/share.rs`):

1. Vulkan makes an image whose memory is a dma-buf and exports the file descriptor.
   EGL imports it as an `EGLImage`, which becomes an OpenGL ES texture.
2. wgpu copies the texture of the canvas into the image (`copyTextureToTexture`).
3. The same blit as above draws the image into the surface's texture.

The library keeps up to four such images and uses one again only when OpenGL ES has finished reading it.

A dma-buf and not `GL_EXT_memory_object_fd`: the OpenGL ES drivers of embedded boards import dma-bufs, for video and for their window systems, and few of them have memory objects. Desktop drivers have both.

**Alpha.** The surface wants premultiplied alpha. `alphaMode: "premultiplied"` is that already.
For `alphaMode: "opaque"` the surface's texture has no alpha channel (`GL_RGB8`), so the alpha of the canvas is dropped by the blit.
`bgra8unorm` and `rgba16float` canvases are converted by the blit.

**No frame is read before it is finished.** Three places need an order, and none of them makes a thread wait in the usual case:

- The surface must not read its texture before the blit is done.
  The library makes a `GLsync` after the blit and flushes. The surface's GL thread looks at the sync and hands the frame on when it is signaled. This is what the surfaces do for WebGL.
- OpenGL ES must not read the shared image before Vulkan has finished the copy.
  The copy signals a Vulkan semaphore. Its state goes to EGL as a sync file (`VK_KHR_external_semaphore_fd`, `EGL_ANDROID_native_fence_sync`), and `eglWaitSyncKHR` makes the commands that follow wait for it on the GPU's side.
  Without these extensions the thread of the page waits until the GPU has finished the copy (`device.poll`). This is said once on stderr.
- Vulkan must not write a shared image again before OpenGL ES has read it.
  Each image has the `GLsync` of the blit that read it last, and is used again only when that is signaled.

wgpu switches on only the device extensions it uses itself. So a Vulkan device is opened through wgpu-hal (`Adapter::open_with_callback`) when the driver has `VK_KHR_external_semaphore_fd`, with that extension added (`open_device` in `src/adapter.rs`).

**The copy through memory stays** as the way that every machine has:
`ReadTexture` copies the texture into a buffer, waits for the GPU, and gives the pixels; `Presenter::show()` uploads them into a texture of the surface.
It is used when a step above cannot be done: the surface has no EGL context to share, an extension is missing, Vulkan and EGL have no image layout in common, or the first frame of a format left an OpenGL error.
The library says why, once, on stderr (`ewgl: webgpu: frames are copied through memory: ...`), and does not try again for that page.
`EWGL_WEBGPU_PRESENT=copy` forces this way, for tests and for measuring.
`ReadTexture` also stays for reading a canvas as an image (`toBlob`, `copyExternalImageToTexture`).

What the ways without a copy need:

| | Needs |
| --- | --- |
| Both | A surface with `eglShare()`: `EglSurface`, `QtGlSurface` and `QtQuickSurface` on EGL. OpenGL ES 3.0, `EGL_KHR_surfaceless_context` or pbuffers. |
| Vulkan, the image | `VK_KHR_external_memory_fd`, `VK_EXT_external_memory_dma_buf`, `VK_EXT_image_drm_format_modifier`; `EGL_EXT_image_dma_buf_import`, `EGL_EXT_image_dma_buf_import_modifiers`, `EGL_KHR_image_base`; `GL_OES_EGL_image`. A DRM format modifier for the format of the canvas (`ABGR8888`, `ARGB8888` or `ABGR16161616F`) that Vulkan can export with one plane and that EGL imports as a 2D texture. |
| Vulkan, no wait | `VK_KHR_external_semaphore_fd` with sync files; `EGL_ANDROID_native_fence_sync`, `EGL_KHR_fence_sync`, `EGL_KHR_wait_sync`. |

Limits:

- The shared image stays in the layout that wgpu left it in after the copy, and is not released to another queue family.
  The NVIDIA driver reads it correctly so. A driver that keeps data beside the image for some modifiers (compression) may need more; this was not run.
- The Vulkan device and the OpenGL ES context must be on the same GPU. The library does not check this; a driver refuses the import when it cannot do it, and frames are then copied.

`EWGL_WEBGPU_STATS=1` prints, every 120 frames that were shown, the time of a frame, the time it took to show a frame (from the end of the page's frame until the surface has it), and the way the frame took:

    ewgl: webgpu: 120 frames, 20.20 ms per frame, of which 0.30 ms to show it (through an image shared by Vulkan and OpenGL ES; longest 2.09 ms)

With the same variable the runtime prints, every 120 frames, what the page asked of WebGPU in a frame: the time in each operation, how often it was called, and the commands of the passes:

    ewgl: webgpu: operations a frame, of 120 frames in 18.0 s: 71.18 ms in all, and 1.96 ms to show the frame; RenderPass 11.0x 32.47 ms, EncoderFinish 11.0x 19.45 ms, Submit 11.0x 16.83 ms, ...; commands of the passes: SetPipeline 51.0 SetBindGroup 84.0 ... DrawIndexed 60.0

This is the time of the page's thread, not of the GPU.
`EWGL_WEBGPU_STATS=gpu` measures the GPU: the runtime waits after each submission until the GPU has finished it, and prints for each render pass of a frame the time of the GPU, the draws, what the pass draws into and the vertices of its draws (instances counted):

    ewgl: webgpu: pass 0 of a frame: 84.36 ms of the GPU for 61 draws into 976x512 Rgba16Float + 976x512 Depth32Float, 2334345 vertices
    ewgl: webgpu: pass 1 of a frame: 1.35 ms of the GPU for 1 draws into 976x512 R32Float, 3 vertices

The page is slower with `gpu`, because nothing runs beside the GPU. Use it to see whether the GPU or the page's thread limits the frame rate, and which pass costs the GPU most. Passes that are submitted together share the time of their submission.

The surface shows one canvas: the one that got its context last.
The surface has one OpenGL ES context for a page's WebGL. When a WebGPU canvas shows a frame, a WebGL context that had the surface is lost (`webglcontextlost`).

## Backends

The library chooses among the adapters of the machine: a discrete GPU first, then an integrated one, then a software one; Vulkan before OpenGL.
`EWGL_WEBGPU_BACKEND=vulkan` or `=gl` allows only that backend.
`EWGL_WEBGPU=off` leaves `navigator.gpu` out.

wgpu's own OpenGL backend is not started. The one OpenGL adapter is the OpenGL ES context of the library (see "Threads"), so the OpenGL backend is always OpenGL ES, never desktop OpenGL.
The reason: wgpu asks EGL for desktop OpenGL 3.3 where EGL offers it, and that does not work everywhere.
NVIDIA gives exactly OpenGL 3.3 with `GL_ARB_compute_shader`. wgpu then believes that compute shaders work, and makes compute pipelines of its own when a device is opened (the validation of indirect draws). They need GLSL 4.30; the shader compiler fails, and every `requestDevice()` rejected with "Parent device is lost".
Mesa gives OpenGL 4.5 for the same request, where that worked, but there Mesa does not list `GL_ARB_color_buffer_float`, and wgpu said that float formats cannot be render targets.
With OpenGL ES 3.2 from the library both are gone.

`navigator.gpu` appears only when an adapter exists.
The runtime looks for adapters when a page first reads `navigator.gpu`. A page that never reads it pays nothing.
The `GPU*` classes and constants (`GPUBufferUsage`, `GPUShaderStage`) are always there: libraries read them when they load.

### What the OpenGL backend cannot do

wgpu's OpenGL adapter is a compatibility mode adapter in the words of the standard: it has no `core-features-and-limits`.
A Vulkan adapter is a core adapter.
three.js knows compatibility mode. What follows from it, as seen on Mesa llvmpipe:

- A texture is bound with one view dimension only. `GPUTexture.textureBindingViewDimension` says which. A 2D texture cannot be bound as a 2D array.
- A draw or a dispatch must not bind two views of one texture that differ in `baseMipLevel`, `mipLevelCount`, `aspect` or `swizzle`.
  OpenGL has no texture views: it keeps one range of mip levels for each texture.
  A page that makes mip levels with a compute shader, reading level n and writing level n + 1 of the same texture, does not work in this mode.
  The standard makes this a validation error ("Validate encoder bind groups").
  wgpu 31 does not check it, and its OpenGL backend then silently drops what the shader writes.
  So the JavaScript layer checks it (`checkViews` in `36-webgpu.js`): the encoder becomes invalid and `finish()` reports the error.
  It checks this on the OpenGL backend only. A Vulkan device can be in compatibility mode too (Mesa's driver for the Mali-G610 allows 3D textures of 512 only, where the core needs 2048), but there such a draw works.
  This is the one rule that the runtime validates itself.
- The features `timestamp-query` and `indirect-first-instance` are missing.

One defect of wgpu 31 on OpenGL ES is repaired outside of wgpu:

- wgpu makes the storage of a `bgra8unorm` texture as `GL_RGBA8` and writes `GL_BGRA` data to it (`wgpu-hal/src/gles/conv.rs`).
  OpenGL ES refuses that with `GL_INVALID_OPERATION`; the write does nothing and the texture stays black. NVIDIA's OpenGL ES does so; Mesa accepts the write.
  So the library makes such a texture itself, with the storage `GL_BGRA8_EXT` of `GL_EXT_texture_format_BGRA8888`, and gives it to wgpu (`src/bgra.rs`).
  wgpu does not check a texture from outside. So wgpu first makes a texture of its own from the same descriptor, which says whether the descriptor is valid, and that texture is dropped again.
  `bgra8unorm-srgb` has no such storage in OpenGL ES and is not repaired.
  The right place for this is wgpu-hal.

So the OpenGL backend is for pages that keep to compatibility mode. A page that needs the core features needs Vulkan.

### The framebuffers of Vulkan

The library is built with wgpu 31.0.1 and one change in its Vulkan layer (`wgpu-hal`).
The change is a commit in a fork of wgpu, named in `[patch.crates-io]` of `runtime/rust/Cargo.toml`.

wgpu 31.0.1 makes a `VkFramebuffer` for every render pass and destroys it when the command encoder is reset.
A page that draws the same passes every frame, each in an encoder of its own, pays for that every frame. three.js `WebGPURenderer` does so.
On the Imagination BXS-4-64 the driver adds and removes a render target in the kernel each time.

With the change the device keeps the framebuffer of a pass that comes a second time.
A framebuffer that is used once is destroyed as before. A kept one is destroyed with its texture, or after it was not used for some time.

Measured on the Verdin AM62P with a scene of 17 passes a frame into 16 render targets of 1024x1024: 28 ms of operations a frame, against 71 ms without the change. Memory use was the same.

A program that links the library statically, or has a wgpu of its own (Slint), gets the change only with the same `[patch.crates-io]` lines in its own manifest: `examples/slint-shader/Cargo.toml` has them.

### What was run

| Driver | Backend | What ran |
| --- | --- | --- |
| NVIDIA 620.85.02 (GeForce RTX 5070 Ti), Vulkan 1.4 | Vulkan | All tests. Frames through a shared image, with a sync file. |
| NVIDIA 620.85.02, OpenGL ES 3.2 on EGL | OpenGL | All WebGPU tests (`EWGL_WEBGPU_BACKEND=gl`). Frames drawn into the surface's texture. |
| Mesa 26.3 llvmpipe, OpenGL ES 3.2 on EGL | OpenGL | All tests. Frames drawn into the surface's texture. This is what `ctest` uses on a machine without a Vulkan driver. |
| Mesa lavapipe | Vulkan | The tests of the first version only, with the copy through memory. Not run with the shared image. |

| Imagination BXS-4-64 (Verdin AM62P), OpenGL ES on EGL | OpenGL | No tests. A three.js `WebGPURenderer` scene and a larger three.js page in the Slint views (see Memory). |
| Imagination BXS-4-64 (Verdin AM62P), Vulkan | Vulkan | No tests. The larger three.js page under a Slint `ShaderEffect` (see Memory). |

On an embedded GPU, look at the first lines of stderr: the library says when it copies frames and why.
The surfaces: `EglSurface` (`ewgl-run-native`, the C library) and `QtGlSurface` (`ewgl-run`) ran with both backends. `QtQuickSurface` has the same code but was not run with a WebGPU page, and neither were the Slint and Flutter views.

## Not implemented

- `GPUExternalTexture` and `importExternalTexture()` (there is no video element). The call throws `NotSupportedError`.
- `copyExternalImageToTexture()` from `HTMLVideoElement` and `VideoFrame`. Images, `ImageBitmap`, `ImageData` and canvases work.
- Canvas color spaces other than `srgb`, and `toneMapping: "extended"`. The values are kept and read back, and the frame is shown as sRGB.
- WebGPU in workers: `navigator.gpu` exists in a window only. A WebGPU context on an `OffscreenCanvas`.
- `wgslLanguageFeatures` is empty.
- `GPUAdapterInfo.subgroupMinSize` and `subgroupMaxSize` are fixed numbers, and the feature `subgroups` is not offered.
- `swizzle` of a texture view (the feature `texture-component-swizzle` is not offered), and immediate data (`setImmediates()`).
- `xrCompatible` of `requestAdapter()` is ignored.
- Features that wgpu 31 does not offer on the adapter are not offered. The page sees this in `adapter.features`.

## Tests

| Tests | What they check |
| --- | --- |
| `webgpu.*` (`tests/runtime/webgpu`) | The API area by area, without a surface. Pixels and bytes are compared exactly. |
| `webgpu.canvas.*` | The canvas context and what the surface shows. |
| `capi.webgpu`, `capi.webgpu-shared`, `capi.scene-webgpu` | The C library, also as `libembedded-webgl.so`, and frames as textures in a host scene. |
| `three.webgpu.*` (`tests/three/webgpu.mjs`) | The WebGPURenderer of three.js: each scene is drawn by its WebGPU backend and by its WebGL 2 backend, and the frames are compared. |

Every test also runs on the runner without Qt (`native.` before the name).
A test that waits for a frame fails when the draw throws; it does not wait for its time-out.
To run the WebGPU tests on one backend or with the copy through memory: `EWGL_WEBGPU_BACKEND=gl ctest -R webgpu`, `EWGL_WEBGPU_PRESENT=copy ctest -R webgpu`.
The crate has unit tests of its own: `cargo test` in `runtime/webgpu`.
