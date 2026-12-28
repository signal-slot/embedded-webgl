#include "quick/qtquicksurface.h"
#include "platform/qt/qtcompat.h"

#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLExtraFunctions>
#include <QPainter>
#include <QQuickItem>
#include <QQuickWindow>
#include <QThread>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace ewgl {

namespace {

QSurfaceFormat surfaceFormat()
{
    // WebGL 2 calls go straight to OpenGL ES 3.0, without ANGLE.
    QSurfaceFormat format;
    format.setRenderableType(QSurfaceFormat::OpenGLES);
    format.setVersion(3, 0);
    return format;
}

} // namespace

QtQuickSurface::QtQuickSurface(QQuickItem *item, QOpenGLContext *scene, QOffscreenSurface *offscreen)
    : m_item(item), m_scene(scene), m_offscreen(offscreen), m_trace(qEnvironmentVariableIsSet("EWGL_FRAME_TRACE")),
      m_queue(std::make_unique<GlQueue>())
{
    m_clock.start();
    m_fallback.setSingleShot(true);
    connect(&m_fallback, &QTimer::timeout, this, [this] {
        m_followed = false;
        runFrame();
    });
    m_queue->setPoll([this] { return publishDrawn(); });
#ifdef EWGL_SINGLE_THREAD
    // One thread for the scene and the map (glqueue.h): the page's context
    // is made current again before its calls run, and the fences are looked
    // at by a timer while frames are on the GPU.
    m_queue->setBind([this] {
        if (m_context && QOpenGLContext::currentContext() != m_context.get())
            m_context->makeCurrent(m_offscreen);
    });
    m_watch.setTimerType(Qt::PreciseTimer);
    m_watch.setInterval(1);
    connect(&m_watch, &QTimer::timeout, this, [this] {
        bool waiting = false;
        m_queue->run([&] { waiting = publishDrawn(); }, "watch");
        if (!waiting)
            m_watch.stop();
    });
#endif
}

QtQuickSurface::~QtQuickSurface()
{
    m_queue->setPoll(nullptr);
#ifdef EWGL_SINGLE_THREAD
    m_watch.stop();
#endif
    destroyGlContext();
    m_queue->run([this] {
        if (m_sharer && m_sharer->makeCurrent(m_offscreen)) {
            QOpenGLExtraFunctions *f = m_sharer->extraFunctions();
            QMutexLocker lock(&m_mutex);
            for (const Pending &pending : m_pending) {
                if (pending.sync)
                    f->glDeleteSync(static_cast<GLsync>(pending.sync));
            }
            m_pending.clear();
            for (const Buffer &buffer : m_buffers) {
                if (buffer.texture)
                    f->glDeleteTextures(1, &buffer.texture);
            }
            for (const Buffer &buffer : m_retired) {
                if (buffer.texture)
                    f->glDeleteTextures(1, &buffer.texture);
            }
            m_buffers.clear();
            m_retired.clear();
            m_ready.clear();
            m_shown = -1;
            m_sharer->doneCurrent();
        }
        m_sharer.reset();
    });
    if (GlQueue::current() == m_queue.get())
        GlQueue::makeCurrent(nullptr);
    m_queue.reset();
}

// On the GL thread.
bool QtQuickSurface::ensureSharer()
{
    if (m_sharer)
        return true;
    auto sharer = std::make_unique<QOpenGLContext>();
    sharer->setFormat(surfaceFormat());
    sharer->setShareContext(m_scene);
    if (!sharer->create() || !sharer->isOpenGLES() || !sharer->shareContext()) {
        m_error = QStringLiteral("no OpenGL ES 3 context that shares with the scene");
        return false;
    }
    if (!sharer->makeCurrent(m_offscreen)) {
        // On some platforms (eglfs) an offscreen surface cannot be made current
        // from a second thread; a surfaceless context would be needed there.
        m_error = QStringLiteral("the OpenGL context cannot be made current on the GL thread");
        return false;
    }
    sharer->doneCurrent();
    m_sharer = std::move(sharer);
    return true;
}

