#include "platform/native/eglscenesurface.h"

#include <EGL/egl.h>
#include <GLES3/gl3.h>

#include <cstdio>
#include <utility>

namespace ewgl {

// The OpenGL ES functions the surface calls itself: the runtime does not
// link against an OpenGL library (webgl/gl.h).
struct EglSceneSurface::Gl {
#define EWGL_SCENE_GL(X) \
    X(void, GetIntegerv, (GLenum, GLint *)) \
    X(void, GenTextures, (GLsizei, GLuint *)) \
    X(void, DeleteTextures, (GLsizei, const GLuint *)) \
    X(void, BindTexture, (GLenum, GLuint)) \
    X(void, TexStorage2D, (GLenum, GLsizei, GLenum, GLsizei, GLsizei)) \
    X(void, TexParameteri, (GLenum, GLenum, GLint)) \
    X(GLsync, FenceSync, (GLenum, GLbitfield)) \
    X(void, WaitSync, (GLsync, GLbitfield, GLuint64)) \
    X(void, DeleteSync, (GLsync)) \
    X(void, Flush, ())
#define X(result, name, args) result (*name) args = nullptr;
    EWGL_SCENE_GL(X)
#undef X
    // Null when every function was found, else the name of one that is missing.
    const char *load()
    {
#define X(result, name, args)                                                \
    name = reinterpret_cast<result (*) args>(eglGetProcAddress("gl" #name)); \
    if (!name)                                                               \
        return "gl" #name;
        EWGL_SCENE_GL(X)
#undef X
        return nullptr;
    }
#undef EWGL_SCENE_GL
};

namespace {

std::string eglError(const char *what)
{
    char code[16];
    snprintf(code, sizeof code, "0x%04x", unsigned(eglGetError()));
    return std::string(what) + " failed (EGL error " + code + ")";
}

} // namespace

EglSceneSurface::EglSceneSurface(Scene scene) : m_scene(scene), m_gl(std::make_unique<Gl>()) {}

EglSceneSurface::~EglSceneSurface()
{
    destroyGlContext();
    // A frame the scene still shows goes with the scene's context.
    if (m_pbuffer)
        eglDestroySurface(m_scene.display, m_pbuffer);
}

bool EglSceneSurface::createGlContext()
{
    destroyGlContext();
    if (!m_pbuffer) {
        const EGLint size[] = {EGL_WIDTH, 1, EGL_HEIGHT, 1, EGL_NONE};
        m_pbuffer = eglCreatePbufferSurface(m_scene.display, m_scene.config, size);
        if (!m_pbuffer) {
            m_error = eglError("making a pbuffer for the page's context");
            return false;
        }
    }
    const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
    m_context = eglCreateContext(m_scene.display, m_scene.config, m_scene.context, version);
    if (!m_context || !eglMakeCurrent(m_scene.display, m_pbuffer, m_pbuffer, m_context)) {
        m_error = eglError("making the page's OpenGL ES 3 context");
        if (m_context)
            eglDestroyContext(m_scene.display, m_context);
        m_context = nullptr;
        return false;
    }
    if (const char *missing = m_gl->load()) {
        m_error = std::string("the OpenGL ES driver has no ") + missing;
        destroyGlContext();
        return false;
    }
    return true;
}

void EglSceneSurface::destroyGlContext()
{
    if (!m_context)
        return;
    activate();
    // The scene may still show a frame: that texture goes when the scene
    // asks for the next one.
    if (m_shown != none) {
        deleteBuffer(m_orphan);
        m_orphan = std::exchange(m_buffers[m_shown], Buffer());
    }
    for (Buffer &buffer : m_buffers)
        deleteBuffer(buffer);
    for (void **sync : {&m_pageDone, &m_sceneDone}) {
        if (*sync)
            m_gl->DeleteSync(static_cast<GLsync>(*sync));
        *sync = nullptr;
    }
    m_shown = m_newest = m_drawing = none;
    eglMakeCurrent(m_scene.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    eglDestroyContext(m_scene.display, m_context);
    m_context = nullptr;
}

// Each piece of the page's work begins here: the context is changed only for
// the first one after the scene was drawn.
void EglSceneSurface::activate()
{
    if (!m_context || eglGetCurrentContext() == m_context)
        return;
    if (!eglMakeCurrent(m_scene.display, m_pbuffer, m_pbuffer, m_context)) {
        m_error = eglError("making the page's context current");
        return;
    }
    waitFor(m_sceneDone);
}

void *EglSceneSurface::glFunction(const char *name)
{
    return reinterpret_cast<void *>(eglGetProcAddress(name));
}

// Orders the GPU's further work in the current context after the other
// context's work before `sync`.
void EglSceneSurface::waitFor(void *&sync)
{
    if (!sync)
        return;
    m_gl->WaitSync(static_cast<GLsync>(sync), 0, GL_TIMEOUT_IGNORED);
    m_gl->DeleteSync(static_cast<GLsync>(sync));
    sync = nullptr;
}

void EglSceneSurface::deleteBuffer(Buffer &buffer)
{
    if (buffer.texture)
        m_gl->DeleteTextures(1, &buffer.texture);
    buffer = Buffer();
}

unsigned EglSceneSurface::drawingTexture(int width, int height, bool alpha)
{
    if (!m_context)
        return 0;
    for (int i = 0; m_drawing == none; ++i) {
        if (i != m_shown && i != m_newest)
            m_drawing = i;
    }
    Buffer &buffer = m_buffers[m_drawing];
    if (buffer.texture && buffer.width == width && buffer.height == height && buffer.alpha == alpha)
        return buffer.texture;
    deleteBuffer(buffer);
    buffer = {0, width, height, alpha};
    // In the page's context, whose state the page keeps.
    GLint bound = 0;
    m_gl->GetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
    m_gl->GenTextures(1, &buffer.texture);
    m_gl->BindTexture(GL_TEXTURE_2D, buffer.texture);
    m_gl->TexStorage2D(GL_TEXTURE_2D, 1, alpha ? GL_RGBA8 : GL_RGB8, width, height);
    m_gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    m_gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    m_gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    m_gl->TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    m_gl->BindTexture(GL_TEXTURE_2D, GLuint(bound));
    return buffer.texture;
}

void EglSceneSurface::present(unsigned texture, int, int)
{
    if (m_drawing == none || m_buffers[m_drawing].texture != texture)
        return;
    m_newest = std::exchange(m_drawing, none);
    ++m_frames;
    if (m_pageDone)
        m_gl->DeleteSync(static_cast<GLsync>(m_pageDone));
    m_pageDone = m_gl->FenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
    m_gl->Flush(); // the other context waits for the fence: it must be on its way
    update();
}

void EglSceneSurface::requestFrame(std::function<void()> callback)
{
    m_callback = std::move(callback);
    update();
}

void EglSceneSurface::runPageFrame()
{
    if (const auto callback = std::exchange(m_callback, nullptr))
        callback();
}

EglSceneSurface::Frame EglSceneSurface::enterScene(void *surface)
{
    if (!eglMakeCurrent(m_scene.display, surface, surface, m_scene.context)) {
        m_error = eglError("making the scene's context current");
        return {};
    }
    waitFor(m_pageDone);
    if (m_newest != none) {
        m_shown = std::exchange(m_newest, none);
        deleteBuffer(m_orphan);
    }
    const Buffer &buffer = m_shown != none ? m_buffers[m_shown] : m_orphan;
    return {buffer.texture, buffer.width, buffer.height};
}

void EglSceneSurface::leaveScene()
{
    if (!m_context)
        return;
    if (m_sceneDone)
        m_gl->DeleteSync(static_cast<GLsync>(m_sceneDone));
    m_sceneDone = m_gl->FenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
    m_gl->Flush();
}

} // namespace ewgl
