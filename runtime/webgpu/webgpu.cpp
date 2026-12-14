// WebGPU: the native half of runtime/webapi/js/36-webgpu.js.
//
// The work is done by a library in Rust on wgpu (src/, with the C interface
// ewgl_webgpu.h).  This file is only the way there:
//
//   internal.gpu.call(op, ...)   one operation of that library
//   internal.gpu.show(...)       the pixels of a finished frame go to the surface
//
// The script decides everything else: which objects exist, what a promise
// resolves with, when a frame is shown.

#include "host.h"
#include "platform/surface.h"
#include "webgpu/ewgl_webgpu.h"

#include <GLES3/gl3.h>

#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace ewgl {

namespace {

// Shows frames that arrive as pixels: uploads them into a texture of the
// surface's OpenGL ES context and presents that texture, as WebGL presents
// its drawing buffer.  So every surface shows WebGPU frames without knowing
// of WebGPU.
//
// This is the first way of presenting (docs/webgpu.md): the frame is read
// back from the GPU and uploaded again.
class PixelPresenter {
public:
    explicit PixelPresenter(Surface &surface) : m_surface(surface) {}
    ~PixelPresenter() { release(); }

    // `pixels`: rows of RGBA, premultiplied, bottom row first, as
    // Surface::present() wants a texture.  False when the surface has no
    // OpenGL ES 3 context to give.
    bool show(const uint8_t *pixels, int width, int height)
    {
        if (!m_hasContext && !acquire())
            return false;
        // The surface's texture for this frame, or one of our own.
        GLuint texture = m_surface.drawingTexture(width, height, true);
        const bool own = texture == 0;
        if (own) {
            if (!m_texture)
                m_gl.GenTextures(1, &m_texture);
            texture = m_texture;
        }
        m_gl.BindTexture(GL_TEXTURE_2D, texture);
        if (own && (width != m_width || height != m_height)) {
            m_gl.TexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
            m_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            m_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            m_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            m_gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
            m_width = width;
            m_height = height;
        } else {
            m_gl.TexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, width, height, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
        }
        m_gl.BindTexture(GL_TEXTURE_2D, 0);
        m_surface.present(texture, width, height);
        return true;
    }

    // Another user of the surface (WebGL) made a context of its own: ours,
    // and the texture in it, are gone already.
    void lost()
    {
        m_hasContext = false;
        m_texture = 0;
        m_width = m_height = 0;
    }

    void release()
    {
        if (!m_hasContext)
            return;
        if (m_texture)
            m_gl.DeleteTextures(1, &m_texture);
        lost();
        m_surface.destroyGlContext();
    }

private:
    bool acquire()
    {
        if (!m_surface.createGlContext())
            return false;
        const auto load = [this](auto &function, const char *name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(m_surface.glFunction(name));
            return function != nullptr;
        };
        if (!load(m_gl.GenTextures, "glGenTextures") || !load(m_gl.DeleteTextures, "glDeleteTextures") || !load(m_gl.BindTexture, "glBindTexture")
            || !load(m_gl.TexImage2D, "glTexImage2D") || !load(m_gl.TexSubImage2D, "glTexSubImage2D") || !load(m_gl.TexParameteri, "glTexParameteri")
            || !load(m_gl.PixelStorei, "glPixelStorei")) {
            m_surface.destroyGlContext();
            return false;
        }
        // The rows come without padding.
        m_gl.PixelStorei(GL_UNPACK_ALIGNMENT, 1);
        m_hasContext = true;
        return true;
    }

    // The few OpenGL ES functions of the upload (Surface::glFunction).
    struct {
        void (*GenTextures)(GLsizei, GLuint *) = nullptr;
        void (*DeleteTextures)(GLsizei, const GLuint *) = nullptr;
        void (*BindTexture)(GLenum, GLuint) = nullptr;
        void (*TexImage2D)(GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *) = nullptr;
        void (*TexSubImage2D)(GLenum, GLint, GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, const void *) = nullptr;
        void (*TexParameteri)(GLenum, GLenum, GLint) = nullptr;
        void (*PixelStorei)(GLenum, GLint) = nullptr;
    } m_gl;
    Surface &m_surface;
    bool m_hasContext = false;
    GLuint m_texture = 0; // our own, when the surface gives none
    int m_width = 0, m_height = 0;
};

struct Module {
    Host &host;
    ewgpu_context *context = nullptr; // made with the first call
    std::unique_ptr<PixelPresenter> presenter;
    // Functions of the script (internal.gpu.hooks): fail(kind, message)
    // throws the exception of a failed call; errors() takes the errors that
    // a call left; frameEnd() runs when an animation frame ends.
    Value fail, errors, frameEnd;
    bool takingErrors = false;

    explicit Module(Host &host) : host(host) {}
    ~Module() { ewgpu_context_free(context); }

