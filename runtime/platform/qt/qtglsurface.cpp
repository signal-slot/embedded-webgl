#include "platform/qt/qtglsurface.h"
#include "platform/qt/qtcompat.h"

#include <QEvent>
#include <QOpenGLContext>
#include <QOpenGLExtraFunctions>
#include <QOpenGLTextureBlitter>
#include <QPainter>
#include <QThread>
#include <QTimer>
#include <QWindow>

#include <algorithm>
#include <cstring>

namespace ewgl {

namespace {

QSurfaceFormat surfaceFormat()
{
    // WebGL 2 calls go straight to OpenGL ES 3.0, without ANGLE.  The map is
    // drawn into a framebuffer object of the runtime, so the surface itself
    // needs neither depth nor stencil.
    QSurfaceFormat format;
    format.setRenderableType(QSurfaceFormat::OpenGLES);
    format.setVersion(3, 0);
    format.setSwapInterval(1);
    return format;
}

} // namespace

QtGlSurface::QtGlSurface(QWindow *window) : m_window(window), m_queue(std::make_unique<GlQueue>())
{
    m_offscreen.setFormat(surfaceFormat());
    if (m_window) {
        m_window->setSurfaceType(QSurface::OpenGLSurface);
        m_window->setFormat(surfaceFormat());
        m_window->installEventFilter(this);
    }
}

QtGlSurface::~QtGlSurface()
{
    if (m_showThread) {
        {
            std::lock_guard lock(m_showMutex);
            m_stop = true;
        }
        m_showWake.notify_all();
        m_showThread->wait();
        m_showThread.reset();
    }
    destroyGlContext();
    m_queue->run([this] {
        if (m_presenter && m_presenter->makeCurrent(&m_offscreen)) {
            QOpenGLExtraFunctions *f = m_presenter->extraFunctions();
            if (m_readFramebuffer)
                f->glDeleteFramebuffers(1, &m_readFramebuffer);
            for (const Pooled &pooled : m_pool) {
                if (pooled.texture)
                    f->glDeleteTextures(1, &pooled.texture);
            }
            if (m_next.sync)
                m_deadSyncs.push_back(m_next.sync);
            for (void *sync : m_deadSyncs)
                f->glDeleteSync(static_cast<GLsync>(sync));
            m_presenter->doneCurrent();
        }
        m_presenter.reset();
    });
    if (GlQueue::current() == m_queue.get())
        GlQueue::makeCurrent(nullptr);
    m_queue.reset();
}

// On the GL thread.
bool QtGlSurface::ensurePresenter()
{
    if (m_presenter)
        return true;
    auto presenter = std::make_unique<QOpenGLContext>();
    presenter->setFormat(surfaceFormat());
    if (!presenter->create() || !presenter->isOpenGLES())
        return false;
    m_presenter = std::move(presenter);
    return true;
}

EglShare QtGlSurface::eglShare()
{
    if (!m_offscreen.isValid())
        m_offscreen.create();
    EglShare share;
    m_queue->run([&] {
        if (ensurePresenter())
            share = eglShareOf(m_presenter.get());
    });
    return share;
}

bool QtGlSurface::createGlContext()
{
    destroyGlContext();
    if (!m_offscreen.isValid())
        m_offscreen.create();
    GlQueue::makeCurrent(m_queue.get());
    bool made = false;
    m_queue->run([&] {
        if (!ensurePresenter())
            return;
        auto context = std::make_unique<QOpenGLContext>();
        context->setFormat(surfaceFormat());
        context->setShareContext(m_presenter.get());
        // The context is current on the offscreen surface: drawing into a
        // framebuffer object does not depend on the surface, and a window may not
        // be exposed yet, or any more.
        if (!context->create() || !context->isOpenGLES() || !context->makeCurrent(&m_offscreen))
            return;
        Gl functions;
        if (functions.load([&context](const char *name) {
                return strncmp(name, "ewgl", 4) ? reinterpret_cast<void *>(context->getProcAddress(name)) : nullptr;
            }))
            return;
        m_queue->setFunctions(functions);
        m_context = std::move(context);
        made = true;
    });
    m_queue->reset();
    return made;
}

void QtGlSurface::destroyGlContext()
{
    if (!m_context)
        return;
    m_queue->run([this] {
        if (m_context->makeCurrent(&m_offscreen))
            m_queue->deleteNames();
        m_context->doneCurrent();
        m_context.reset();
    });
    m_queue->reset();
    m_texture = 0;
    m_drawing = -1;
}

void QtGlSurface::activate()
{
    GlQueue::makeCurrent(m_queue.get());
}

void *QtGlSurface::glFunction(const char *name)
{
    return m_context ? GlQueue::function(name) : nullptr;
}

void QtGlSurface::present(unsigned texture, int width, int height)
{
    show(texture, width, height, nullptr);
}

void QtGlSurface::presentShared(unsigned texture, int width, int height, void *sync)
{
    show(texture, width, height, sync);
}

void QtGlSurface::show(unsigned texture, int width, int height, void *given)
{
    m_texture = texture;
    m_width = width;
    m_height = height;
    m_drawing = -1;
    if (!m_context || !m_window) {
        if (given) {
            std::lock_guard lock(m_showMutex);
            m_deadSyncs.push_back(given);
        }
        // No window shows the frame, but the GL thread still has to run its
        // calls now: left in the queue, they wait for a call that needs a
        // result, and a call the GL thread refuses is found that much later
        // (docs/glthread.md, 2.4).
        if (m_context)
            m_queue->flush();
        return;
    }
    if (!m_showThread) {
        paintOverlay();
        m_showThread.reset(QThread::create([this] { showLoop(); }));
        m_showThread->setObjectName(QStringLiteral("show"));
        m_showThread->start();
    }
    ++m_inFlight;
    // The thread that shows the frame reads the texture from another context,
    // and must not before the GPU has drawn the frame: the fence tells it.
    // A frame that was drawn in a context of eglShare() brings its fence.
    m_queue->post([this, texture, width, height, given] {
        QOpenGLExtraFunctions *f = m_context->extraFunctions();
        GLsync sync = static_cast<GLsync>(given);
        if (!sync) {
            sync = f->glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
            f->glFlush();
        }
        std::vector<void *> dead;
        bool replaced = false;
        {
            std::lock_guard lock(m_showMutex);
            if (m_next.texture) {
                // The frame before was not taken yet: this one is shown instead.
                if (m_next.sync)
                    m_deadSyncs.push_back(m_next.sync);
                replaced = true;
            }
            m_next = {texture, width, height, sync};
            dead.swap(m_deadSyncs);
        }
        for (void *old : dead)
            f->glDeleteSync(static_cast<GLsync>(old));
        if (replaced) {
            --m_inFlight;
            QMetaObject::invokeMethod(this, [this] { frameShown(); }, Qt::QueuedConnection);
        }
        m_showWake.notify_all();
    }, "present");
    m_queue->flush();
}

// The page draws into a texture that nobody shows: not the frame that waits
// for the thread, not the one it is showing, and not the one shown last,
// which the window may need again.
unsigned QtGlSurface::drawingTexture(int width, int height, bool alpha)
{
    if (!m_context || !m_window)
        return 0;
    if (m_drawing >= 0) {
        const Pooled &pooled = m_pool[size_t(m_drawing)];
        if (pooled.width == width && pooled.height == height && pooled.alpha == alpha)
            return pooled.texture;
        m_drawing = -1;
    }
    int index = -1;
    {
        std::lock_guard lock(m_showMutex);
        const auto used = [this](unsigned texture) {
            return texture && (texture == m_next.texture || texture == m_showing || texture == m_last.texture);
        };
        // One that fits, if there is one: no new storage then.
        for (int i = 0; i < int(m_pool.size()); ++i) {
            const Pooled &pooled = m_pool[size_t(i)];
            if (used(pooled.texture))
                continue;
            const bool fits = pooled.texture && pooled.width == width && pooled.height == height && pooled.alpha == alpha;
            if (index < 0 || fits)
                index = i;
            if (fits)
                break;
        }
    }
    if (index < 0) {
        m_pool.push_back(Pooled());
        index = int(m_pool.size()) - 1;
    }
    Pooled &pooled = m_pool[size_t(index)];
    if (!pooled.texture || pooled.width != width || pooled.height != height || pooled.alpha != alpha) {
        const GLuint old = pooled.texture;
        GLuint texture = 0;
        m_queue->run([&] {
            // In the page's context, whose state the page keeps: the binding goes back.
            QOpenGLExtraFunctions *f = m_context->extraFunctions();
            GLint bound = 0;
            f->glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
            if (old)
                f->glDeleteTextures(1, &old);
            f->glGenTextures(1, &texture);
            f->glBindTexture(GL_TEXTURE_2D, texture);
            f->glTexStorage2D(GL_TEXTURE_2D, 1, alpha ? GL_RGBA8 : GL_RGB8, width, height);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            f->glBindTexture(GL_TEXTURE_2D, GLuint(bound));
        }, "drawingTexture");
        pooled = {texture, width, height, alpha};
    }
    m_drawing = index;
    return pooled.texture;
}

// Paints the overlay into an image of the window's resolution, for the
// thread that shows the frames to draw over them.  It changes seldom: when
// the attribution does, or the size of the window.
void QtGlSurface::paintOverlay()
{
    if (!m_window)
        return;
    QImage image;
    QRect rect;
    const QSize pixels = m_window->size() * m_window->devicePixelRatio();
    if (m_overlay && !pixels.isEmpty()) {
        image = QImage(pixels, QImage::Format_RGBA8888_Premultiplied);
        image.fill(Qt::transparent);
        QPainter painter(&image);
        painter.setRenderHint(QPainter::Antialiasing);
        painter.setRenderHint(QPainter::SmoothPixmapTransform);
        painter.scale(m_window->devicePixelRatio(), m_window->devicePixelRatio());
        m_overlay(painter, QSizeF(m_window->size()));
        painter.end();
        // Only what was painted: the logo and the attribution take up a small
        // part of the window.
        rect = paintedRect(image);
        image = rect.isEmpty() ? QImage() : image.copy(rect);
    }
    {
        std::lock_guard lock(m_showMutex);
        m_overlayImage = image;
        m_overlayRect = rect;
        ++m_overlayVersion;
        m_repaint = true;
    }
    m_showWake.notify_all();
}

// The thread that shows the frames on the window.  It has a context of its
// own, which is current on the window only.
void QtGlSurface::showLoop()
{
    QOpenGLContext context;
    context.setFormat(m_window->requestedFormat());
    context.setShareContext(m_presenter.get());
    if (!context.create())
        return;
    QOpenGLTextureBlitter blitter;
    GLuint readFramebuffer = 0, overlayTexture = 0;
    QImage overlay;
    QRect overlayRect;
    int overlayVersion = -1;
    bool overlayChanged = false;
    long shown = 0, notShown = 0; // frames of the page that reached the window, and that did not
    for (;;) {
        Shot shot;
        bool fresh = false;
        {
            std::unique_lock lock(m_showMutex);
            m_showWake.wait(lock, [this] { return m_stop || m_next.texture || m_repaint; });
            if (m_stop)
                break;
            if (m_next.texture) {
                shot = std::exchange(m_next, Shot());
                fresh = true;
            } else {
                shot = m_last;
            }
            m_repaint = false;
            m_showing = shot.texture;
            if (overlayVersion != m_overlayVersion) {
                overlayVersion = m_overlayVersion;
                overlay = m_overlayImage;
                overlayRect = m_overlayRect;
                overlayChanged = true;
            }
        }
        bool waited = false;
        if (shot.texture && m_window->isExposed() && context.makeCurrent(m_window)) {
            QOpenGLExtraFunctions *f = context.extraFunctions();
            if (shot.sync) {
                // A second is far more than a frame takes; then it is shown as it is.
                f->glClientWaitSync(static_cast<GLsync>(shot.sync), 0, 1000000000);
                f->glDeleteSync(static_cast<GLsync>(shot.sync));
                waited = true;
            }
            const QSize target = m_window->size() * m_window->devicePixelRatio();
            if (!readFramebuffer)
                f->glGenFramebuffers(1, &readFramebuffer);
            f->glBindFramebuffer(GL_READ_FRAMEBUFFER, readFramebuffer);
            f->glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, shot.texture, 0);
            f->glBindFramebuffer(GL_DRAW_FRAMEBUFFER, context.defaultFramebufferObject());
            if (f->glCheckFramebufferStatus(GL_READ_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE) {
                f->glBlitFramebuffer(0, 0, shot.width, shot.height, 0, 0, target.width(), target.height(), GL_COLOR_BUFFER_BIT,
                                     target == QSize(shot.width, shot.height) ? GL_NEAREST : GL_LINEAR);
                if (overlayChanged) {
                    overlayChanged = false;
                    if (overlayTexture)
                        f->glDeleteTextures(1, &overlayTexture);
                    overlayTexture = 0;
                    if (!overlay.isNull()) {
                        f->glGenTextures(1, &overlayTexture);
                        f->glBindTexture(GL_TEXTURE_2D, overlayTexture);
                        f->glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
                        f->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, overlay.width(), overlay.height(), 0, GL_RGBA, GL_UNSIGNED_BYTE,
                                        overlay.constBits());
                        f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
                        f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
                        f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
                        f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
                    }
                    overlay = QImage();
                }
                if (overlayTexture) {
                    if (!blitter.isCreated())
                        blitter.create();
                    f->glBindFramebuffer(GL_FRAMEBUFFER, context.defaultFramebufferObject());
                    f->glViewport(0, 0, target.width(), target.height());
                    f->glEnable(GL_BLEND);
                    f->glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA); // premultiplied
                    blitter.bind(GL_TEXTURE_2D);
                    blitter.blit(overlayTexture, QOpenGLTextureBlitter::targetTransform(overlayRect, QRect(QPoint(), target)),
                                 QOpenGLTextureBlitter::OriginTopLeft);
                    blitter.release();
                    f->glDisable(GL_BLEND);
                }
                context.swapBuffers(m_window);
                if (fresh)
                    ++shown;
            } else if (fresh) {
                ++notShown;
            }
        } else if (fresh) {
            ++notShown;
        }
        {
            std::lock_guard lock(m_showMutex);
            if (shot.sync && !waited)
                m_deadSyncs.push_back(shot.sync);
            if (shot.texture)
                m_last = {shot.texture, shot.width, shot.height, nullptr};
            m_showing = 0;
        }
        if (fresh) {
            --m_inFlight;
            QMetaObject::invokeMethod(this, [this] { frameShown(); }, Qt::QueuedConnection);
        }
    }
    if (qEnvironmentVariableIsSet("EWGL_GLQUEUE_STATS"))
        fprintf(stderr, "show thread: %ld frames shown, %ld not shown (the window was not exposed)\n", shown, notShown);
    if (context.makeCurrent(m_window)) {
        QOpenGLExtraFunctions *f = context.extraFunctions();
        if (readFramebuffer)
            f->glDeleteFramebuffers(1, &readFramebuffer);
        if (overlayTexture)
            f->glDeleteTextures(1, &overlayTexture);
        blitter.destroy();
        context.doneCurrent();
    }
}

