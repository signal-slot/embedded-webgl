// ewgl::Surface for an item of a Qt Quick scene.
//
// The page's OpenGL ES calls run on a thread of their own, the GL thread
// (GlQueue, docs/glthread.md): the map's thread only queues them.  The page
// draws each frame into one of the surface's textures (drawingTexture()).  The scene graph,
// which renders on another thread, shows the texture it took at its last
// synchronization; the frames the GPU has drawn since (two at most) wait in
// others until the scene graph takes them, one per frame of the scene, and
// further ones hold the frames the GPU is still drawing.  (With two textures
// in all, a frame that the scene graph had not yet taken was overwritten by
// the next, and while the GPU was busy the scene got no frame at all for
// several in a row.)
//
// The frames are not copied, and the overlay is not painted on them: it is an
// image of its own that the scene graph draws over the frame.  On a GPU like
// the Raspberry Pi 4's, the copy and the painting each cost a pass over the
// whole frame, about as much as a third of what the map itself costs
// (docs/rpi4.md).
//
// No thread waits for the GPU.  The GL thread looks at a fence, between its
// batches of calls and while it has nothing else to do, until the frame is
// drawn and hands it over then.  The page's context and the scene graph's
// share their textures, through a context of the surface's that lives as long
// as the surface.  Both contexts are made, used and destroyed on the GL
// thread only.
//
// The surface lives on the map's thread.  take() is the one function the
// scene graph's thread calls; setSceneVisible() and claimFrame() may be
// called from the GUI thread.

#pragma once

#include "platform/surface.h"
#include "webgl/glqueue.h"

#include <QElapsedTimer>
#include <QImage>
#include <QMutex>
#include <QObject>
#include <QPointer>
#include <QRectF>
#include <QSize>
#include <QTimer>
#include <QWaitCondition>

#include <atomic>
#include <functional>
#include <memory>
#include <vector>

class QOffscreenSurface;
class QOpenGLContext;
class QPainter;
class QQuickItem;

namespace ewgl {

// When the scene renders: written by the item on the scene graph's thread and
// on the GUI thread, read by the surface on the GL thread.  The item and the
// surface share it, so that neither has to outlive the other.
struct SceneClock {
    SceneClock() { clock.start(); }
    QElapsedTimer clock;
    std::atomic<qint64> renderedNs{0}; // when the scene rendered its last frame, in ns of `clock`
    std::atomic<qint64> periodNs{0};   // between two frames of the display
    std::atomic<quint64> frames{0};    // the frames the scene has rendered
};

class QtQuickSurface : public QObject, public Surface {
public:
    // `item` shows the frames.  `scene` is a context whose textures the scene
    // graph can use, and `offscreen` a surface made on the GUI thread; both
    // must outlive this object.
    QtQuickSurface(QQuickItem *item, QOpenGLContext *scene, QOffscreenSurface *offscreen);
    ~QtQuickSurface() override;

    bool createGlContext() override;
    void destroyGlContext() override;
    void activate() override;
    void *glFunction(const char *name) override;
    void present(unsigned texture, int width, int height) override;
    unsigned drawingTexture(int width, int height, bool alpha) override;
    EglShare eglShare() override;
    void presentShared(unsigned texture, int width, int height, void *sync) override;
    void requestFrame(std::function<void()> callback) override;

    // The size of the map in CSS pixels, for the overlay.
    void setSize(const QSizeF &size) { m_size = size; }

    // Paints what is shown over the frames.  The painter's unit is a CSS pixel.
    void setOverlay(std::function<void(QPainter &painter, const QSizeF &size)> paint) { m_overlay = std::move(paint); }
    // The part of the map the overlay is laid out in, in CSS pixels; all of it when empty.
    void setOverlayArea(const QRectF &area) { m_overlayArea = area; }
    // The overlay looks different now: paints it again.
    void overlayChanged() { paintOverlay(); }

    // Why createGlContext() failed last.
    const QString &error() const { return m_error; }

    // What the scene graph shows from now on.  Called on the scene graph's
    // thread during its synchronization.
    struct Frame {
        unsigned texture = 0;
        QSize size;
        // The overlay: an image (null for none) and where it goes, in CSS
        // pixels.  The version changes whenever they do.
        QImage overlay;
        QRectF overlayRect;
        int overlayVersion = 0;
    };
    Frame take();

    // The frame shown last with the overlay on it, top row first, premultiplied.  Null before the first.
    QImage grab();

