// ewgl::Surface on EGL window surfaces, for a page that is the whole screen:
// no UI toolkit, no scene and no thread of its own.
//
// It is the surface for a system whose OpenGL ES driver takes every call of
// the process on one thread (YakoGL on Zephyr), and for a board without a
// window system:
//
//  - The page's OpenGL ES calls go straight to the driver, on the thread of
//    the page.  There is no GL thread (webgl/glqueue.h).
//  - The page draws each frame into a texture of the runtime.  present()
//    draws it into a window surface of the application, scaled to the
//    surface's size, and swaps that surface.  It does so in a context of
//    its own that shares the page's textures.
//  - With several window surfaces the frames go to them in turn: a display
//    that scans a window's memory shows one while the next is drawn
//    (Target::shown).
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
    };

    EglWindowSurface(EventLoop &loop, Target target);
    ~EglWindowSurface() override;

    bool createGlContext() override;
    void destroyGlContext() override;
    void *glFunction(const char *name) override;
    void present(unsigned texture, int width, int height) override;
    void requestFrame(std::function<void()> callback) override;

    // Why createGlContext() failed last, or a present() since.
    const std::string &error() const { return m_error; }
    // At most this many animation frames per second; 60 by default.  A swap
    // that waits for the GPU or the display holds the page back by itself.
    void setMaximumFrameRate(int framesPerSecond) { m_frameInterval = framesPerSecond > 0 ? 1000.0 / framesPerSecond : 1000.0 / 60; }
    // How many frames were shown.
    unsigned frames() const { return m_frames; }
    // The time spent in present() so far, in ms: drawing into the window, the
    // swap and Target::shown.  With frames(), what a frame costs to show.
    double presentMilliseconds() const { return m_presentMs; }

private:
    struct Gl; // the OpenGL ES functions the surface itself calls

    EventLoop &m_loop;
    const Target m_target;
    std::unique_ptr<Gl> m_gl;
    bool createShowContext(const int *attributes);

    void *m_context = nullptr;     // EGLContext; the page's
    void *m_showContext = nullptr; // EGLContext; draws the page's texture into the windows
    unsigned m_sampler = 0;     // how the page's texture is read
    size_t m_next = 0;          // the surface the next frame goes to
    unsigned m_frames = 0;
    double m_presentMs = 0;
    std::string m_error;
    std::shared_ptr<bool> m_alive = std::make_shared<bool>(true);
    double m_frameInterval = 1000.0 / 60; // ms
    std::chrono::steady_clock::time_point m_frameBegan{}; // the last frame; the epoch before the first
};

} // namespace ewgl