// On the GL thread, with the reading context current: the frame as the
// source of a read.
bool QtGlSurface::attachFrame()
{
    QOpenGLExtraFunctions *f = m_presenter->extraFunctions();
    if (!m_readFramebuffer)
        f->glGenFramebuffers(1, &m_readFramebuffer);
    f->glBindFramebuffer(GL_READ_FRAMEBUFFER, m_readFramebuffer);
    f->glFramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, m_texture, 0);
    return f->glCheckFramebufferStatus(GL_READ_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
}

QImage QtGlSurface::grab()
{
    if (!m_context || !m_texture)
        return {};
    QImage image(m_width, m_height, QImage::Format_RGBA8888_Premultiplied);
    image.fill(Qt::transparent);
    m_queue->run([&] {
        m_context->functions()->glFlush();
        if (!m_presenter->makeCurrent(&m_offscreen))
            return;
        if (attachFrame()) {
            QOpenGLExtraFunctions *f = m_presenter->extraFunctions();
            f->glPixelStorei(GL_PACK_ALIGNMENT, 4);
            f->glReadPixels(0, 0, m_width, m_height, GL_RGBA, GL_UNSIGNED_BYTE, image.bits());
        }
        m_context->makeCurrent(&m_offscreen);
    });
    ewgl::limitToAlpha(image);
    image = ewgl::flippedVertically(image);
    if (m_overlay) {
        // Without a window a CSS pixel is a pixel of the frame.
        const QSizeF size = m_window ? QSizeF(m_window->size()) : QSizeF(image.size());
        QPainter painter(&image);
        painter.scale(image.width() / size.width(), image.height() / size.height());
        m_overlay(painter, size);
    }
    return image;
}

