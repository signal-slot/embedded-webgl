#include "platform/native/eglwindowsurface.h"

#include <EGL/egl.h>
#include <GLES3/gl3.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <utility>

namespace ewgl {

// The OpenGL ES functions the surface calls itself: the runtime does not
// link against an OpenGL library (webgl/gl.h).
struct EglWindowSurface::Gl {
#define EWGL_SURFACE_GL(X)                                                     \
    X(void, GetIntegerv, (GLenum, GLint *))                                    \
    X(GLboolean, IsEnabled, (GLenum))                                          \
    X(void, Enable, (GLenum))                                                  \
    X(void, Disable, (GLenum))                                                 \
    X(void, GenFramebuffers, (GLsizei, GLuint *))                              \
    X(void, DeleteFramebuffers, (GLsizei, const GLuint *))                     \
    X(void, BindFramebuffer, (GLenum, GLuint))                                 \
    X(void, FramebufferTexture2D, (GLenum, GLenum, GLenum, GLuint, GLint))     \
    X(void, BlitFramebuffer, (GLint, GLint, GLint, GLint, GLint, GLint, GLint, GLint, GLbitfield, GLenum))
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

std::string eglError(const char *what)
{
    char code[16];
    snprintf(code, sizeof code, "0x%04x", unsigned(eglGetError()));
    return std::string(what) + " failed (EGL error " + code + ")";
}

} // namespace

EglWindowSurface::EglWindowSurface(EventLoop &loop, Target target)
    : m_loop(loop), m_target(std::move(target)), m_gl(std::make_unique<Gl>())
{
}

EglWindowSurface::~EglWindowSurface()
{
    *m_alive = false;
    destroyGlContext();
}

bool EglWindowSurface::createGlContext()
{
    destroyGlContext();
    if (!m_target.display || m_target.surfaces.empty()) {
        m_error = "the surface was given no display or no window surface";
        return false;
    }
    const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
    const EGLContext context = eglCreateContext(m_target.display, m_target.config, EGL_NO_CONTEXT, version);
    if (context == EGL_NO_CONTEXT) {
        m_error = eglError("making the page's OpenGL ES 3 context");
        return false;
    }
    m_next = 0;
    const EGLSurface surface = m_target.surfaces[m_next];
    if (!eglMakeCurrent(m_target.display, surface, surface, context)) {
        m_error = eglError("making the page's context current");
        eglDestroyContext(m_target.display, context);
        return false;
    }
    if (const char *missing = m_gl->load()) {
        m_error = std::string("the OpenGL ES driver has no ") + missing;
        eglMakeCurrent(m_target.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        eglDestroyContext(m_target.display, context);
        return false;
    }
    m_gl->GenFramebuffers(1, &m_framebuffer);
    m_context = context;
    m_error.clear();
    return true;
}

void EglWindowSurface::destroyGlContext()
{
    if (!m_context)
        return;
    // The framebuffer goes with the context.
    eglMakeCurrent(m_target.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    eglDestroyContext(m_target.display, m_context);
    m_context = nullptr;
    m_framebuffer = 0;
}

void *EglWindowSurface::glFunction(const char *name)
{
    // "ewgl..." are the functions of a GL thread; there is none.
    if (!m_context || !strncmp(name, "ewgl", 4))
        return nullptr;
    return reinterpret_cast<void *>(eglGetProcAddress(name));
}

void EglWindowSurface::present(unsigned texture, int width, int height)
{
    if (!m_context || !texture || width <= 0 || height <= 0)
        return;
    const auto began = std::chrono::steady_clock::now();
    const auto spent = [&] { m_presentMs += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - began).count(); };
    const size_t index = m_next;
    const EGLSurface surface = m_target.surfaces[index];
    if (m_target.surfaces.size() > 1 && !eglMakeCurrent(m_target.display, surface, surface, m_context)) {
        m_error = eglError("making the next window surface current");
        spent();
        return;
    }
    EGLint surfaceWidth = 0, surfaceHeight = 0;
    eglQuerySurface(m_target.display, surface, EGL_WIDTH, &surfaceWidth);
    eglQuerySurface(m_target.display, surface, EGL_HEIGHT, &surfaceHeight);

    // The copy depends on the two framebuffer bindings and on the scissor
    // test, and on nothing else of the context's state.
    GLint read = 0, draw = 0;
    m_gl->GetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &read);
    m_gl->GetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &draw);
    const bool scissor = m_gl->IsEnabled(GL_SCISSOR_TEST);
    if (scissor)
        m_gl->Disable(GL_SCISSOR_TEST);
    m_gl->BindFramebuffer(GL_READ_FRAMEBUFFER, m_framebuffer);
    m_gl->FramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, texture, 0);
    m_gl->BindFramebuffer(GL_DRAW_FRAMEBUFFER, 0);
    // The texture and the window both have their origin at the bottom left.
    const bool sameSize = width == surfaceWidth && height == surfaceHeight;
    m_gl->BlitFramebuffer(0, 0, width, height, 0, 0, surfaceWidth, surfaceHeight, GL_COLOR_BUFFER_BIT, sameSize ? GL_NEAREST : GL_LINEAR);
    // The texture is the runtime's: nothing of the surface keeps it.
    m_gl->FramebufferTexture2D(GL_READ_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
    const bool swapped = eglSwapBuffers(m_target.display, surface);
    if (!swapped)
        m_error = eglError("swapping a window surface");
    m_gl->BindFramebuffer(GL_READ_FRAMEBUFFER, GLuint(read));
    m_gl->BindFramebuffer(GL_DRAW_FRAMEBUFFER, GLuint(draw));
    if (scissor)
        m_gl->Enable(GL_SCISSOR_TEST);
    if (swapped) {
        m_next = (index + 1) % m_target.surfaces.size();
        ++m_frames;
        if (m_target.shown)
            m_target.shown(index);
    }
    spent();
}

void EglWindowSurface::requestFrame(std::function<void()> callback)
{
    const double waited = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - m_frameBegan).count();
    m_loop.postFromAnyThread([this, alive = m_alive, callback = std::move(callback)] {
        if (!*alive)
            return;
        m_frameBegan = std::chrono::steady_clock::now();
        callback();
    }, std::max(0.0, m_frameInterval - waited));
}

} // namespace ewgl
