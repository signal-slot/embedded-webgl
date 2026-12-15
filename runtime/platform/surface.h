// Where a map is drawn: an OpenGL ES context and the display behind it
// (docs/architecture.md, 3.4 and 4.6).
//
// The runtime draws into a framebuffer object of its own and hands each
// finished frame to the surface.  Everything here is called on the thread of
// the Host that uses the surface.

#pragma once

#include <functional>

namespace ewgl {

// What another OpenGL ES context needs to share the textures of a surface:
// the EGL display, a context of the share group, and the configuration
// that context was made with (null: with none, EGL_KHR_no_config_context).
// They stay valid as long as the surface lives.
struct EglShare {
    void *display = nullptr; // EGLDisplay
    void *context = nullptr; // EGLContext; null: the surface has nothing to share
    void *config = nullptr;  // EGLConfig
};

class Surface {
public:
    virtual ~Surface() = default;

    // Creates a fresh OpenGL ES 3 context and makes it current.  A context
    // made earlier is destroyed with everything in it.  The context stays
    // current on this thread whenever the runtime runs.  False when no such
    // context can be made.
    virtual bool createGlContext() = 0;

    // Destroys the context and every object in it.
    virtual void destroyGlContext() = 0;

    // Called before the runtime runs script.  A surface whose thread also
    // uses other contexts (a Qt Quick scene, another map) makes its context
    // current again here.
    virtual void activate() {}

    // The address of an OpenGL ES function of the context, or null.
    virtual void *glFunction(const char *name) = 0;

    // Shows the 2D texture `texture`, which is `width` x `height` pixels with
    // premultiplied alpha and its origin at the bottom left.  A texture the
    // runtime made stays the runtime's; the surface may read it until the next
    // call or until the context is destroyed.  The context and its state are as they
    // were when this returns.
    virtual void present(unsigned texture, int width, int height) = 0;

    // The 2D texture the runtime draws its next frame into, `width` x `height`
    // pixels, RGBA8 with `alpha` and RGB8 without, made by the surface in a
    // context that shares with the runtime's.  It stays the surface's: the
    // runtime draws into it until it presents it, and asks again after each
    // present() and after a change of size.  0 when the runtime is to make a
    // texture of its own and draw every frame into that one.  The context and
    // its state are as they were when this returns.
    virtual unsigned drawingTexture(int /*width*/, int /*height*/, bool /*alpha*/) { return 0; }

    // Whether the runtime may draw its frames straight into the context's
    // framebuffer 0, for a drawing buffer of this size and kind: it is then
    // exactly `width` x `height` pixels, has alpha if and only if `alpha`,
    // and has 24 bits of depth and 8 of stencil.  The runtime then shows a
    // frame with presentWindow() and not with present().  Asked at each
    // change of size.
    virtual bool drawsIntoWindow(int /*width*/, int /*height*/, bool /*alpha*/) { return false; }

    // Shows what was drawn into framebuffer 0, whose content is undefined
    // when this returns.  The context and its state, the bindings of the
    // framebuffers as well, are as they were.
    virtual void presentWindow() {}

    // For a renderer of the runtime that draws in an OpenGL ES context of its
    // own (WebGPU): what that context shares the surface's textures through.
    // A texture of drawingTexture() is then a texture of that context too.
    // A surface that does not use EGL has nothing to give.
    virtual EglShare eglShare() { return {}; }

    // present() for a frame that was drawn in a context made with eglShare(),
    // not through glFunction().  `sync` is a GLsync that the caller made in
    // that context after the last command of the frame, and flushed.  The
    // surface reads the texture only after the sync is signaled, and deletes
    // the sync.  Called only on a surface whose eglShare() gave a context.
    virtual void presentShared(unsigned /*texture*/, int /*width*/, int /*height*/, void * /*sync*/) {}

    // Calls `callback` once, when the display is ready for the next frame.
    virtual void requestFrame(std::function<void()> callback) = 0;
};

} // namespace ewgl
