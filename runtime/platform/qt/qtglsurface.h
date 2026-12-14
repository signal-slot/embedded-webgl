// ewgl::Surface on QOpenGLContext: a window, or nothing visible.
//
// The contexts share their textures.  The page draws in one.  Another reads
// frames (grab()), so that this does not touch the OpenGL state of the page.
//
// With a window, the page draws each frame into one of a few textures of the
// surface (drawingTexture()), and a thread of its own shows them: it waits
// until the GPU has drawn the frame, copies it to the window, draws the
// overlay (logo, attribution) over it and waits for the display.  Neither the
// page's thread nor the one that runs its OpenGL ES calls waits for the GPU
// or for the display.  The page gets its next animation frame while at most
// one frame waits to be shown.
//
// Without a window the frames are drawn into a texture of the runtime and can
// be read with grab(); that is what the tests use.
//
// The OpenGL ES calls of the page run on a thread of their own (GlQueue,
// docs/glthread.md); the page's context and the reading one are made, used
// and destroyed there.

#pragma once

#include "platform/surface.h"
#include "webgl/glqueue.h"

#include <QImage>
#include <QObject>
#include <QOffscreenSurface>

#include <atomic>
#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <vector>

class QOpenGLContext;
class QPainter;
class QThread;
class QWindow;

namespace ewgl {

class QtGlSurface : public QObject, public Surface {
public:
    // `window` must not have been created (QWindow::create) yet: its surface
    // type and format are set here.  It must outlive the surface.
    explicit QtGlSurface(QWindow *window = nullptr);
    ~QtGlSurface() override;

    bool createGlContext() override;
    void destroyGlContext() override;
    void activate() override;
    void *glFunction(const char *name) override;
    void present(unsigned texture, int width, int height) override;
    unsigned drawingTexture(int width, int height, bool alpha) override;
    EglShare eglShare() override;
    void presentShared(unsigned texture, int width, int height, void *sync) override;
    void requestFrame(std::function<void()> callback) override;

    // Painted over every frame.  The painter's coordinates are CSS pixels;
    // `size` is the size of the surface in them.
    void setOverlay(std::function<void(QPainter &painter, const QSizeF &size)> paint) { m_overlay = std::move(paint); }
    // The overlay looks different now: shows the last frame again.
    void overlayChanged() { paintOverlay(); }

    // The frame presented last with the overlay on it, top row first,
    // premultiplied.  Null before the first frame.
    QImage grab();

    // Milliseconds between frames while no window paces them.
    void setFrameInterval(int ms) { m_frameInterval = ms; }

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    void runFrame();
    void askForFrame();
    void frameShown();
    void paintOverlay();
    void showLoop(); // the thread that shows the frames
    bool attachFrame();

    QWindow *m_window;
    QOffscreenSurface m_offscreen;
    bool ensurePresenter(); // on the GL thread
    // present(), with the GLsync of the frame if the caller made one.
    void show(unsigned texture, int width, int height, void *sync);
    std::unique_ptr<QOpenGLContext> m_presenter; // lives as long as the surface
    std::unique_ptr<QOpenGLContext> m_context;   // the page's; shares with m_presenter
    std::function<void()> m_frame;
    std::function<void(QPainter &, const QSizeF &)> m_overlay;
    unsigned m_texture = 0, m_readFramebuffer = 0;
    int m_width = 0, m_height = 0, m_frameInterval = 16;
    bool m_frameRequested = false;
    bool m_held = false; // an animation frame waits for a frame to be shown

    // The textures the page draws into in turn; the page's thread only.
    struct Pooled {
        unsigned texture = 0;
        int width = 0, height = 0;
        bool alpha = true;
    };
    std::vector<Pooled> m_pool;
    int m_drawing = -1; // index into m_pool

    // A frame on its way to the window.
    struct Shot {
        unsigned texture = 0;
        int width = 0, height = 0;
        void *sync = nullptr; // GLsync: the GPU has drawn the frame
    };
    std::unique_ptr<QThread> m_showThread;
    std::mutex m_showMutex; // guards what follows
    std::condition_variable m_showWake;
    Shot m_next;            // presented, not yet taken by the thread
    Shot m_last;            // shown last
    unsigned m_showing = 0; // the texture the thread is showing
    bool m_repaint = false, m_stop = false;
    QImage m_overlayImage; // what the overlay paints, in pixels of the window
    QRect m_overlayRect;   // where, from the top left of the window
    int m_overlayVersion = 0;
    std::vector<void *> m_deadSyncs; // for the GL thread to delete
    std::atomic<int> m_inFlight{0};  // frames presented and not yet shown

    std::unique_ptr<GlQueue> m_queue; // made before, and destroyed after, the contexts
};

} // namespace ewgl