void QtGlSurface::requestFrame(std::function<void()> callback)
{
    m_frame = std::move(callback);
    askForFrame();
}

// The frame that waits runs with the window's next update, or, when nothing
// is visible, by a timer: frames are still needed then, for the map to load.
void QtGlSurface::askForFrame()
{
    if (!m_frame)
        return;
    if (m_window && m_window->isExposed()) {
        // One frame is being shown and another waits for it: a third would
        // only replace the one that waits.  The page goes on when the display
        // has taken a frame.
        if (m_inFlight >= 2) {
            m_held = true;
            return;
        }
        if (!m_frameRequested) {
            m_frameRequested = true;
            m_window->requestUpdate();
        }
    } else {
        QTimer::singleShot(m_frameInterval, this, &QtGlSurface::runFrame);
    }
}

void QtGlSurface::frameShown()
{
    if (std::exchange(m_held, false))
        askForFrame();
}

void QtGlSurface::runFrame()
{
    m_frameRequested = false;
    m_held = false;
    if (auto frame = std::exchange(m_frame, nullptr))
        frame();
}

bool QtGlSurface::eventFilter(QObject *watched, QEvent *event)
{
    if (watched == m_window) {
        if (event->type() == QEvent::UpdateRequest) {
            runFrame();
        } else if (event->type() == QEvent::Resize) {
            if (m_showThread)
                paintOverlay();
        } else if (event->type() == QEvent::Expose && m_window->isExposed()) {
            // The window shows what was drawn last, and a frame that was waiting goes on.
            {
                std::lock_guard lock(m_showMutex);
                m_repaint = true;
            }
            m_showWake.notify_all();
            if (m_frame && !m_frameRequested && !m_held) {
                m_frameRequested = true;
                m_window->requestUpdate();
            }
        } else if (event->type() == QEvent::Expose && m_frame) {
            // The window went out of sight (hidden, covered, the screen locked)
            // while a frame was waiting for the display.  The display will not
            // ask for it; the timer does, so that the map goes on loading.
            m_frameRequested = false;
            m_held = false;
            QTimer::singleShot(m_frameInterval, this, &QtGlSurface::runFrame);
        }
    }
    return QObject::eventFilter(watched, event);
}

} // namespace ewgl