EglShare QtQuickSurface::eglShare()
{
    EglShare share;
    m_queue->run([&] {
        if (ensureSharer())
            share = eglShareOf(m_sharer.get());
    });
    return share;
}

bool QtQuickSurface::createGlContext()
{
    destroyGlContext();
    GlQueue::makeCurrent(m_queue.get());
    bool made = false;
    m_queue->run([&] {
        if (!ensureSharer())
            return;
        auto context = std::make_unique<QOpenGLContext>();
        context->setFormat(surfaceFormat());
        context->setShareContext(m_sharer.get());
        if (!context->create() || !context->isOpenGLES() || !context->makeCurrent(m_offscreen)) {
            m_error = QStringLiteral("no OpenGL ES 3 context for the page");
            return;
        }
        Gl functions;
        if (const char *missing = functions.load([&context](const char *name) {
                return strncmp(name, "ewgl", 4) ? reinterpret_cast<void *>(context->getProcAddress(name)) : nullptr;
            })) {
            m_error = QStringLiteral("the OpenGL ES driver has no %1").arg(QLatin1String(missing));
            return;
        }
        m_queue->setFunctions(functions);
        m_context = std::move(context);
        made = true;
    });
    m_queue->reset();
    m_drawing = -1;
    return made;
}

void QtQuickSurface::destroyGlContext()
{
    if (!m_context)
        return;
    m_queue->run([this] {
        if (m_context->makeCurrent(m_offscreen))
            m_queue->deleteNames();
        m_context->doneCurrent();
        m_context.reset();
    });
    m_queue->reset();
    // The textures stay (they are the sharing context's too); a new context
    // asks for one again.
    m_drawing = -1;
}

void QtQuickSurface::activate()
{
    GlQueue::makeCurrent(m_queue.get());
}

void *QtQuickSurface::glFunction(const char *name)
{
    return m_context ? GlQueue::function(name) : nullptr;
}

unsigned QtQuickSurface::drawingTexture(int width, int height, bool alpha)
{
    if (!m_context)
        return 0;
    const QSize size(width, height);
    const bool sizeChanged = size != m_frameSize;
    m_frameSize = size;
    QMutexLocker lock(&m_mutex);
    if (m_drawing >= 0) {
        const Buffer &buffer = m_buffers[m_drawing];
        if (buffer.size == size && buffer.alpha == alpha)
            return buffer.texture;
        m_drawing = -1;
    }
    if (sizeChanged && m_overlay) {
        lock.unlock();
        paintOverlay();
        lock.relock();
    }
    // A buffer nobody uses: not the one the scene graph shows, not the one
    // that waits for it, and none the GPU is still drawing.  Mostly there
    // are three or four; a GPU that is behind by several frames gets more,
    // up to a limit, and then this thread does wait.
    const auto drawing = [this](int index) {
        return std::any_of(m_pending.begin(), m_pending.end(), [index](const Pending &pending) { return pending.index == index; });
    };
    const auto waiting = [this](int index) { return std::find(m_ready.begin(), m_ready.end(), index) != m_ready.end(); };
    int index = -1;
    std::vector<GLuint> retired;
    for (int attempt = 0; index < 0; ++attempt) {
        freeRetired(retired);
        for (int i = 0; i < int(m_buffers.size()) && index < 0; ++i) {
            if (i != m_shown && !waiting(i) && !drawing(i))
                index = i;
        }
        if (index < 0 && (m_buffers.size() < 8 || attempt > 0)) {
            m_buffers.push_back(Buffer());
            index = int(m_buffers.size()) - 1;
        }
        if (index < 0) {
            // Not with the mutex held: the GL thread takes it to hand frames over.
            lock.unlock();
            m_queue->flush();
            lock.relock();
#ifndef EWGL_SINGLE_THREAD
            m_drawn.wait(&m_mutex, 1000); // on one thread nothing would wake it: another buffer instead
#endif
        }
    }
    if ((m_buffers[index].size != size || m_buffers[index].alpha != alpha) && m_buffers[index].texture) {
        m_retired.push_back(m_buffers[index]);
        m_buffers[index] = Buffer();
    }
    lock.unlock();
    if (!retired.empty()) {
        m_queue->post([this, retired] {
            if (m_context)
                m_context->extraFunctions()->glDeleteTextures(GLsizei(retired.size()), retired.data());
        });
    }
    lock.relock();
    if (!m_buffers[index].texture) {
        lock.unlock();
        GLuint texture = 0;
        m_queue->run([&] {
            // In the page's context, whose state the page keeps: the binding goes back.
            QOpenGLExtraFunctions *f = m_context->extraFunctions();
            GLint bound = 0;
            f->glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
            f->glGenTextures(1, &texture);
            f->glBindTexture(GL_TEXTURE_2D, texture);
            f->glTexStorage2D(GL_TEXTURE_2D, 1, alpha ? GL_RGBA8 : GL_RGB8, width, height);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            f->glBindTexture(GL_TEXTURE_2D, GLuint(bound));
        }, "drawingTexture");
        lock.relock();
        m_buffers[index].texture = texture;
        m_buffers[index].size = size;
        m_buffers[index].alpha = alpha;
    }
    m_drawing = index;
    return m_buffers[index].texture;
}