    // Runs the animation frame that is waiting, if any.
    void runFrame();
    // An animation frame is waiting and nothing was asked to run it yet.  The
    // caller that gets true must post runFrame() to this object.
    bool claimFrame();
    // The application changed what the map shows, as it does again and again
    // (a position).  With a limited rate, the frame that waits for its time
    // runs now if most of that time has passed: the frames then follow the
    // changes instead of a clock of their own, which would drift against the
    // application's and show now two changes in a frame, now none.
    void followChange();
    // Whether the scene renders; when it does not, a timer runs the frames, slowly.
    void setSceneVisible(bool visible) { m_sceneVisible = visible; }
    // At most this many animation frames per second; 0 follows the scene.
    // A map that is moved 30 times per second need not be drawn 60 times.
    void setMaximumFrameRate(int framesPerSecond) { m_frameInterval = framesPerSecond > 0 ? 1000.0 / framesPerSecond : 0; }

    // When the scene renders.  The GL thread uses it to keep the map's work
    // on the GPU out of the scene's way (yieldToScene()).  Set before the
    // first frame.
    void setSceneClock(std::shared_ptr<SceneClock> clock) { m_sceneClock = std::move(clock); }

    // With EWGL_FRAME_TRACE: writes a line for a step of the scene's frame
    // (`what`), with the frames that wait.  Any thread.
    bool tracing() const { return m_trace; }
    void traceScene(const char *what);

private:
    void paintOverlay();
    bool publishDrawn(); // on the GL thread; true while frames are still being drawn
    bool ensureSharer(); // on the GL thread
    // present(), with the GLsync of the frame if the caller made one.
    void show(unsigned texture, void *sync);
    void yieldToScene(); // on the GL thread
    void freeRetired(std::vector<unsigned> &textures);

    QPointer<QQuickItem> m_item;
    QOpenGLContext *m_scene;
    QOffscreenSurface *m_offscreen;
    std::unique_ptr<QOpenGLContext> m_sharer;  // lives as long as the surface, and so do the textures
    std::unique_ptr<QOpenGLContext> m_context; // the page's
    std::function<void()> m_frame;
    std::function<void(QPainter &, const QSizeF &)> m_overlay;
    QTimer m_fallback; // runs frames while the scene does not
#ifdef EWGL_SINGLE_THREAD
    QTimer m_watch; // looks at the fences of the frames the GPU draws (no GL thread does)
#endif
    QString m_error;
    QSizeF m_size;
    QRectF m_overlayArea;
    std::atomic<bool> m_frameWaiting{false}, m_sceneVisible{true};
    std::atomic<double> m_frameInterval{0}; // ms between frames, 0 when the scene paces them
    QElapsedTimer m_sinceFrame;             // since the last frame began
    bool m_followed = false;                // the last frame ran because of a change (followChange())

    QSize m_frameSize; // in pixels, of the frame the page draws
    struct Buffer {
        unsigned texture = 0;
        QSize size;
        bool alpha = true;
    };
    // With EWGL_FRAME_TRACE: when each step of a frame happened, in ns of
    // m_clock, for one line per frame on stderr (docs/rpi4.md, 3.4).
    struct Trace {
        qint64 held = 0, begin = 0, present = 0, fenced = 0, drawn = 0;
    };
    const bool m_trace;
    QElapsedTimer m_clock;
    qint64 m_heldSince = 0, m_frameBegin = 0, m_lastTaken = 0; // map's thread; scene graph's for the last
    qint64 m_frameHeld = 0;
    std::vector<Trace> m_traces; // by buffer, under m_mutex
    void traceTaken(int index, bool dropped); // with m_mutex held
    int m_drawing = -1; // the buffer the page draws into; the map's thread only
    std::unique_ptr<GlQueue> m_queue; // made before, and destroyed after, everything that uses it
    QMutex m_mutex; // guards what follows: the map's thread, the GL thread and the scene graph's use it
    QWaitCondition m_drawn; // a frame was drawn
    // Frames the GPU is still drawing, oldest first.  The sync is null until
    // the GL thread has reached the frame's end.
    struct Pending {
        int index;
        void *sync; // GLsync
        qint64 fenced = 0; // when the GL thread gave the frame to the GPU, in ns of m_clock
    };
    std::shared_ptr<SceneClock> m_sceneClock;
    // The GL thread only, in ns (of the scene's clock where they are times):
    qint64 m_gpuNs = 0;       // how long the GPU works on a frame of the map, smoothed
    qint64 m_gpuDrawnAt = 0;  // when the GPU completed the last frame
    qint64 m_gpuBusyUntil = 0; // when it is expected to have completed the frames it has
    int m_yielded = 0;  // GL thread; for the trace
    std::vector<Pending> m_pending;
    bool m_held = false; // a frame waits for the GPU to catch up (runFrame())
    std::vector<Buffer> m_buffers;
    std::vector<int> m_ready; // the buffers with complete frames the scene graph has not taken yet, oldest first
    int m_shown = -1; // the buffer the scene graph uses
    std::vector<Buffer> m_retired; // replaced after a change of size; the scene graph may still use them
    bool m_retiredFree = false;
    QImage m_overlayImage;
    QRectF m_overlayRect;
    int m_overlayVersion = 0;
};

} // namespace ewgl