    Value call(CallInfo &info);
    ewgpu_context *ensureContext();
};

// The context of the page in the library; the first call makes it.
ewgpu_context *Module::ensureContext()
{
    if (!context) {
        // An OpenGL ES context of the library shares its textures with the surface, when the surface can.
        context = ewgpu_context_new([](void *user, ewgpu_share *share) {
            Surface *surface = static_cast<Module *>(user)->host.platform().surface;
            if (!surface)
                return false;
            const EglShare from = surface->eglShare();
            *share = {from.display, from.context, from.config};
            return from.context != nullptr;
        }, this);
    }
    return context;
}

// call(op, ...): each further argument is a number, a text (one at most:
// the descriptor), or an ArrayBuffer or a view of one, in any order.
// Undefined and null are skipped.
Value Module::call(CallInfo &info)
{
    ensureContext();
    // Enough for every operation but a long submit().
    double numberStore[8];
    ewgpu_span spanStore[4];
    std::vector<double> manyNumbers;
    std::vector<ewgpu_span> manySpans;
    const size_t count = info.args.size();
    double *numbers = numberStore;
    ewgpu_span *spans = spanStore;
    if (count > std::size(numberStore)) {
        manyNumbers.resize(count);
        numbers = manyNumbers.data();
    }
    if (count > std::size(spanStore)) {
        manySpans.resize(count);
        spans = manySpans.data();
    }
    size_t numberCount = 0, spanCount = 0;
    std::string text;
    for (size_t i = 1; i < count; ++i) {
        const Value &arg = info.args[i];
        if (arg.isNumber()) {
            numbers[numberCount++] = arg.toNumber();
        } else if (arg.isString()) {
            text = arg.toString();
        } else if (arg.isObject()) {
            const std::span<uint8_t> bytes = arg.bytes();
            spans[spanCount++] = {bytes.data(), bytes.size()};
        }
    }
    ewgpu_result result;
    ewgpu_call(context, uint32_t(info.arg(0).toNumber()), numbers, numberCount, text.data(), text.size(), spans, spanCount, &result);

    // The text of the result is the context's until its next call: copy it first.
    Value value;
    switch (result.status) {
    case EWGPU_NUMBER:
        value = info.engine.number(result.number);
        break;
    case EWGPU_TEXT:
        value = info.engine.string(std::string_view(result.text, result.text_size));
        break;
    case EWGPU_TYPE_ERROR:
    case EWGPU_OPERATION_ERROR: {
        // The script makes the exception: a DOMException is its class.
        const Value args[] = {info.engine.number(result.status), info.engine.string(std::string_view(result.text, result.text_size))};
        if (const auto thrown = fail.call({}, args); !thrown)
            info.throwValue(thrown.error().exception);
        break;
    }
    default:
        break;
    }
    // Errors of a device: the script sorts them into its error scopes now,
    // so that a scope the page pops next has them.  That takes a call of
    // its own, which must not come back here.
    if ((result.flags & EWGPU_FLAG_ERRORS) && !takingErrors && errors.isFunction()) {
        takingErrors = true;
        if (const auto taken = errors.call({}); !taken)
            host.reportUncaught(taken.error());
        takingErrors = false;
    }
    return value;
}

} // namespace

// Puts `internal.gpu` in place for runtime/webapi/js/36-webgpu.js:
//   available()               whether an adapter exists; the first call loads the graphics drivers
//   names                     the operations and pass commands of the library, as JSON (ewgpu_names())
//   call(op, ...)             one operation (ewgl_webgpu.h); see Module::call()
//   hooks(fail, errors, frameEnd)   the functions of the script that this file calls
//   show(pixels, width, height)     shows a frame on the surface; false when that cannot be done
//   surfaceLost()             another API took the surface's OpenGL ES context
void installWebGPU(Host &host)
{
    // EWGL_WEBGPU=off: a page finds no navigator.gpu.  For comparing with the WebGL path.
    if (const char *setting = getenv("EWGL_WEBGPU"); setting && !strcmp(setting, "off"))
        return;
    Engine &engine = host.engine();
    auto module = std::make_shared<Module>(host);
    if (Surface *surface = host.platform().surface)
        module->presenter = std::make_unique<PixelPresenter>(*surface);
    // Before the engine goes: the values, and the objects of the page.  The
    // presenter's context is the surface's, which outlives the host.
    host.addCleanup([module] {
        module->fail = module->errors = module->frameEnd = Value();
        module->presenter.reset();
        ewgpu_context_free(module->context);
        module->context = nullptr;
    });
    // A frame ends: what the page drew is shown.
    host.frameEndHooks.push_back([module] {
        if (module->frameEnd.isFunction())
            module->host.callback(module->frameEnd);
    });

    const Value gpu = engine.object();
    gpu.set("available", engine.function("available", [module](CallInfo &info) {
        return info.engine.boolean(ewgpu_context_available(module->ensureContext()));
    }));
    gpu.set("names", engine.string(ewgpu_names()));
    gpu.set("call", engine.function("call", [module](CallInfo &info) { return module->call(info); }));
    gpu.set("hooks", engine.function("hooks", [module](CallInfo &info) {
        module->fail = info.arg(0);
        module->errors = info.arg(1);
        module->frameEnd = info.arg(2);
        return Value();
    }));
    gpu.set("show", engine.function("show", [module](CallInfo &info) {
        const std::span<uint8_t> pixels = info.arg(0).bytes();
        const double width = info.arg(1).toNumber(), height = info.arg(2).toNumber();
        if (!module->presenter || !(width >= 1) || !(height >= 1) || double(pixels.size()) != width * height * 4)
            return info.engine.boolean(false);
        return info.engine.boolean(module->presenter->show(pixels.data(), int(width), int(height)));
    }));
    gpu.set("surfaceLost", engine.function("surfaceLost", [module](CallInfo &) {
        if (module->presenter)
            module->presenter->lost();
        return Value();
    }));
    host.internal().set("gpu", gpu);
}

} // namespace ewgl
