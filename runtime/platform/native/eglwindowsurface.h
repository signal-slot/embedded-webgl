// ewgl::Surface on EGL window surfaces, for a page that is the whole screen:
// no UI toolkit, no scene and no thread of its own.
//
// It is the surface for a system whose OpenGL ES driver takes every call of
// the process on one thread (YakoGL on Zephyr), and for a board without a
// window system:
//
//  - The page's OpenGL ES calls go straight to the driver, on the thread of
//    the page.  There is no GL thread (webgl/glqueue.h).
//  - The page draws straight into a window surface of the application when
//    the canvas is as large as the surface and the surface has what WebGL
//    promises: 24 bits of depth, 8 of stencil, and alpha if and only if the
//    page asked for it.
//  - Otherwise the page draws each frame into a texture of the runtime, and
//    present() draws that into the window surface, scaled to its size.  It
//    does so in a context of its own that shares the page's textures.
//  - With several window surfaces the frames go to them in turn: a display
//    that scans a window's memory shows one while the next is drawn
//    (Target::shown).  The GPU may then still draw a frame while the page
//    makes the next one (Target::pipelined).
//
// The application makes the display, the configuration and the window
// surfaces: how a window comes to be is the system's affair.  The surface
// lives on the thread of the page (the thread of `loop`), and everything here
// is called there.

#pragma once

#include "platform/eventloop.h"
#include "platform/surface.h"

#include <chrono>
#include <cstddef>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace ewgl {

class EglWindowSurface : public Surface {
public:
    // Where the frames go.  All of it outlives the surface.
    struct Target {
        void *display = nullptr; // EGLDisplay, initialized
        void *config = nullptr;  // EGLConfig the surfaces were made with
        // EGLSurface; the frames go to them in turn.  At least one.
        std::vector<void *> surfaces;
        // Called after surfaces[index] was swapped: it has a complete frame,
        // and a display that the application drives may show it.
        std::function<void(size_t index)> shown;
        // eglSwapBuffers() on these surfaces returns while the frame is still
        // drawn and waits only for the frame before it (YakoGL's
        // GLES_NATIVE_WINDOW_PIPELINED).  `shown` is then called for that
        // earlier frame, and for the newest one when no other follows.  Takes
        // three surfaces: one on the screen, one being drawn, and one for the
        // page's next frame.
        bool pipelined = false;
    };

    EglWindowSurface(EventLoop &loop, Target target);
    ~EglWindowSurface() override;

    bool createGlContext() override;
    void destroyGlContext() override;
    void *glFunction(const char *name) override;
    void present(unsigned texture, int width, int height) override;
    bool drawsIntoWindow(int width, int height, bool alpha) override;
    void presentWindow() override;
    void requestFrame(std::function<void()> callback) override;

    // Whether the page draws straight into the windows.
    bool direct() const { return m_direct; }
    // Why createGlContext() failed last, or a present() since.
    const std::string &error() const { return m_error; }
    // At most this many animation frames per second; 60 by default.  A swap
    // that waits for the GPU or the display holds the page back by itself.
    void setMaximumFrameRate(int framesPerSecond) { m_frameInterval = framesPerSecond > 0 ? 1000.0 / framesPerSecond : 1000.0 / 60; }
    // How many frames were shown.
    unsigned frames() const { return m_frames; }
    // The time spent showing frames so far, in ms: drawing into the window when
    // the page does not, the swap and Target::shown.  With frames(), what a frame costs to show.
    double presentMilliseconds() const { return m_presentMs; }

private:
    struct Gl; // the OpenGL ES functions the surface itself calls

    EventLoop &m_loop;
    const Target m_target;
    std::unique_ptr<Gl> m_gl;
    bool createShowContext();
    bool swap();
    void show(size_t index);
    void showNewestLater();

    void *m_context = nullptr;     // EGLContext; the page's
    void *m_showContext = nullptr; // EGLContext; draws the page's texture into the windows
    unsigned m_sampler = 0;     // how the page's texture is read
    bool m_direct = false;      // the page draws into the windows itself
    // Pipelined: the surface whose frame was swapped and not shown yet.
    static constexpr size_t none = size_t(-1);
    size_t m_waiting = none;
    size_t m_next = 0;          // the surface the next frame goes to
    unsigned m_frames = 0;
    double m_presentMs = 0;
    std::string m_error;
    std::shared_ptr<bool> m_alive = std::make_shared<bool>(true);
    double m_frameInterval = 1000.0 / 60; // ms
    std::chrono::steady_clock::time_point m_frameBegan{}; // the last frame; the epoch before the first
};

} // namespace ewgl
