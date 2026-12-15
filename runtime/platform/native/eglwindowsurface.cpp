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
#define EWGL_SURFACE_GL(X) \
    X(GLuint, CreateShader, (GLenum)) \
    X(void, ShaderSource, (GLuint, GLsizei, const GLchar *const *, const GLint *)) \
    X(void, CompileShader, (GLuint)) \
    X(void, DeleteShader, (GLuint)) \
    X(GLuint, CreateProgram, ()) \
    X(void, AttachShader, (GLuint, GLuint)) \
    X(void, BindAttribLocation, (GLuint, GLuint, const GLchar *)) \
    X(void, LinkProgram, (GLuint)) \
    X(void, GetProgramiv, (GLuint, GLenum, GLint *)) \
    X(void, UseProgram, (GLuint)) \
    X(void, GenBuffers, (GLsizei, GLuint *)) \
    X(void, BindBuffer, (GLenum, GLuint)) \
    X(void, BufferData, (GLenum, GLsizeiptr, const void *, GLenum)) \
    X(void, VertexAttribPointer, (GLuint, GLint, GLenum, GLboolean, GLsizei, const void *)) \
    X(void, EnableVertexAttribArray, (GLuint)) \
    X(void, GenSamplers, (GLsizei, GLuint *)) \
    X(void, BindSampler, (GLuint, GLuint)) \
    X(void, SamplerParameteri, (GLuint, GLenum, GLint)) \
    X(void, BindTexture, (GLenum, GLuint)) \
    X(void, Viewport, (GLint, GLint, GLsizei, GLsizei)) \
    X(void, Disable, (GLenum)) \
    X(void, Clear, (GLbitfield)) \
    X(void, DrawArrays, (GLenum, GLint, GLsizei)) \
    X(void, Flush, ()) \
    X(void, Finish, ())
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

const EGLint contextVersion[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};

std::string eglError(const char *what)
{
    char code[16];
    snprintf(code, sizeof code, "0x%04x", unsigned(eglGetError()));
    return std::string(what) + " failed (EGL error " + code + ")";
}

// One triangle that covers the window, with the page's texture on it.  The
// texture and the window both have their origin at the bottom left.
const char *const vertexShader = R"(#version 300 es
in vec2 corner;
out vec2 at;
void main()
{
    at = corner * 0.5 + 0.5;
    gl_Position = vec4(corner, 0.0, 1.0);
}
)";
const char *const fragmentShader = R"(#version 300 es
precision mediump float;
uniform sampler2D page;
in highp vec2 at;
out vec4 color;
void main()
{
    color = texture(page, at);
}
)";
const GLfloat corners[] = {-1, -1, 3, -1, -1, 3};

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
    const EGLContext context = eglCreateContext(m_target.display, m_target.config, EGL_NO_CONTEXT, contextVersion);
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
    m_context = context;
    m_error.clear();
    return true;
}

