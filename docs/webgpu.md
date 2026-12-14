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

wgpu validates every call and runs it on Vulkan or on OpenGL / OpenGL ES.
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
  The context that wgpu makes for its OpenGL backend belongs to the thread of the page.
  The two do not meet.

One rule for an application: wgpu's OpenGL backend makes its own context current on the thread of the page while it works, and leaves no context current after that.
An application that keeps an EGL context of its own current on that thread must make it current again before it uses it.
With Vulkan there is no such rule.

## Errors

wgpu reports an error to a handler of the device.
The library keeps the errors in a list.
After a call that left errors, the JavaScript side takes them and gives each to the innermost error scope of its kind, or else to the `uncapturederror` event.
The error scopes live in JavaScript, so `pushErrorScope` and `popErrorScope` cost no call.

- `GPUValidationError`, `GPUOutOfMemoryError` and `GPUInternalError` carry the message of wgpu.
- `create*PipelineAsync` rejects with a `GPUPipelineError`. The pipeline is made at once; only the answer is late.
- A lost device reports no errors, as the standard says.
- A wrong type in a descriptor (an unknown format, a missing member) is a `TypeError`, thrown by the call.

## Mapped buffers

`getMappedRange()` gives a copy, not the memory of the GPU.

- A read mapping: the `ArrayBuffer` is filled from the buffer when `getMappedRange()` is called.
- A write mapping and `mappedAtCreation`: the `ArrayBuffer` is written into the buffer at `unmap()`.
  A buffer with `MAP_WRITE` keeps a second copy in the library, so that a later mapping shows what was written before.
- `unmap()` detaches every `ArrayBuffer` of the mapping.

## Presentation

A canvas with a WebGPU context shows the texture of `getCurrentTexture()` when the animation frame ends.
This is the same moment at which WebGL presents its drawing buffer.
A draw outside an animation frame is shown after its task.

How a frame is shown today:

1. The texture of the canvas is an ordinary wgpu texture.
2. `ReadTexture` copies it into a buffer, waits for the GPU, and gives the pixels as RGBA, bottom row first.
   `alphaMode: "opaque"` sets the alpha to 1. `bgra8unorm` and `rgba16float` are converted.
3. `PixelPresenter` (`webgpu.cpp`) uploads the pixels into a texture of the surface's OpenGL ES context and calls `Surface::present()`.

So a surface shows WebGPU frames without knowing of WebGPU.
This was run with the two runners (`ewgl-run`, `ewgl-run-native`) and with the C library.
The Slint and Flutter views and the Qt Quick item use the same surfaces, but were not run with a WebGPU page.
The cost is one readback and one upload for each frame, and a wait for the GPU.

The surface shows one canvas: the one that got its context last.
The surface has one OpenGL ES context. When a WebGPU canvas shows a frame, a WebGL context that had the surface is lost (`webglcontextlost`).

### Zero copy, later

The copy can go away without a change to the pages or to the surfaces. Only step 2 and 3 change.
What it takes depends on the backend:

- **OpenGL ES**: wgpu must draw in a context that shares textures with the surface's context.
  wgpu can take a context from outside (`wgpu::hal::gles::Adapter::new_external`).
  The runtime would make that context in the share group of the surface and run wgpu on the thread that owns it.
  The texture of the canvas is then a texture the surface can show as it is: `Surface::drawingTexture()` already hands out such textures for WebGL.
- **Vulkan**: the frame must cross from Vulkan to OpenGL ES.
  The texture of the canvas would be made from memory that both can use (a dma-buf, `VK_EXT_external_memory_dma_buf` and `EGL_EXT_image_dma_buf_import`), with a fence so that the surface does not read a frame that is not finished.

In both cases `ReadTexture` stays for reading a canvas as an image (`toBlob`, `copyExternalImageToTexture`).

## Backends

wgpu chooses among the adapters of the machine: a discrete GPU first, then an integrated one, then a software one; Vulkan before OpenGL.
`EWGL_WEBGPU_BACKEND=vulkan` or `=gl` allows only that backend.
`EWGL_WEBGPU=off` leaves `navigator.gpu` out.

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
  This is the one rule that the runtime validates itself.
- On OpenGL ES the features `timestamp-query` and `indirect-first-instance` are missing. On desktop OpenGL they are there.
- Timestamps on llvmpipe are not exact: the end of a compute pass was seen up to 3 ms before its beginning.

One gap is a defect of wgpu 31, not of the mode:

- Where EGL offers desktop OpenGL, wgpu makes a desktop OpenGL context (3.3 core) and not an OpenGL ES context.
  In a core context Mesa does not list `GL_ARB_color_buffer_float`, because float color buffers are part of OpenGL 3.0.
  wgpu looks for that name, does not find it, and says that `r32float`, `rg32float`, `rgba32float` and `rg11b10ufloat` cannot be render targets (`wgpu-hal/src/gles/adapter.rs`). `float32-filterable` is missing for the same reason.
  The standard requires these render targets. A page that needs them gets a validation error:
  `Texture usages TextureUsages(RENDER_ATTACHMENT) are not allowed on a texture of type R32Float due to downlevel restrictions`.
- With `MESA_GL_VERSION_OVERRIDE=3.2` in the environment, Mesa refuses the desktop context, wgpu falls back to OpenGL ES 3.2, and the formats work.
  This is a way to test, not a fix. The fix is in wgpu, or a context from outside as described under "Zero copy".
- A machine that has only OpenGL ES (most embedded boards) is not affected, and neither is Vulkan.

So the OpenGL backend is for pages that keep to compatibility mode. A page that needs the core features needs Vulkan.

### What was run

All tests run on Mesa llvmpipe, a software renderer, in two ways:

- wgpu's OpenGL backend with the Mesa of the machine. This is what `ctest` uses on a machine without a Vulkan driver.
- wgpu's Vulkan backend with lavapipe, Mesa's software Vulkan driver.
  The machine of the first tests had no Vulkan driver, so lavapipe was built from the Mesa sources into a temporary directory and chosen with `VK_DRIVER_FILES`.
  lavapipe must use the same LLVM as the Mesa of the machine: with two versions of LLVM in one process it crashed inside LLVM.

No hardware GPU was used. The speed on one is not known.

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
The crate has unit tests of its own: `cargo test` in `runtime/webgpu`.
