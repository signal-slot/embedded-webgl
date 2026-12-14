# Experiment: a texture of our own thread in a Slint scene

Question: can the runtime draw with OpenGL ES on a thread of its own and
show the result in a Slint scene without copying the pixels?

Answer: yes, on Wayland with Slint's FemtoVG renderer.

## How

1. In `RenderingSetup` of `Window::set_rendering_notifier`, Slint's context
   is current.  The program reads its EGL display, context and config.
2. A thread makes an OpenGL ES 3 context that shares objects with Slint's
   (`eglCreateContext` with a share context) and makes it current without
   a surface.  `eglBindAPI` is per thread, so Slint's thread is not touched.
3. The thread draws into one of three textures through a framebuffer
   object, finishes, and publishes the texture's name.
4. In `BeforeRendering`, Slint's thread takes the published texture and
   gives it to an `Image` with `BorrowedOpenGLTextureBuilder`.

A texture is free, published or held by the scene; the thread only draws
into a free one, so the scene never samples a frame that is being drawn.

## Run

    cargo run --release -- OUT.png

After 60 frames the window's own pixels are read back into `OUT.png`.
The picture shows the triangle over the window's background (the frame
is transparent around it) and under a half transparent Slint rectangle.

## Checked

- 2026-12-14, x86-64, Mesa 26.3.1, Slint 1.19.1, inside a headless Weston
  (`weston --backend=headless --renderer=gl`): both contexts are
  OpenGL ES 3.2; the picture is as described.

## Not checked

- Slint's Skia renderer, X11 (GLX has no EGL context to share with),
  and the WGPU renderers.
- `glFinish` stops the drawing thread until the GPU is done; the runtime
  uses a fence instead.