void QtQuickSurface::present(unsigned texture, int width, int height)
{
    Q_UNUSED(width);
    Q_UNUSED(height);
    show(texture, nullptr);
}

void QtQuickSurface::presentShared(unsigned texture, int width, int height, void *sync)
{
    Q_UNUSED(width);
    Q_UNUSED(height);
    show(texture, sync);
}

void QtQuickSurface::show(unsigned texture, void *given)
{
    int index = -1;
    {
        QMutexLocker lock(&m_mutex);
        if (m_context && m_drawing >= 0 && m_buffers[m_drawing].texture == texture) {
            index = std::exchange(m_drawing, -1);
            m_pending.push_back({index, nullptr});
            if (m_trace) {
                if (int(m_traces.size()) <= index)
                    m_traces.resize(size_t(index) + 1);
                m_traces[size_t(index)] = {m_frameHeld, m_frameBegin, m_clock.nsecsElapsed(), 0, 0};
            }
        }
    }
    if (index < 0) {
        // Not a frame of this surface (the context was made anew meanwhile): only the sync is to go.
        if (given) {
            m_queue->post([this, given] {
                // The page's context is current on this thread when there is one.
                if (m_context) {
                    m_context->extraFunctions()->glDeleteSync(static_cast<GLsync>(given));
                } else if (m_sharer && m_sharer->makeCurrent(m_offscreen)) {
                    m_sharer->extraFunctions()->glDeleteSync(static_cast<GLsync>(given));
                    m_sharer->doneCurrent();
                }
            }, "present");
            m_queue->flush();
        }
        return;
    }
    // The scene graph samples the texture from another context, and must not
    // before the GPU has drawn the frame.  No thread waits for that: the GL
    // thread looks again until the fence says so, and hands the frame over
    // then.  (Waiting held the page back, and a wait in the scene graph's
    // context held the whole scene back, whenever other processes kept the
    // GPU busy.)
    // A frame that was drawn in a context of eglShare() brings its fence.
    m_queue->post([this, index, given] {
        yieldToScene();
        QOpenGLExtraFunctions *f = m_context->extraFunctions();
        GLsync sync = static_cast<GLsync>(given);
        if (!sync) {
            sync = f->glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
            f->glFlush();
        }
        QMutexLocker lock(&m_mutex);
        for (Pending &pending : m_pending) {
            if (pending.index == index && !pending.sync) {
                pending.sync = sync;
                pending.fenced = m_sceneClock ? m_sceneClock->clock.nsecsElapsed() : 0;
                if (m_trace)
                    m_traces[size_t(index)].fenced = m_clock.nsecsElapsed();
                break;
            }
        }
    }, "present");
    m_queue->flush();
#ifdef EWGL_SINGLE_THREAD
    if (!m_watch.isActive())
        m_watch.start();
#endif
}