// The context that draws the page's texture into the windows.  It shares the
// page's textures and has a state of its own, so that showing a frame neither
// depends on the page's state nor changes it.  Made for the first frame that
// needs it: a page that draws into the windows itself never does.
bool EglWindowSurface::createShowContext()
{
    const EGLSurface surface = m_target.surfaces[m_next];
    if (m_showContext) // an attempt that failed
        eglDestroyContext(m_target.display, m_showContext);
    m_showContext = eglCreateContext(m_target.display, m_target.config, m_context, contextVersion);
    if (m_showContext == EGL_NO_CONTEXT) {
        m_error = eglError("making the context that shows the frames");
        return false;
    }
    if (!eglMakeCurrent(m_target.display, surface, surface, m_showContext)) {
        m_error = eglError("making the context that shows the frames current");
        return false;
    }
    const GLuint program = m_gl->CreateProgram();
    for (const auto &[type, source] : {std::pair{GLenum(GL_VERTEX_SHADER), vertexShader}, std::pair{GLenum(GL_FRAGMENT_SHADER), fragmentShader}}) {
        const GLuint shader = m_gl->CreateShader(type);
        m_gl->ShaderSource(shader, 1, &source, nullptr);
        m_gl->CompileShader(shader);
        m_gl->AttachShader(program, shader);
        m_gl->DeleteShader(shader); // goes with the program
    }
    m_gl->BindAttribLocation(program, 0, "corner");
    m_gl->LinkProgram(program);
    GLint linked = GL_FALSE;
    m_gl->GetProgramiv(program, GL_LINK_STATUS, &linked);
    if (!linked) {
        m_error = "the program that shows the frames does not link";
        eglMakeCurrent(m_target.display, surface, surface, m_context);
        return false;
    }
    // This state stays as it is: nothing else draws with the context.  Its
    // objects go with it.
    m_gl->UseProgram(program);
    GLuint buffer = 0;
    m_gl->GenBuffers(1, &buffer);
    m_gl->BindBuffer(GL_ARRAY_BUFFER, buffer);
    m_gl->BufferData(GL_ARRAY_BUFFER, sizeof corners, corners, GL_STATIC_DRAW);
    m_gl->VertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, nullptr);
    m_gl->EnableVertexAttribArray(0);
    // The sampler decides over the texture's own parameters: the texture is
    // the runtime's and has no mipmaps.
    m_gl->GenSamplers(1, &m_sampler);
    m_gl->SamplerParameteri(m_sampler, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    m_gl->SamplerParameteri(m_sampler, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    m_gl->BindSampler(0, m_sampler);
    m_gl->Disable(GL_DITHER);
    return true;
}

void EglWindowSurface::destroyGlContext()
{
    if (!m_context)
        return;
    // Their objects go with the contexts.
    eglMakeCurrent(m_target.display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    if (m_showContext)
        eglDestroyContext(m_target.display, m_showContext);
    eglDestroyContext(m_target.display, m_context);
    m_context = m_showContext = nullptr;
    m_sampler = 0;
    m_direct = false;
    m_waiting = none;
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
    // The texture is drawn, not copied with glBlitFramebuffer: a driver may
    // do that on the CPU (YakoGL does), pixel by pixel.  What the page drew
    // has to be on its way to the GPU before the other context reads it.
    m_gl->Flush();
    if (m_sampler ? !eglMakeCurrent(m_target.display, surface, surface, m_showContext) : !createShowContext()) {
        if (m_sampler)
            m_error = eglError("making a window surface current");
        spent();
        return;
    }
    EGLint surfaceWidth = 0, surfaceHeight = 0;
    eglQuerySurface(m_target.display, surface, EGL_WIDTH, &surfaceWidth);
    eglQuerySurface(m_target.display, surface, EGL_HEIGHT, &surfaceHeight);
    const GLint filter = width == surfaceWidth && height == surfaceHeight ? GL_NEAREST : GL_LINEAR;
    m_gl->SamplerParameteri(m_sampler, GL_TEXTURE_MIN_FILTER, filter);
    m_gl->SamplerParameteri(m_sampler, GL_TEXTURE_MAG_FILTER, filter);
    m_gl->Viewport(0, 0, surfaceWidth, surfaceHeight);
    // Nothing of the window's last frame is needed: a GPU that draws in tiles
    // need not load it.
    m_gl->Clear(GL_COLOR_BUFFER_BIT);
    // Bound anew for each frame: that is when a context sees what another one
    // changed in a shared texture.
    m_gl->BindTexture(GL_TEXTURE_2D, texture);
    m_gl->DrawArrays(GL_TRIANGLES, 0, 3);
    // The texture is the runtime's: nothing of the surface keeps it.
    m_gl->BindTexture(GL_TEXTURE_2D, 0);
    swap();
    const EGLSurface next = m_target.surfaces[m_next];
    if (!eglMakeCurrent(m_target.display, next, next, m_context))
        m_error = eglError("making the page's context current again");
    spent();
}

bool EglWindowSurface::drawsIntoWindow(int width, int height, bool alpha)
{
    m_direct = false;
    if (!m_context)
        return false;
    const auto has = [this](EGLint attribute) {
        EGLint bits = 0;
        eglGetConfigAttrib(m_target.display, m_target.config, attribute, &bits);
        return bits;
    };
    if (has(EGL_DEPTH_SIZE) != 24 || has(EGL_STENCIL_SIZE) != 8 || has(EGL_ALPHA_SIZE) != (alpha ? 8 : 0))
        return false;
    for (const EGLSurface surface : m_target.surfaces) {
        EGLint surfaceWidth = 0, surfaceHeight = 0;
        eglQuerySurface(m_target.display, surface, EGL_WIDTH, &surfaceWidth);
        eglQuerySurface(m_target.display, surface, EGL_HEIGHT, &surfaceHeight);
        if (surfaceWidth != width || surfaceHeight != height)
            return false;
    }
    m_direct = true;
    return true;
}

void EglWindowSurface::presentWindow()
{
    if (!m_context)
        return;
    const auto began = std::chrono::steady_clock::now();
    const size_t index = m_next;
    if (swap() && m_next != index) {
        // The same context on another surface: the driver has nothing to
        // wait for, as it would have with another context.
        const EGLSurface next = m_target.surfaces[m_next];
        if (!eglMakeCurrent(m_target.display, next, next, m_context))
            m_error = eglError("making the next window surface current");
    }
    m_presentMs += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - began).count();
}

// Swaps the surface that is current, the one of m_next, and goes on to the
// next.  False when the frame was lost.
bool EglWindowSurface::swap()
{
    const size_t index = m_next;
    if (!eglSwapBuffers(m_target.display, m_target.surfaces[index])) {
        m_error = eglError("swapping a window surface");
        return false;
    }
    m_next = (index + 1) % m_target.surfaces.size();
    ++m_frames;
    if (!m_target.pipelined) {
        show(index);
        return true;
    }
    // The swap waited for the frame before this one: that one is complete.
    if (m_waiting != none)
        show(m_waiting);
    m_waiting = index;
    showNewestLater();
    return true;
}

void EglWindowSurface::show(size_t index)
{
    if (m_target.shown)
        m_target.shown(index);
}

// The page may draw no other frame, and nothing would show this one.
void EglWindowSurface::showNewestLater()
{
    m_loop.postFromAnyThread([this, alive = m_alive, frame = m_frames] {
        if (!*alive || frame != m_frames || m_waiting == none)
            return;
        m_gl->Finish();
        show(m_waiting);
        m_waiting = none;
    }, 4 * m_frameInterval);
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
