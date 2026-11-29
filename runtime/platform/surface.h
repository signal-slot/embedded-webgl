// Where a map is drawn: an OpenGL ES context and the display behind it
// (docs/architecture.md, 3.4 and 4.6).
//
// The runtime draws into a framebuffer object of its own and hands each
// finished frame to the surface.  Everything here is called on the thread of
// the Host that uses the surface.

#pragma once

#include <functional>

namespace mbrt {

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

    // Calls `callback` once, when the display is ready for the next frame.
    virtual void requestFrame(std::function<void()> callback) = 0;
};

} // namespace mbrt