// With the mutex held: the textures the scene graph no longer uses, for the
// caller to delete on the GL thread once the mutex is released.
void QtQuickSurface::freeRetired(std::vector<unsigned> &textures)
{
    if (!m_retiredFree || m_retired.empty())
        return;
    for (const Buffer &buffer : m_retired) {
        if (buffer.texture)
            textures.push_back(buffer.texture);
    }
    m_retired.clear();
    m_retiredFree = false;
}

// Paints the overlay into an image of the frame's resolution, for the scene
// graph to draw over the frames.  It changes seldom: when the attribution
// does, or the size of the map.
void QtQuickSurface::paintOverlay()
{
    QImage image;
    QRectF rect;
    if (m_overlay && !m_size.isEmpty() && !m_frameSize.isEmpty()) {
        rect = m_overlayArea.isEmpty() ? QRectF(QPointF(), m_size) : m_overlayArea & QRectF(QPointF(), m_size);
        const double scale = m_frameSize.width() / m_size.width();
        const QSize pixels = (rect.size() * scale).toSize();
        if (!pixels.isEmpty()) {
            image = QImage(pixels, QImage::Format_RGBA8888_Premultiplied);
            image.fill(Qt::transparent);
            QPainter painter(&image);
            painter.setRenderHint(QPainter::Antialiasing);
            painter.setRenderHint(QPainter::SmoothPixmapTransform);
            painter.scale(scale, scale);
            m_overlay(painter, rect.size());
            painter.end();
            // Only what was painted: the scene graph blends the whole image
            // over the frame, and the logo and the attribution take up a
            // small part of the map.
            const QRect painted = paintedRect(image);
            if (painted.isEmpty()) {
                image = QImage();
                rect = QRectF();
            } else {
                image = image.copy(painted);
                rect = QRectF(rect.topLeft() + QPointF(painted.topLeft()) / scale, QSizeF(painted.size()) / scale);
            }
        }
    }
    {
        QMutexLocker lock(&m_mutex);
        m_overlayImage = image;
        m_overlayRect = rect;
        ++m_overlayVersion;
    }
    if (m_item)
        QMetaObject::invokeMethod(m_item, &QQuickItem::update, Qt::QueuedConnection);
}

// On the GL thread, before a frame of the map goes to the GPU.
//
// The GPU takes its jobs in the order they come.  A frame of the map that
// goes in just before the scene's frame makes the scene wait for all of it,
// and a scene that is not done when the display wants its next picture
// shows the last one again: everything on the screen stutters, not only the
// map.  So when the scene's next frame is due and the map's frame would not
// leave it its share of the time, the map's frame waits until the scene's
// has gone in, and has the GPU for the rest of the period.  A map whose
// frames are short never waits.
void QtQuickSurface::yieldToScene()
{
#ifdef EWGL_SINGLE_THREAD
    return; // the scene renders on this thread: waiting for it would only wait
#endif
    if (!m_sceneClock || !m_sceneVisible || !m_gpuNs)
        return;
    const SceneClock &scene = *m_sceneClock;
    const qint64 period = scene.periodNs, last = scene.renderedNs;
    if (period <= 0 || !last)
        return;
    const qint64 now = scene.clock.nsecsElapsed();
    if (now - last > 3 * period)
        return; // the scene does not render frame after frame
    const qint64 next = last + ((now - last) / period + 1) * period; // when the scene's next frame is expected
    // The GPU begins this frame when it has completed the ones before it.
    const qint64 begin = std::max(now, m_gpuBusyUntil);
    // The scene needs the GPU for its own frame and has to be done some time
    // before the display takes the picture: it gets two fifths of the period.
    // Waiting while the GPU has nothing to do costs the map GPU time; at most
    // half a period of it.  (While the GPU works on earlier frames, waiting
    // costs nothing.)
    if (begin + m_gpuNs <= next + period * 3 / 5 || next - begin > period / 2) {
        m_gpuBusyUntil = begin + m_gpuNs;
        return;
    }
    const quint64 seen = scene.frames;
    const qint64 until = next + period / 4;
    while (scene.frames == seen && scene.clock.nsecsElapsed() < until) {
        publishDrawn(); // frames the GPU completes meanwhile still reach the scene
        QThread::usleep(200);
    }
    // The scene hands its frame to the GPU right after it has said so.
    QThread::usleep(300);
    m_gpuBusyUntil = std::max(scene.clock.nsecsElapsed(), m_gpuBusyUntil) + m_gpuNs;
    ++m_yielded;
}

