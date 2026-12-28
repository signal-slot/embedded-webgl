#include "platform/native/eglsurface.h"

#include "webgl/glqueue.h"

#include <EGL/egl.h>
#include <EGL/eglext.h>

#include <algorithm>
#include <cstring>
#include <utility>

// YakoGL's switch (its issue 31691): with it on, a frame drawn into a texture
// stays open while the thread's context changes, and goes to the GPU as one
// job.  It returns 1 when the driver's back end does that.  Other drivers and
// older YakoGL do not have the function: the symbol is weak and then null.
extern "C" int egl_set_open_frame_parks(int on) __attribute__((weak));

namespace ewgl {

// The OpenGL ES functions the surface calls itself, in its own contexts: the
// runtime does not link against an OpenGL library (webgl/gl.h).
struct EglSurface::Egl {
#define EWGL_SURFACE_GL(X)                                                     \
    X(void, GenTextures, (GLsizei, GLuint *))                                  \
    X(void, DeleteTextures, (GLsizei, const GLuint *))                         \
    X(void, BindTexture, (GLenum, GLuint))                                     \
    X(void, TexStorage2D, (GLenum, GLsizei, GLenum, GLsizei, GLsizei))         \
    X(void, TexParameteri, (GLenum, GLenum, GLint))                            \
    X(void, GetIntegerv, (GLenum, GLint *))                                    \
    X(GLsync, FenceSync, (GLenum, GLbitfield))                                 \
    X(GLenum, ClientWaitSync, (GLsync, GLbitfield, GLuint64))                  \
    X(void, DeleteSync, (GLsync))                                              \
    X(void, Flush, ())                                                         \
    X(void, Finish, ())                                                        \
    X(void, GenFramebuffers, (GLsizei, GLuint *))                              \
    X(void, DeleteFramebuffers, (GLsizei, const GLuint *))                     \
    X(void, BindFramebuffer, (GLenum, GLuint))                                 \
    X(void, FramebufferTexture2D, (GLenum, GLenum, GLenum, GLuint, GLint))     \
    X(void, PixelStorei, (GLenum, GLint))                                      \
    X(void, ReadPixels, (GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *))
#define X(result, name, args) result (*name) args = nullptr;
    EWGL_SURFACE_GL(X)
#undef X
    // Null when every function was found, else the name of one that is missing.
    const char *load()
    {
#define X(result, name, args)                                                     \
    name = reinterpret_cast<result (*) args>(eglGetProcAddress("gl" #name));      \
    if (!name)                                                                    \
        return "gl" #name;
        EWGL_SURFACE_GL(X)
#undef X
        return nullptr;
    }
#undef EWGL_SURFACE_GL
};

namespace {

bool hasExtension(const char *list, const char *name)
{
    if (!list)
        return false;
    const size_t length = strlen(name);
    for (const char *at = strstr(list, name); at; at = strstr(at + length, name)) {
        if ((at == list || at[-1] == ' ') && (at[length] == ' ' || at[length] == '\0'))
            return true;
    }
    return false;
}

std::string eglError(const char *what)
{
    char code[16];
    snprintf(code, sizeof code, "0x%04x", unsigned(eglGetError()));
    return std::string(what) + " failed (EGL error " + code + ")";
}

} // namespace

EglScene EglScene::current()
{
    const EGLContext context = eglGetCurrentContext();
    if (context == EGL_NO_CONTEXT)
        return {};
    return {eglGetCurrentDisplay(), context};
}

EglSurface::EglSurface(EventLoop &loop, EglScene scene)
    : m_loop(loop), m_scene(scene), m_egl(std::make_unique<Egl>()), m_queue(std::make_unique<GlQueue>())
{
    m_queue->setPoll([this] {
        bool again = publishDrawn();
        if (m_glThreadScene) {
            again = m_glThreadScene() || again;
            // The queue runs the page's calls in the page's context.
            if (m_context && eglGetCurrentContext() != m_context)
                makeCurrent(m_context);
        }
        return again;
    });
}

void EglSurface::runOnGlThread(const std::function<void()> &task)
{
    m_queue->run(task, "runOnGlThread");
}

void EglSurface::setScene(EglScene scene)
{
    m_queue->run([&] {
        m_scene = scene;
        m_sceneOnGlThread = true;
    }, "setScene");
}

void EglSurface::setGlThreadScene(std::function<bool()> scene)
{
    m_queue->run([&] { m_glThreadScene = std::move(scene); }, "setGlThreadScene");
}

EglSurface::~EglSurface()
{
    *m_alive = false;
    m_queue->setPoll(nullptr);
    destroyGlContext();
    m_queue->run([this] {
        if (m_sharer && makeCurrent(m_sharer)) {
            std::lock_guard lock(m_mutex);
            for (const Pending &pending : m_pending) {
                if (pending.sync)
                    m_egl->DeleteSync(static_cast<GLsync>(pending.sync));
            }
            m_pending.clear();
            for (const std::vector<Buffer> *buffers : {&m_buffers, &m_retired}) {
                for (const Buffer &buffer : *buffers) {
                    if (buffer.texture)
                        m_egl->DeleteTextures(1, &buffer.texture);
                }
            }
            m_buffers.clear();
            m_retired.clear();
            m_ready.clear();
            m_shown = -1;
        }
        if (m_display) {
            eglMakeCurrent(m_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            if (m_sharer && !m_sceneOnGlThread)
                eglDestroyContext(m_display, m_sharer);
            if (m_pbuffer)
                eglDestroySurface(m_display, m_pbuffer);
        }
        m_sharer = nullptr;
        m_pbuffer = nullptr;
        // The thread's state in EGL goes with the thread; a display of the
        // surface's own stays initialized, as others in the process may use
        // the same one (EGL counts no references).
        eglReleaseThread();
    });
    if (GlQueue::current() == m_queue.get())
        GlQueue::makeCurrent(nullptr);
    m_queue.reset();
}

// On the GL thread.
bool EglSurface::makeCurrent(void *context)
{
    const EGLSurface surface = m_pbuffer ? static_cast<EGLSurface>(m_pbuffer) : EGL_NO_SURFACE;
    return eglMakeCurrent(m_display, surface, surface, context) == EGL_TRUE;
}

// On the GL thread: the display, the configuration and the context that
// keeps the textures.
bool EglSurface::ensureSharer()
{
    if (m_sharer)
        return true;
    if (!m_display) {
        if (m_scene.display) {
            m_display = m_scene.display;
        } else {
            // No scene: a display that needs no window system when the driver has one.
            const char *client = eglQueryString(EGL_NO_DISPLAY, EGL_EXTENSIONS);
            EGLDisplay display = EGL_NO_DISPLAY;
            if (hasExtension(client, "EGL_MESA_platform_surfaceless"))
                display = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, nullptr);
            if (display == EGL_NO_DISPLAY)
                display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
            if (display == EGL_NO_DISPLAY || !eglInitialize(display, nullptr, nullptr)) {
                m_error = eglError("eglInitialize");
                return false;
            }
            m_display = display;
            m_ownDisplay = true;
        }
    }
    // The scene on the GL thread: the thread's context changes in the middle
    // of the page's frame (setBind()).  Without the switch YakoGL sends what
    // the page drew so far to the GPU at each change.
    if (m_sceneOnGlThread && egl_set_open_frame_parks)
        egl_set_open_frame_parks(1);
    // The binding of the client API belongs to this thread only.
    if (!eglBindAPI(EGL_OPENGL_ES_API)) {
        m_error = eglError("eglBindAPI(EGL_OPENGL_ES_API)");
        return false;
    }
    const char *extensions = eglQueryString(m_display, EGL_EXTENSIONS);
    EGLConfig config = nullptr; // EGL_NO_CONFIG_KHR
    bool haveConfig = false;
    if (m_scene.context) {
        EGLint type = 0;
        if (eglQueryContext(m_display, m_scene.context, EGL_CONTEXT_CLIENT_TYPE, &type) && type != EGL_OPENGL_ES_API) {
            m_error = "the scene's context is not an OpenGL ES context: its textures cannot be shared";
            return false;
        }
        // A context shares with one of the same configuration.
        EGLint id = 0, count = 0;
        if (eglQueryContext(m_display, m_scene.context, EGL_CONFIG_ID, &id) && id != 0) {
            const EGLint wanted[] = {EGL_CONFIG_ID, id, EGL_NONE};
            haveConfig = eglChooseConfig(m_display, wanted, &config, 1, &count) && count == 1;
        }
    }
    if (!haveConfig && !(m_scene.context && hasExtension(extensions, "EGL_KHR_no_config_context"))) {
        const EGLint wanted[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_RED_SIZE, 8,
                                 EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE};
        EGLint count = 0;
        if (!eglChooseConfig(m_display, wanted, &config, 1, &count) || count != 1) {
            m_error = "no EGL configuration for OpenGL ES 3";
            return false;
        }
    }
    m_config = config;
    // WebGL 2 calls go straight to OpenGL ES 3.0, without ANGLE.
    const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
    // The scene's context keeps the textures when it is on the GL thread: a
    // driver that takes the calls of one thread may also have few contexts
    // (YakoGL has two by default).
    const EGLContext sharer = m_sceneOnGlThread ? m_scene.context
                                                : eglCreateContext(m_display, config, m_scene.context ? m_scene.context : EGL_NO_CONTEXT, version);
    const auto dropSharer = [&] {
        if (!m_sceneOnGlThread)
            eglDestroyContext(m_display, sharer);
    };
    if (sharer == EGL_NO_CONTEXT) {
        m_error = eglError(m_scene.context ? "eglCreateContext (OpenGL ES 3, sharing with the scene)" : "eglCreateContext (OpenGL ES 3)");
        return false;
    }
    // The contexts draw into framebuffer objects only.  Where a context
    // cannot be current without a surface, a small one that is never drawn on.
    if (!hasExtension(extensions, "EGL_KHR_surfaceless_context")) {
        const EGLint size[] = {EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE};
        m_pbuffer = config ? eglCreatePbufferSurface(m_display, config, size) : EGL_NO_SURFACE;
        if (!m_pbuffer) {
            m_error = "the EGL context cannot be current without a surface, and no surface could be made for it";
            dropSharer();
            return false;
        }
    }
    if (!makeCurrent(sharer)) {
        m_error = eglError("eglMakeCurrent");
        dropSharer();
        return false;
    }
    if (const char *missing = m_egl->load()) {
        m_error = std::string("the OpenGL ES driver has no ") + missing;
        eglMakeCurrent(m_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        dropSharer();
        return false;
    }
    m_sharer = sharer;
    return true;
}

bool EglSurface::createGlContext()
{
    destroyGlContext();
    GlQueue::makeCurrent(m_queue.get());
    bool made = false;
    m_queue->run([&] {
        if (!ensureSharer())
            return;
        const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
        const EGLContext context = eglCreateContext(m_display, m_config, m_sharer, version);
        if (context == EGL_NO_CONTEXT || !makeCurrent(context)) {
            m_error = eglError("making the page's OpenGL ES 3 context");
            if (context != EGL_NO_CONTEXT)
                eglDestroyContext(m_display, context);
            return;
        }
        Gl functions;
        if (const char *missing = functions.load([](const char *name) {
                return strncmp(name, "ewgl", 4) ? reinterpret_cast<void *>(eglGetProcAddress(name)) : nullptr;
            })) {
            m_error = std::string("the OpenGL ES driver has no ") + missing;
            eglMakeCurrent(m_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            eglDestroyContext(m_display, context);
            return;
        }
        m_queue->setFunctions(functions);
        m_context = context;
        made = true;
    });
    m_queue->reset();
    m_drawing = -1;
    return made;
}

void EglSurface::destroyGlContext()
{
    if (!m_context)
        return;
    m_queue->run([this] {
        if (makeCurrent(m_context))
            m_queue->deleteNames();
        // The frames this context was still drawing are not waited for any longer.
        {
            std::lock_guard lock(m_mutex);
            for (const Pending &pending : m_pending) {
                if (pending.sync)
                    m_egl->DeleteSync(static_cast<GLsync>(pending.sync));
            }
            m_pending.clear();
        }
        eglMakeCurrent(m_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        eglDestroyContext(m_display, m_context);
        m_context = nullptr;
    });
    m_drawn.notify_all();
    m_queue->reset();
    // The textures stay (they are the sharing context's too); a new context
    // asks for one again.
    m_drawing = -1;
}

EglShare EglSurface::eglShare()
{
    EglShare share;
    m_queue->run([&] {
        const bool had = m_sharer != nullptr;
        if (!ensureSharer())
            return;
        // Made just now, it is current on the GL thread, which has no use for it yet.
        if (!had)
            eglMakeCurrent(m_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        share = {m_display, m_sharer, m_config};
    });
    return share;
}

void EglSurface::activate()
{
    GlQueue::makeCurrent(m_queue.get());
}

void *EglSurface::glFunction(const char *name)
{
    return m_context ? GlQueue::function(name) : nullptr;
}

void EglSurface::post(std::function<void()> task, double delayMs)
{
    m_loop.postFromAnyThread([alive = m_alive, task = std::move(task)] {
        if (*alive)
            task();
    }, delayMs);
}

unsigned EglSurface::drawingTexture(int width, int height, bool alpha)
{
    if (!m_context)
        return 0;
    m_frameWidth = width;
    m_frameHeight = height;
    std::unique_lock lock(m_mutex);
    if (m_drawing >= 0) {
        const Buffer &buffer = m_buffers[size_t(m_drawing)];
        if (buffer.width == width && buffer.height == height && buffer.alpha == alpha)
            return buffer.texture;
        m_drawing = -1;
    }
    // A buffer nobody uses: not the one the scene shows, not the ones that
    // wait for it, and none the GPU is still drawing.  Mostly there are three
    // or four; a GPU that is behind by several frames gets more, up to a
    // limit, and then this thread does wait.  With setMaximumBuffers() it
    // waits at that number, as long as it takes.
    const auto drawing = [this](int index) {
        return std::any_of(m_pending.begin(), m_pending.end(), [index](const Pending &pending) { return pending.index == index; });
    };
    const auto waiting = [this](int index) { return std::find(m_ready.begin(), m_ready.end(), index) != m_ready.end(); };
    int index = -1;
    std::vector<unsigned> retired;
    for (int attempt = 0; index < 0; ++attempt) {
        freeRetired(retired);
        for (int i = 0; i < int(m_buffers.size()) && index < 0; ++i) {
            if (i != m_shown && !waiting(i) && !drawing(i))
                index = i;
        }
        if (index < 0 && (m_maximumBuffers > 0 ? m_buffers.size() < m_maximumBuffers : m_buffers.size() < 8 || attempt > 0)) {
            m_buffers.push_back(Buffer());
            index = int(m_buffers.size()) - 1;
        }
        if (index < 0) {
            // Not with the mutex held: the GL thread takes it to hand frames over.
            lock.unlock();
            m_queue->flush();
            lock.lock();
            m_drawn.wait_for(lock, std::chrono::seconds(1));
        }
    }
    Buffer &buffer = m_buffers[size_t(index)];
    if ((buffer.width != width || buffer.height != height || buffer.alpha != alpha) && buffer.texture) {
        m_retired.push_back(buffer);
        buffer = Buffer();
    }
    const bool make = !buffer.texture;
    lock.unlock();
    if (!retired.empty()) {
        m_queue->post([this, retired] {
            if (m_context)
                m_egl->DeleteTextures(GLsizei(retired.size()), retired.data());
        });
    }
    GLuint texture = 0;
    if (make) {
        m_queue->run([&] {
            // In the page's context, whose state the page keeps: the binding goes back.
            GLint bound = 0;
            m_egl->GetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
            m_egl->GenTextures(1, &texture);
            m_egl->BindTexture(GL_TEXTURE_2D, texture);
            m_egl->TexStorage2D(GL_TEXTURE_2D, 1, alpha ? GL_RGBA8 : GL_RGB8, width, height);
            m_egl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            m_egl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            m_egl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            m_egl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            m_egl->BindTexture(GL_TEXTURE_2D, GLuint(bound));
        }, "drawingTexture");
    }
    lock.lock();
    // Only this thread adds buffers, so the index still names the same one.
    Buffer &chosen = m_buffers[size_t(index)];
    if (make)
        chosen = {texture, width, height, alpha};
    m_drawing = index;
    return chosen.texture;
}

void EglSurface::present(unsigned texture, int, int)
{
    int index;
    {
        std::lock_guard lock(m_mutex);
        if (!m_context || m_drawing < 0 || m_buffers[size_t(m_drawing)].texture != texture)
            return;
        index = std::exchange(m_drawing, -1);
        m_buffers[size_t(index)].number = ++m_presented;
        m_pending.push_back({index, nullptr});
    }
    // The scene samples the texture from another context, and must not before
    // the GPU has drawn the frame.  No thread waits for that: the GL thread
    // looks again until the fence says so, and hands the frame over then.
    m_queue->post([this, index] {
        const GLsync sync = m_egl->FenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
        m_egl->Flush();
        std::lock_guard lock(m_mutex);
        for (Pending &pending : m_pending) {
            if (pending.index == index && !pending.sync) {
                pending.sync = sync;
                return;
            }
        }
        // The frame is no longer waited for (the context was destroyed meanwhile).
        m_egl->DeleteSync(sync);
    }, "present");
    m_queue->flush();
}

void EglSurface::presentShared(unsigned texture, int, int, void *sync)
{
    {
        std::lock_guard lock(m_mutex);
        if (m_context && m_drawing >= 0 && m_buffers[size_t(m_drawing)].texture == texture) {
            // The frame has its sync already: the GL thread hands it over when the sync is signaled.
            m_buffers[size_t(m_drawing)].number = ++m_presented;
            m_pending.push_back({std::exchange(m_drawing, -1), sync});
            sync = nullptr;
        }
    }
    // Not a frame of this surface (the context was made anew meanwhile): only the sync is to go.
    // Else nothing but a wake-up: the GL thread looks at the syncs when it has run its tasks.
    m_queue->post([this, sync] {
        if (sync)
            m_egl->DeleteSync(static_cast<GLsync>(sync));
    }, "present");
    m_queue->flush();
}

// With the mutex held: the textures the scene no longer uses, for the caller
// to delete on the GL thread once the mutex is released.
void EglSurface::freeRetired(std::vector<unsigned> &textures)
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

// On the GL thread, with the page's context current: hands the frames the
// GPU has drawn to the scene.
bool EglSurface::publishDrawn()
{
    if (!m_context)
        return false;
    std::unique_lock lock(m_mutex);
    // The frames are drawn in their order.  Each goes to the scene, one per
    // frame of the scene: a GPU that is busy with other processes draws now
    // none in the time of a frame and now two, and the scene still shows them
    // one after the other.  It is at most two frames behind; beyond that the
    // oldest is left out.
    size_t drawn = 0;
    while (drawn < m_pending.size() && m_pending[drawn].sync
           && m_egl->ClientWaitSync(static_cast<GLsync>(m_pending[drawn].sync), 0, 0) != GL_TIMEOUT_EXPIRED)
        ++drawn;
    if (drawn == 0)
        return !m_pending.empty();
    for (size_t i = 0; i < drawn; ++i) {
        m_egl->DeleteSync(static_cast<GLsync>(m_pending[i].sync));
        m_ready.push_back(m_pending[i].index);
    }
    while (m_ready.size() > 2)
        m_ready.erase(m_ready.begin());
    m_pending.erase(m_pending.begin(), m_pending.begin() + ptrdiff_t(drawn));
    const bool held = std::exchange(m_held, false);
    const bool waiting = !m_pending.empty();
    lock.unlock();
    m_drawn.notify_all();
    if (held)
        post([this] { runFrame(); });
    update();
    return waiting;
}

EglSurface::Frame EglSurface::take()
{
    std::lock_guard lock(m_mutex);
    if (!m_ready.empty()) {
        m_shown = m_ready.front();
        m_ready.erase(m_ready.begin());
        // Another frame waits: the scene has to render again for it.
        if (!m_ready.empty())
            update();
        // The buffers replaced before this frame are out of the scene now.
        m_retiredFree = true;
        // The one it showed before is free (drawingTexture()).
        m_drawn.notify_all();
        // A frame that waited for this one to be taken can be drawn now.
        if (std::exchange(m_held, false))
            post([this] { runFrame(); });
    }
    if (m_shown < 0)
        return {};
    const Buffer &buffer = m_buffers[size_t(m_shown)];
    return {buffer.texture, buffer.width, buffer.height, buffer.number};
}

EglSurface::Image EglSurface::grab()
{
    Image image;
    m_queue->run([&] {
        if (!m_context)
            return;
        // Everything queued is drawn: the newest frame is complete.
        m_egl->Finish();
        publishDrawn();
        Buffer buffer;
        {
            std::lock_guard lock(m_mutex);
            // The newest complete frame, or the one the scene shows.
            const int newest = !m_ready.empty() ? m_ready.back() : m_shown;
            if (newest < 0)
                return;
            buffer = m_buffers[size_t(newest)];
        }
        // In the sharing context, so that the page's state stays as it is.
        if (!makeCurrent(m_sharer))
            return;
        std::vector<uint8_t> rows(size_t(buffer.width) * size_t(buffer.height) * 4);
        GLuint framebuffer = 0;
        m_egl->GenFramebuffers(1, &framebuffer);
        m_egl->BindFramebuffer(GL_READ_FRAMEBUFFER, framebuffer);
        m_egl->FramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, buffer.texture, 0);
        m_egl->PixelStorei(GL_PACK_ALIGNMENT, 4);
        m_egl->ReadPixels(0, 0, buffer.width, buffer.height, GL_RGBA, GL_UNSIGNED_BYTE, rows.data());
        m_egl->BindFramebuffer(GL_READ_FRAMEBUFFER, 0);
        m_egl->DeleteFramebuffers(1, &framebuffer);
        makeCurrent(m_context);
        // OpenGL's first row is the bottom one.
        const size_t stride = size_t(buffer.width) * 4;
        image.width = buffer.width;
        image.height = buffer.height;
        image.pixels.resize(rows.size());
        for (int y = 0; y < buffer.height; ++y)
            memcpy(&image.pixels[size_t(y) * stride], &rows[size_t(buffer.height - 1 - y) * stride], stride);
        // A page may leave colours brighter than their alpha allows; what is
        // premultiplied cannot be.
        for (size_t i = 0; i < image.pixels.size(); i += 4) {
            const uint8_t a = image.pixels[i + 3];
            if (a == 255)
                continue;
            for (size_t c = 0; c < 3; ++c)
                image.pixels[i + c] = std::min(image.pixels[i + c], a);
        }
    });
    return image;
}

void EglSurface::startFallback(double ms)
{
    const unsigned generation = ++m_fallbackGeneration;
    // Not a timer of the page: it does not count among the page's pending ones.
    post([this, generation] {
        if (generation == m_fallbackGeneration)
            runFrame();
    }, std::max(ms, 0.0));
}

void EglSurface::requestFrame(std::function<void()> callback)
{
    m_frame = std::move(callback);
    const bool visible = m_sceneVisible;
    // Without a scene nothing but a timer can pace the frames.
    const double interval = m_scene.context ? m_frameInterval.load() : (m_frameInterval > 0 ? m_frameInterval.load() : 1000.0 / 60);
    if (!m_scene.context || (visible && interval > 0)) {
        // A limited rate is paced here: the frame runs when its time has
        // come, whether the scene renders or not.
        const double waited = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - m_frameBegan).count();
        m_frameWaiting = false;
        startFallback(interval - waited);
        return;
    }
    // The scene paces the frames: sceneRendered() runs one per frame of the
    // scene.  The timer is for a scene that does not render; out of sight the
    // page only has to keep up, slowly.
    // A frame of the scene that was rendered while the page's frame still ran,
    // before this request, counts for it: the page's next frame runs at once.
    // Without this the request waits for the scene's next frame, a whole
    // period, whenever the scene is a little early; one frame of the scene
    // still starts at most one frame of the page.
    if (visible && m_sceneCredit.exchange(false)) {
        m_frameWaiting = false;
        startFallback(0);
        return;
    }
    m_frameWaiting = true;
    // The scene may have rendered between the two: its credit is taken here.
    if (visible && m_sceneCredit.exchange(false) && claimFrame()) {
        startFallback(0);
        return;
    }
    if (visible)
        update();
    startFallback(visible ? 100 : 1000);
}

void EglSurface::sceneRendered()
{
    if (!claimFrame()) {
        // No frame of the page waits: the next request may use this one (requestFrame()).
        m_sceneCredit = true;
        return;
    }
    m_loop.postFromAnyThread([alive = m_alive, this] {
        if (*alive)
            runFrame();
    });
}

void EglSurface::runFrame()
{
    // The GPU is two frames behind: the page's next frame waits until it has
    // drawn one of them.  Without this the page, which nothing else holds
    // back, gets further and further ahead of a GPU that other processes
    // keep busy, until there is no buffer left and it has to wait for all of
    // them at once.
    // While a scene renders, the frames it has not taken yet count too, up to
    // three in all: more would replace one of them unseen.
    if (m_frame) {
        std::lock_guard lock(m_mutex);
        const bool scene = m_scene.context && m_sceneVisible;
        const bool tooFar = scene ? m_pending.size() + m_ready.size() >= 3 : m_pending.size() >= 2;
        if (tooFar) {
            stopFallback();
            m_held = true;
            return;
        }
        m_held = false;
    }
    stopFallback();
    m_frameWaiting = false;
    m_frameBegan = std::chrono::steady_clock::now();
    if (auto frame = std::exchange(m_frame, nullptr))
        frame();
}

} // namespace ewgl
