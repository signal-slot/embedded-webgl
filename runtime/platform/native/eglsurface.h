// ewgl::Surface on EGL, without a UI toolkit: the page draws its frames into
// textures that a scene of the application shows (Slint, Flutter), or that
// nothing shows (tests).
//
// It works as the surface of the Qt Quick item does (quick/qtquicksurface.h):
//
//  - The page's OpenGL ES calls run on a thread of their own, the GL thread
//    (GlQueue, docs/glthread.md).
//  - The page draws each frame into one of the surface's textures
//    (drawingTexture()).  The scene shows the texture it took last (take());
//    the frames the GPU has drawn since, two at most, wait in others until
//    the scene takes them, one per frame of the scene.  The frames are not
//    copied.
//  - No thread waits for the GPU.  The GL thread looks at a fence until the
//    frame is drawn and hands it over then.
//  - The page's context and the scene's share their textures, through a
//    context of the surface's that lives as long as the surface.  The
//    surface's contexts are made, used and destroyed on the GL thread only.
//
// Not taken over from the Qt Quick surface yet: holding a frame of the page
// back so that the scene's own frame reaches the GPU first (yieldToScene),
// and the overlay image.
//
// The surface lives on the thread of the page (the thread of `loop`).
// take() is the one function for the scene's render thread; sceneRendered()
// and setSceneVisible() may be called from any thread.

#pragma once

#include "platform/eventloop.h"
#include "platform/surface.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace ewgl {

class GlQueue;

// The EGL context of the scene: an EGLDisplay and an EGLContext, which must
// outlive the surface.  With null pointers the surface has a display of its
// own and shares with nothing; its frames can only be read (grab()).
struct EglScene {
    void *display = nullptr;
    void *context = nullptr;

    // The display and the context that are current on the calling thread;
    // null pointers when none is.
    static EglScene current();
};

class EglSurface : public Surface {
public:
    explicit EglSurface(EventLoop &loop, EglScene scene = {});
    ~EglSurface() override;

    bool createGlContext() override;
    void destroyGlContext() override;
    void activate() override;
    void *glFunction(const char *name) override;
    void present(unsigned texture, int width, int height) override;
    unsigned drawingTexture(int width, int height, bool alpha) override;
    EglShare eglShare() override;
    void presentShared(unsigned texture, int width, int height, void *sync) override;
    void requestFrame(std::function<void()> callback) override;

    // Why createGlContext() failed last.
    const std::string &error() const { return m_error; }

    // Called when the scene should render: a frame is ready to be taken, or
    // the page waits for the scene's next frame.  From any thread; set it
    // before the first context is made and do not change it afterwards.
    std::function<void()> onUpdate;

    // What the scene shows from now on: a texture of the scene's share
    // group, its origin at the bottom left, premultiplied; 0 before the
    // first frame.  It stays as it is until the next take(): after that the
    // page may draw into it again.  Called on the scene's render thread, once
    // per frame of the scene.
    struct Frame {
        unsigned texture = 0;
        int width = 0, height = 0;
    };
    Frame take();

    // The scene rendered a frame: the page's animation frame that waits for
    // it runs.  Any thread.
    void sceneRendered();
    // Whether the scene renders; when it does not, a timer runs the frames, slowly.
    void setSceneVisible(bool visible) { m_sceneVisible = visible; }
    // At most this many animation frames per second; 0 follows the scene, or
    // 60 per second when there is no scene.
    void setMaximumFrameRate(int framesPerSecond) { m_frameInterval = framesPerSecond > 0 ? 1000.0 / framesPerSecond : 0; }

    // The newest complete frame: RGBA, premultiplied, top row first.  Empty before the first.
    struct Image {
        int width = 0, height = 0;
        std::vector<uint8_t> pixels;
    };
    Image grab();

private:
    struct Egl; // the EGL and OpenGL ES functions the surface itself calls
    struct Buffer {
        unsigned texture = 0;
        int width = 0, height = 0;
        bool alpha = true;
    };
    // A frame the GPU is still drawing.  The sync is null until the GL thread
    // has reached the frame's end.
    struct Pending {
        int index;
        void *sync; // GLsync
    };

    bool ensureSharer();  // on the GL thread
    bool makeCurrent(void *context); // on the GL thread
    bool publishDrawn();  // on the GL thread; true while frames are still being drawn
    void freeRetired(std::vector<unsigned> &textures);
    void runFrame();
    bool claimFrame() { return m_frameWaiting.exchange(false); }
    void startFallback(double ms);
    void stopFallback() { ++m_fallbackGeneration; }
    // Runs `task` on the page's thread, unless the surface is gone by then.
    void post(std::function<void()> task, double delayMs = 0);
    void update() const { if (onUpdate) onUpdate(); }

    EventLoop &m_loop;
    const EglScene m_scene;
    std::unique_ptr<Egl> m_egl;
    void *m_display = nullptr;  // EGLDisplay
    void *m_config = nullptr;   // EGLConfig
    void *m_pbuffer = nullptr;  // EGLSurface, where a context cannot be current without one
    void *m_sharer = nullptr;   // EGLContext; lives as long as the surface, and so do the textures
    void *m_context = nullptr;  // EGLContext; the page's
    bool m_ownDisplay = false;
    std::string m_error;
    std::shared_ptr<bool> m_alive = std::make_shared<bool>(true); // the page's thread only
    std::function<void()> m_frame;
    std::atomic<bool> m_frameWaiting{false}, m_sceneVisible{true};
    std::atomic<double> m_frameInterval{0}; // ms between frames, 0 when the scene paces them
    unsigned m_fallbackGeneration = 0;      // of the timer that runs frames while the scene does not
    std::chrono::steady_clock::time_point m_frameBegan{}; // the last frame; the epoch before the first
    int m_frameWidth = 0, m_frameHeight = 0; // in pixels, of the frame the page draws

    int m_drawing = -1; // the buffer the page draws into; the page's thread only
    std::unique_ptr<GlQueue> m_queue; // made before, and destroyed after, everything that uses it
    std::mutex m_mutex; // guards what follows: the page's thread, the GL thread and the scene's use it
    std::condition_variable m_drawn; // a frame was drawn
    std::vector<Pending> m_pending; // oldest first
    bool m_held = false; // a frame waits for the GPU to catch up (runFrame())
    std::vector<Buffer> m_buffers;
    std::vector<int> m_ready; // the buffers with complete frames the scene has not taken yet, oldest first
    int m_shown = -1; // the buffer the scene uses
    std::vector<Buffer> m_retired; // replaced after a change of size; the scene may still use them
    bool m_retiredFree = false;
};

} // namespace ewgl