// On the GL thread, with the page's context current: hands the frames the
// GPU has drawn to the scene graph.
bool QtQuickSurface::publishDrawn()
{
    if (!m_context)
        return false;
    QOpenGLExtraFunctions *f = m_context->extraFunctions();
    QMutexLocker lock(&m_mutex);
    // The frames are drawn in their order.  Each goes to the scene graph, one
    // per frame of the scene: a GPU that is busy with other processes draws
    // now none in the time of a frame and now two, and the scene still shows
    // them one after the other.  It is at most two frames behind; beyond
    // that the oldest is left out.
    int drawn = 0;
    while (drawn < int(m_pending.size()) && m_pending[drawn].sync
           && f->glClientWaitSync(static_cast<GLsync>(m_pending[drawn].sync), 0, 0) != GL_TIMEOUT_EXPIRED)
        ++drawn;
    if (drawn == 0)
        return !m_pending.empty();
    for (int i = 0; i < drawn; ++i) {
        if (m_pending[i].fenced && m_sceneClock) {
            // The GPU began the frame when it had it and was done with the one before.
            const qint64 now = m_sceneClock->clock.nsecsElapsed();
            const qint64 took = now - std::max(m_pending[i].fenced, m_gpuDrawnAt);
            m_gpuNs = m_gpuNs ? (m_gpuNs * 7 + took) / 8 : took;
            m_gpuDrawnAt = now;
        }
        f->glDeleteSync(static_cast<GLsync>(m_pending[i].sync));
        m_ready.push_back(m_pending[i].index);
        if (m_trace)
            m_traces[size_t(m_pending[i].index)].drawn = m_clock.nsecsElapsed();
    }
    while (m_ready.size() > 2) {
        if (m_trace)
            traceTaken(m_ready.front(), true);
        m_ready.erase(m_ready.begin());
    }
    m_pending.erase(m_pending.begin(), m_pending.begin() + drawn);
    const bool held = std::exchange(m_held, false);
    const bool waiting = !m_pending.empty();
    lock.unlock();
    m_drawn.wakeAll();
    if (held) {
        QMetaObject::invokeMethod(this, [this] { runFrame(); }, Qt::QueuedConnection);
    }
    if (m_item)
        QMetaObject::invokeMethod(m_item, &QQuickItem::update, Qt::QueuedConnection);
    return waiting;
}

void QtQuickSurface::traceScene(const char *what)
{
    if (!m_trace)
        return;
    QMutexLocker lock(&m_mutex);
    std::fprintf(stderr, "scene %s at %.1f ready %d pending %d held %d yielded %d\n", what, m_clock.nsecsElapsed() / 1e6,
                 int(m_ready.size()), int(m_pending.size()), int(m_held), m_yielded);
}

QtQuickSurface::Frame QtQuickSurface::take()
{
    QMutexLocker lock(&m_mutex);
    if (m_trace)
        std::fprintf(stderr, "scene sync at %.1f ready %d pending %d held %d\n", m_clock.nsecsElapsed() / 1e6,
                     int(m_ready.size()), int(m_pending.size()), int(m_held));
    if (!m_ready.empty()) {
        if (m_trace)
            traceTaken(m_ready.front(), false);
        m_shown = m_ready.front();
        m_ready.erase(m_ready.begin());
        // Another frame waits: the scene has to render again for it.
        if (!m_ready.empty() && m_item)
            QMetaObject::invokeMethod(m_item, &QQuickItem::update, Qt::QueuedConnection);
        // The buffers replaced before this frame are out of the scene now.
        m_retiredFree = true;
        // A frame that waited for this one to be taken can be drawn now.
        if (std::exchange(m_held, false))
            QMetaObject::invokeMethod(this, [this] { runFrame(); }, Qt::QueuedConnection);
    }
    if (m_shown < 0)
        return {};
    return {m_buffers[m_shown].texture, m_buffers[m_shown].size, m_overlayImage, m_overlayRect, m_overlayVersion};
}

// One line per frame: how long each step took, in ms.  held: the frame waited
// for the GPU before it began; script: the page's frame, up to present();
// gl: until the GL thread had run it; gpu: until the GPU had drawn it;
// wait: until the scene took it; since: since the scene took the one before.
void QtQuickSurface::traceTaken(int index, bool dropped)
{
    if (index >= int(m_traces.size()))
        return;
    const Trace &t = m_traces[size_t(index)];
    const qint64 now = m_clock.nsecsElapsed();
    const auto ms = [](qint64 from, qint64 to) { return from && to ? (to - from) / 1e6 : -1.0; };
    std::fprintf(stderr, "frame %s at %.1f held %.1f script %.1f gl %.1f gpu %.1f wait %.1f since %.1f\n",
                 dropped ? "dropped" : "shown", now / 1e6, t.held / 1e6, ms(t.begin, t.present), ms(t.present, t.fenced),
                 ms(t.fenced, t.drawn), ms(t.drawn, now), dropped ? -1.0 : ms(m_lastTaken, now));
    if (!dropped)
        m_lastTaken = now;
}

QImage QtQuickSurface::grab()
{
    QImage image;
    Buffer buffer;
    m_queue->run([&] {
        if (!m_context)
            return;
        // Everything queued is drawn: the newest frame is complete.
        m_context->functions()->glFinish();
        publishDrawn();
        {
            QMutexLocker lock(&m_mutex);
            // The newest complete frame, or the one the scene graph shows.
            const int newest = !m_ready.empty() ? m_ready.back() : m_shown;
            if (newest < 0)
                return;
            buffer = m_buffers[newest];
        }
        // In the sharing context, so that the page's state stays as it is.
        if (!m_sharer->makeCurrent(m_offscreen))
            return;
        image = QImage(buffer.size, QImage::Format_RGBA8888_Premultiplied);
        QOpenGLExtraFunctions *f = m_sharer->extraFunctions();
        GLuint framebuffer = 0;
        f->glGenFramebuffers(1, &framebuffer);
        f->glBindFramebuffer(GL_READ_FRAMEBUFFER, framebuffer);
        f->glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, buffer.texture, 0);
        f->glPixelStorei(GL_PACK_ALIGNMENT, 4);
        f->glReadPixels(0, 0, buffer.size.width(), buffer.size.height(), GL_RGBA, GL_UNSIGNED_BYTE, image.bits());
        f->glBindFramebuffer(GL_READ_FRAMEBUFFER, 0);
        f->glDeleteFramebuffers(1, &framebuffer);
        m_context->makeCurrent(m_offscreen);
    });
    if (image.isNull())
        return image;
    ewgl::limitToAlpha(image);
    image = ewgl::flippedVertically(image);
    QImage overlay;
    QRectF overlayRect;
    {
        QMutexLocker lock(&m_mutex);
        overlay = m_overlayImage;
        overlayRect = m_overlayRect;
    }
    if (!overlay.isNull() && !m_size.isEmpty()) {
        const double scale = buffer.size.width() / m_size.width();
        QPainter painter(&image);
        painter.setRenderHint(QPainter::SmoothPixmapTransform);
        painter.drawImage(QRectF(overlayRect.topLeft() * scale, overlayRect.size() * scale), overlay);
    }
    return image;
}

void QtQuickSurface::requestFrame(std::function<void()> callback)
{
    m_frame = std::move(callback);
    m_frameWaiting = true;
    // The scene paces the frames: the item posts runFrame() once per frame of
    // the scene.  The timer is for a scene that does not render; out of sight
    // the map only has to keep up, slowly.
    const bool visible = m_sceneVisible;
    const double interval = m_frameInterval;
    if (visible && interval > 0) {
        // A limited rate is paced here, by the timer: the frame runs when its
        // time has come, whether the scene renders or not.
        // While the frames follow the application's changes, the next change
        // is expected in about one interval, a little early or late: the
        // timer waits for it somewhat longer than that.  Without it, a change
        // that came a moment late would miss its frame and share the next.
        const double waited = m_sinceFrame.isValid() ? m_sinceFrame.nsecsElapsed() / 1e6 : interval;
        m_frameWaiting = false;
        m_fallback.setTimerType(Qt::PreciseTimer);
        m_fallback.start(int(std::max(0.0, interval * (m_followed ? 1.4 : 1.0) - waited)));
        return;
    }
    if (visible && m_item) {
        QMetaObject::invokeMethod(m_item, [item = m_item] {
            if (item && item->window())
                item->window()->update();
        }, Qt::QueuedConnection);
    }
    m_fallback.start(visible ? 100 : 1000);
}

void QtQuickSurface::followChange()
{
    const double interval = m_frameInterval;
    if (interval <= 0 || !m_frame || !m_fallback.isActive() || !m_sceneVisible || !m_sinceFrame.isValid())
        return;
    if (m_sinceFrame.nsecsElapsed() / 1e6 >= interval * 0.6) {
        m_followed = true;
        runFrame();
    }
}

bool QtQuickSurface::claimFrame()
{
    return m_frameWaiting.exchange(false);
}

void QtQuickSurface::runFrame()
{
    // The GPU is two frames behind: the page's next frame waits until it has
    // drawn one of them.  Without this the page, which nothing else holds
    // back, gets further and further ahead of a GPU that other processes
    // keep busy, until there is no buffer left and it has to wait for all of
    // them at once.
    // While the scene renders, the frames it has not taken yet count too, up
    // to three in all: more would replace one of them unseen.  On a GPU that
    // cannot keep up (the Raspberry Pi 4, docs/rpi4.md) four frames in ten
    // were drawn and never shown, and the GPU time they took was missing for
    // the ones that were.  With two in all, a frame often began only when the
    // scene had taken the last one and was ready a display period late.
    if (m_frame) {
        QMutexLocker lock(&m_mutex);
        const bool tooFar = m_sceneVisible ? m_pending.size() + m_ready.size() >= 3 : m_pending.size() >= 2;
        if (tooFar) {
            m_fallback.stop();
            if (m_trace && !m_held)
                m_heldSince = m_clock.nsecsElapsed();
            m_held = true;
            return;
        }
        if (m_trace) {
            m_frameHeld = m_heldSince ? m_clock.nsecsElapsed() - m_heldSince : 0;
            m_heldSince = 0;
            m_frameBegin = m_clock.nsecsElapsed();
        }
        m_held = false;
    }
    m_fallback.stop();
    m_frameWaiting = false;
    m_sinceFrame.start();
    if (auto frame = std::exchange(m_frame, nullptr))
        frame();
}

} // namespace ewgl
