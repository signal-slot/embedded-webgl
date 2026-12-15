// ewgl-run-native: ewgl-run without Qt.  Evaluates JavaScript files in the
// runtime on the platform adapter that the Slint and Flutter bindings use
// (runtime/platform/native), and runs its event loop.
//
// Usage: ewgl-run-native [--icu FILE] [--timeout MS] [--wait] [--worker] [--url PAGE_URL] [--arg VALUE]...
//                        [--gl WIDTHxHEIGHT] [--gl-window[-texture] WIDTHxHEIGHT] [--gl-scene WIDTHxHEIGHT] [--audio null] [--audio-capture SECONDS]
//                        [--import-map FILE] (FILE | --import NAME=MODULE | --page ADDRESS)... [-e EXPRESSION]...
//
// The options mean what they mean to ewgl-run (examples/run/main.cpp); the
// ones that are missing here are not implemented yet (the store of HTTP
// responses on disk among them).  __runner has quit,
// env, engine, args, imports, screenshot, frame, input and pointerLock.
//
// --gl gives the scripts a surface of that size to draw on with WebGL.
// --gl-window does the same with the surface of a board without a window
// system (EglWindowSurface): the frames are copied to two windows in turn,
// here two pbuffers.  With --gl-window the page draws into them itself, with
// --gl-window-texture into a texture that is drawn into them.
// --gl-scene makes the page a part of a scene on the same thread
// (EglSceneSurface).
// Nothing is shown, and no window system is needed where the OpenGL ES
// driver can do without one.  The process exits with 77 when no OpenGL ES 3
// context can be made.  __runner.screenshot(path) saves the newest frame as
// a PNG file.
//
// --audio null: no AudioContext is heard.  Each plays into a sink without a
// device, in real time.  Without the option the sound goes to ALSA.
// --audio-capture keeps the first SECONDS of what each AudioContext plays,
// for __runner.audioCapture().
//
// The process ends when a script calls __runner.quit(code), when no timer is
// pending (unless --wait is given), or at the timeout (exit code 124).

#include "host.h"
#include "platform/allocator.h"
#include "input.h"
#include "platform/native/alsaaudio.h"
#include "platform/native/curlhttpclient.h"
#include "platform/native/eglsurface.h"
#include "platform/native/eglscenesurface.h"
#include "platform/native/eglwindowsurface.h"
#include "platform/native/environment.h"
#include "platform/native/eventloop.h"
#include "platform/native/nativegraphics.h"
#include "platform/native/threadfactory.h"

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <optional>
#include <string>
#include <vector>

#ifndef EWGL_DEFAULT_ICU_DATA
#define EWGL_DEFAULT_ICU_DATA ""
#endif

namespace {

// The file: address of a path of this machine.
std::string fileUrl(const std::filesystem::path &path, bool directory = false)
{
    static const char hex[] = "0123456789ABCDEF";
    std::string url = "file://";
    for (const unsigned char c : std::filesystem::absolute(path).lexically_normal().string()) {
        const bool plain = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strchr("/-._~!$&'()*+,;=:@", c);
        if (plain) {
            url += char(c);
        } else {
            url += '%';
            url += hex[c >> 4];
            url += hex[c & 15];
        }
    }
    if (directory && url.back() != '/')
        url += '/';
    return url;
}

std::optional<std::string> readFile(const std::string &name)
{
    std::ifstream file(name, std::ios::binary);
    if (!file)
        return std::nullopt;
    return std::string(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>());
}

// The checksums of PNG and of zlib.
uint32_t crc32(const uint8_t *data, size_t size, uint32_t crc = 0)
{
    crc = ~crc;
    for (size_t i = 0; i < size; ++i) {
        crc ^= data[i];
        for (int bit = 0; bit < 8; ++bit)
            crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1)));
    }
    return ~crc;
}

uint32_t adler32(const std::vector<uint8_t> &data)
{
    uint32_t a = 1, b = 0;
    for (const uint8_t byte : data) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
    }
    return b << 16 | a;
}

// Writes premultiplied RGBA rows, top row first, as a PNG file.  The pixels
// are stored without compression: this is for the pictures of tests, and
// must not depend on the image library that the tests check.
bool writePng(const std::string &path, const ewgl::EglSurface::Image &image)
{
    if (image.width <= 0 || image.height <= 0)
        return false;
    const auto be32 = [](std::vector<uint8_t> &out, uint32_t value) {
        for (int shift = 24; shift >= 0; shift -= 8)
            out.push_back(uint8_t(value >> shift));
    };
    std::vector<uint8_t> file = {0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};
    const auto chunk = [&](const char *type, const std::vector<uint8_t> &data) {
        be32(file, uint32_t(data.size()));
        const size_t start = file.size();
        file.insert(file.end(), type, type + 4);
        file.insert(file.end(), data.begin(), data.end());
        be32(file, crc32(&file[start], file.size() - start));
    };
    std::vector<uint8_t> header;
    be32(header, uint32_t(image.width));
    be32(header, uint32_t(image.height));
    header.insert(header.end(), {8, 6, 0, 0, 0}); // 8 bits, RGBA, no interlace
    chunk("IHDR", header);

    // Each row: a filter byte of 0, then the pixels with straight alpha, as PNG has them.
    const size_t stride = size_t(image.width) * 4;
    std::vector<uint8_t> raw;
    raw.reserve((stride + 1) * size_t(image.height));
    for (int y = 0; y < image.height; ++y) {
        raw.push_back(0);
        for (size_t x = 0; x < stride; x += 4) {
            const uint8_t *pixel = &image.pixels[size_t(y) * stride + x];
            const unsigned a = pixel[3];
            for (int c = 0; c < 3; ++c)
                raw.push_back(a == 0 ? 0 : a == 255 ? pixel[c] : uint8_t(std::min(255u, (pixel[c] * 255u + a / 2) / a)));
            raw.push_back(uint8_t(a));
        }
    }
    // A zlib stream of stored blocks.
    std::vector<uint8_t> data = {0x78, 0x01};
    for (size_t at = 0; at < raw.size();) {
        const size_t size = std::min<size_t>(65535, raw.size() - at);
        data.push_back(at + size == raw.size() ? 1 : 0);
        data.insert(data.end(), {uint8_t(size), uint8_t(size >> 8), uint8_t(~size), uint8_t(~size >> 8)});
        data.insert(data.end(), raw.begin() + ptrdiff_t(at), raw.begin() + ptrdiff_t(at + size));
        at += size;
    }
    be32(data, adler32(raw));
    chunk("IDAT", data);
    chunk("IEND", {});
    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char *>(file.data()), std::streamsize(file.size()));
    return bool(out.flush());
}

// The key of __runner.input('key', ...): `code` is a key code of Qt, as
// ewgl-run takes it, so that one test serves both runners.  Letters, digits
// and the keys a test presses are known; another key is "Unidentified".
ewgl::input::Key keyOf(bool down, int code, const std::string &text, unsigned modifiers)
{
    struct Named {
        int qt;
        const char *key;
        const char *code;
        int keyCode;
        int location;
    };
    static const Named named[] = {
        {0x01000000, "Escape", "Escape", 27, 0}, {0x01000001, "Tab", "Tab", 9, 0}, {0x01000003, "Backspace", "Backspace", 8, 0},
        {0x01000004, "Enter", "Enter", 13, 0}, {0x01000007, "Delete", "Delete", 46, 0}, {0x01000012, "ArrowLeft", "ArrowLeft", 37, 0},
        {0x01000013, "ArrowUp", "ArrowUp", 38, 0}, {0x01000014, "ArrowRight", "ArrowRight", 39, 0}, {0x01000015, "ArrowDown", "ArrowDown", 40, 0},
        {0x01000020, "Shift", "ShiftLeft", 16, 1}, {0x01000021, "Control", "ControlLeft", 17, 1}, {0x01000023, "Alt", "AltLeft", 18, 1},
        {0x20, " ", "Space", 32, 0},
    };
    ewgl::input::Key out;
    out.down = down;
    out.modifiers = modifiers;
    for (const Named &entry : named) {
        if (entry.qt != code)
            continue;
        out.key = entry.key;
        out.code = entry.code;
        out.keyCode = entry.keyCode;
        out.location = entry.location;
        return out;
    }
    if (code >= 'A' && code <= 'Z') {
        out.key = !text.empty() ? text : std::string(1, char(modifiers & ewgl::input::Shift ? code : code + 32));
        out.code = std::string("Key") + char(code);
        out.keyCode = code;
    } else if (code >= '0' && code <= '9') {
        out.key = std::string(1, char(code));
        out.code = std::string("Digit") + char(code);
        out.keyCode = code;
    } else {
        out.key = text.empty() ? "Unidentified" : text;
    }
    return out;
}

// "id:state:x:y,..." of __runner.input('touch', ...): the points, and which of them changed.
void parseTouches(const std::string &text, ewgl::input::Touch &out)
{
    for (size_t start = 0; start < text.size();) {
        const size_t end = std::min(text.find(',', start), text.size());
        const std::string entry = text.substr(start, end - start);
        start = end + 1;
        int id = 0;
        char state = 0;
        double x = 0, y = 0;
        if (sscanf(entry.c_str(), "%d:%c:%lf:%lf", &id, &state, &x, &y) != 4)
            continue;
        ewgl::input::TouchPoint point;
        point.id = id;
        point.x = x;
        point.y = y;
        if (state != 's')
            out.changed.push_back(point);
        if (state != 'r')
            out.active.push_back(point);
    }
}

struct Step {
    enum class Kind { File, Import, Page, Expression };
    Kind kind;
    std::string text;
};

// The windows of --gl-window: two pbuffers, and the frame that was shown
// last, read back from the pbuffer it was copied to.
struct PbufferWindows {
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLConfig config = nullptr;
    EGLSurface surfaces[2] = {EGL_NO_SURFACE, EGL_NO_SURFACE};
    int width = 0, height = 0;
    GLuint framebuffer = 0; // of readScene()
    ewgl::EglSurface::Image shown;

    ~PbufferWindows()
    {
        for (const EGLSurface surface : surfaces) {
            if (surface != EGL_NO_SURFACE)
                eglDestroySurface(display, surface);
        }
    }

    // Empty when the windows were made, else what failed.
    // With `depth` the page can draw into the windows itself; without, it
    // draws into a texture that is then drawn into them.
    std::string open(int w, int h, bool depth)
    {
        // A display that needs no window system when the driver has one.
        const char *client = eglQueryString(EGL_NO_DISPLAY, EGL_EXTENSIONS);
        if (client && strstr(client, "EGL_MESA_platform_surfaceless"))
            display = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, nullptr);
        if (display == EGL_NO_DISPLAY)
            display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        if (display == EGL_NO_DISPLAY || !eglInitialize(display, nullptr, nullptr))
            return "eglInitialize failed";
        if (!eglBindAPI(EGL_OPENGL_ES_API))
            return "eglBindAPI(EGL_OPENGL_ES_API) failed";
        const EGLint wanted[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_RED_SIZE, 8,
                                 EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
                                 EGL_DEPTH_SIZE, depth ? 24 : 0, EGL_STENCIL_SIZE, depth ? 8 : 0, EGL_NONE};
        EGLint count = 0;
        if (!eglChooseConfig(display, wanted, &config, 1, &count) || count != 1)
            return "no EGL configuration for OpenGL ES 3 with pbuffers";
        const EGLint size[] = {EGL_WIDTH, w, EGL_HEIGHT, h, EGL_NONE};
        for (EGLSurface &surface : surfaces) {
            surface = eglCreatePbufferSurface(display, config, size);
            if (surface == EGL_NO_SURFACE)
                return "eglCreatePbufferSurface failed";
        }
        width = w;
        height = h;
        return {};
    }

    ewgl::EglWindowSurface::Target target()
    {
        return {display, config, {surfaces[0], surfaces[1]}, [this](size_t) { read(); }};
    }

    // The scene of --gl-scene shows `texture` alone, at its own size: it is
    // read from a framebuffer object of the scene's context, which is current.
    void readScene(const ewgl::EglSceneSurface::Frame &frame)
    {
        if (!frame.texture)
            return;
        const auto genFramebuffers = reinterpret_cast<void (*)(GLsizei, GLuint *)>(eglGetProcAddress("glGenFramebuffers"));
        const auto bindFramebuffer = reinterpret_cast<void (*)(GLenum, GLuint)>(eglGetProcAddress("glBindFramebuffer"));
        const auto framebufferTexture = reinterpret_cast<void (*)(GLenum, GLenum, GLenum, GLuint, GLint)>(eglGetProcAddress("glFramebufferTexture2D"));
        if (!framebuffer)
            genFramebuffers(1, &framebuffer);
        bindFramebuffer(GL_FRAMEBUFFER, framebuffer);
        framebufferTexture(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, frame.texture, 0);
        width = frame.width;
        height = frame.height;
        read(framebuffer);
        framebufferTexture(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, 0, 0);
        bindFramebuffer(GL_FRAMEBUFFER, 0);
    }

    // Called with the page's context current on the pbuffer that has the
    // frame.  The context's state is as it was when this returns.
    void read(GLuint from = 0)
    {
        struct Gl {
            void (*GetIntegerv)(GLenum, GLint *);
            void (*BindFramebuffer)(GLenum, GLuint);
            void (*BindBuffer)(GLenum, GLuint);
            void (*PixelStorei)(GLenum, GLint);
            void (*ReadPixels)(GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *);
        };
        static const Gl gl = {
            reinterpret_cast<decltype(Gl::GetIntegerv)>(eglGetProcAddress("glGetIntegerv")),
            reinterpret_cast<decltype(Gl::BindFramebuffer)>(eglGetProcAddress("glBindFramebuffer")),
            reinterpret_cast<decltype(Gl::BindBuffer)>(eglGetProcAddress("glBindBuffer")),
            reinterpret_cast<decltype(Gl::PixelStorei)>(eglGetProcAddress("glPixelStorei")),
            reinterpret_cast<decltype(Gl::ReadPixels)>(eglGetProcAddress("glReadPixels")),
        };
        // What the page may have set and glReadPixels depends on.
        const GLenum packState[] = {GL_PACK_ROW_LENGTH, GL_PACK_SKIP_PIXELS, GL_PACK_SKIP_ROWS};
        GLint framebuffer = 0, packBuffer = 0, packValues[3] = {};
        gl.GetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &framebuffer);
        gl.GetIntegerv(GL_PIXEL_PACK_BUFFER_BINDING, &packBuffer);
        for (size_t i = 0; i < 3; ++i) {
            gl.GetIntegerv(packState[i], &packValues[i]);
            gl.PixelStorei(packState[i], 0);
        }
        gl.BindFramebuffer(GL_READ_FRAMEBUFFER, from);
        gl.BindBuffer(GL_PIXEL_PACK_BUFFER, 0);
        // Rows of whole RGBA pixels: GL_PACK_ALIGNMENT changes nothing.
        const size_t stride = size_t(width) * 4;
        std::vector<uint8_t> rows(stride * size_t(height));
        gl.ReadPixels(0, 0, width, height, GL_RGBA, GL_UNSIGNED_BYTE, rows.data());
        gl.BindBuffer(GL_PIXEL_PACK_BUFFER, GLuint(packBuffer));
        gl.BindFramebuffer(GL_READ_FRAMEBUFFER, GLuint(framebuffer));
        for (size_t i = 0; i < 3; ++i)
            gl.PixelStorei(packState[i], packValues[i]);

        // As EglSurface::grab() gives a frame: top row first, and no colour
        // brighter than its alpha allows.
        shown.width = width;
        shown.height = height;
        shown.pixels.resize(rows.size());
        for (int y = 0; y < height; ++y)
            memcpy(&shown.pixels[size_t(y) * stride], &rows[size_t(height - 1 - y) * stride], stride);
        for (size_t i = 0; i < shown.pixels.size(); i += 4) {
            const uint8_t a = shown.pixels[i + 3];
            for (size_t c = 0; a != 255 && c < 3; ++c)
                shown.pixels[i + c] = std::min(shown.pixels[i + c], a);
        }
    }
};

// The context of the scene of --gl-scene.
struct SceneContext {
    const PbufferWindows &windows;
    EGLContext context = EGL_NO_CONTEXT;

    std::string open()
    {
        const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
        context = eglCreateContext(windows.display, windows.config, EGL_NO_CONTEXT, version);
        return context ? std::string() : "eglCreateContext failed";
    }
    ~SceneContext()
    {
        if (context)
            eglDestroyContext(windows.display, context);
    }
};

} // namespace

int main(int argc, char **argv)
{
    // Before any thread starts (platform/allocator.h).
    ewgl::tuneAllocator();

    std::vector<Step> steps;
    std::vector<std::string> expressions, scriptArgs;
    std::string icu = EWGL_DEFAULT_ICU_DATA, pageUrl, importMapFile, surfaceSize, audioMode;
    double audioCaptureSeconds = 0;
    int timeout = 10000;
    bool wait = false, worker = false, windows = false, windowDepth = true, scene = false;
    for (int i = 1; i < argc; ++i) {
        const std::string arg = argv[i];
        const bool more = i + 1 < argc;
        if (arg == "--icu" && more) icu = argv[++i];
        else if (arg == "--timeout" && more) timeout = atoi(argv[++i]);
        else if (arg == "--wait") wait = true;
        else if (arg == "--worker") worker = true;
        else if (arg == "--url" && more) pageUrl = argv[++i];
        else if (arg == "--arg" && more) scriptArgs.push_back(argv[++i]);
        else if (arg == "--import-map" && more) importMapFile = argv[++i];
        else if (arg == "--gl" && more) surfaceSize = argv[++i];
        else if (arg == "--gl-window" && more) { surfaceSize = argv[++i]; windows = true; }
        else if (arg == "--gl-window-texture" && more) { surfaceSize = argv[++i]; windows = true; windowDepth = false; }
        else if (arg == "--gl-scene" && more) { surfaceSize = argv[++i]; scene = true; }
        else if (arg == "--audio" && more) audioMode = argv[++i];
        else if (arg == "--audio-capture" && more) audioCaptureSeconds = atof(argv[++i]);
        else if (arg == "--import" && more) steps.push_back({Step::Kind::Import, argv[++i]});
        else if (arg == "--page" && more) steps.push_back({Step::Kind::Page, argv[++i]});
        else if (arg == "-e" && more) expressions.push_back(argv[++i]);
        else if (arg.starts_with("--")) {
            fprintf(stderr, "ewgl-run-native: unknown option %s\n", arg.c_str());
            return 2;
        } else steps.push_back({Step::Kind::File, arg});
    }
    // The expressions run after the files, as in ewgl-run.
    for (const std::string &expression : expressions)
        steps.push_back({Step::Kind::Expression, expression});
    if (steps.empty()) {
        fprintf(stderr, "usage: ewgl-run-native [--icu FILE] [--timeout MS] [--wait] [--worker] [--url PAGE_URL] [--arg VALUE]...\n"
                        "                       [--gl WIDTHxHEIGHT] [--gl-window[-texture] WIDTHxHEIGHT] [--gl-scene WIDTHxHEIGHT] [--audio null] [--audio-capture SECONDS]\n"
                        "                       [--import-map FILE] (FILE | --import NAME=MODULE | --page ADDRESS)... [-e EXPRESSION]...\n");
        return 2;
    }

    ewgl::NativeEventLoop loop;
    ewgl::HostOptions options;
    options.engine.icuDataFile = icu;
    if (const char *flags = getenv("EWGL_V8_FLAGS"))
        options.engine.flags = flags;
    ewgl::nativeSystemEnvironment(options.environment);
    if (!pageUrl.empty())
        options.environment.url = pageUrl;
    // The files are named as they were given: import() in one of them is relative to it.
    options.environment.scriptBase = fileUrl(std::filesystem::current_path(), true);
    if (!importMapFile.empty()) {
        const std::optional<std::string> map = readFile(importMapFile);
        if (!map) {
            fprintf(stderr, "ewgl-run-native: cannot read the import map %s\n", importMapFile.c_str());
            return 2;
        }
        options.environment.importMap = *map;
        options.environment.importMapBase = fileUrl(importMapFile);
    }
    options.kind = worker ? ewgl::HostOptions::Kind::Worker : ewgl::HostOptions::Kind::Window;
    if (!audioMode.empty() && audioMode != "null") {
        fprintf(stderr, "ewgl-run-native: --audio takes only 'null'\n");
        return 2;
    }
    options.audioOutput = audioMode != "null";
    options.audioCaptureSeconds = audioCaptureSeconds;
    ewgl::AlsaAudioOutput audio;

    // The window's requests and, through the factory, those of each worker.
    ewgl::CurlHttpClient http(loop);
    ewgl::NativeThreadFactory threads([](ewgl::EventLoop &loop) -> std::unique_ptr<ewgl::HttpClient> { return std::make_unique<ewgl::CurlHttpClient>(loop); });
    // Canvas 2D and images, for the window and its workers.
    ewgl::NativeGraphics graphics;
    // Declared before the host: the host uses the surface until it is destroyed.
    // The surface and how its newest frame is read.
    std::unique_ptr<ewgl::Surface> surface;
    std::function<ewgl::EglSurface::Image()> grab;
    PbufferWindows pbuffers;
    SceneContext sceneContext{pbuffers};
    if (!surfaceSize.empty()) {
        int width = 0, height = 0;
        if (sscanf(surfaceSize.c_str(), "%dx%d", &width, &height) != 2 || width <= 0 || height <= 0) {
            fprintf(stderr, "ewgl-run-native: the size must be WIDTHxHEIGHT\n");
            return 2;
        }
        std::string problem;
        if (windows) {
            problem = pbuffers.open(width, height, windowDepth);
            auto made = std::make_unique<ewgl::EglWindowSurface>(loop, pbuffers.target());
            if (problem.empty() && !made->createGlContext())
                problem = made->error();
            grab = [&pbuffers] { return pbuffers.shown; };
            surface = std::move(made);
        } else if (scene) {
            problem = pbuffers.open(width, height, windowDepth);
            if (problem.empty())
                problem = sceneContext.open();
            auto made = std::make_unique<ewgl::EglSceneSurface>(ewgl::EglSceneSurface::Scene{pbuffers.display, pbuffers.config, sceneContext.context});
            if (problem.empty() && !made->createGlContext())
                problem = made->error();
            // A scene of 60 frames per second that is drawn when the page asks.
            auto wanted = std::make_shared<bool>(false);
            made->onUpdate = [wanted] { *wanted = true; };
            const auto drawScene = [made = made.get(), &pbuffers] {
                pbuffers.readScene(made->enterScene(pbuffers.surfaces[0]));
                made->leaveScene();
            };
            loop.postRepeating(1000.0 / 60, [made = made.get(), wanted, drawScene] {
                if (!std::exchange(*wanted, false))
                    return;
                made->runPageFrame();
                drawScene();
            });
            // From within the page's work: its context is current again afterwards.
            grab = [made = made.get(), &pbuffers, drawScene] {
                drawScene();
                made->activate();
                return pbuffers.shown;
            };
            surface = std::move(made);
        } else {
            auto made = std::make_unique<ewgl::EglSurface>(loop);
            if (!made->createGlContext())
                problem = made->error();
            grab = [made = made.get()] { return made->grab(); };
            surface = std::move(made);
        }
        if (!problem.empty()) {
            fprintf(stderr, "ewgl-run-native: no OpenGL ES 3 context: %s\n", problem.c_str());
            return 77;
        }
        surface->destroyGlContext();
        options.environment.width = options.environment.screenWidth = width;
        options.environment.height = options.environment.screenHeight = height;
    }
    ewgl::Host host(ewgl::Platform{loop, &http, &threads, surface.get(), &graphics, &audio}, options);
    int uncaught = 0;
    host.onUncaught = [&](const ewgl::JsError &error) {
        ++uncaught;
        fprintf(stderr, "%s\n%s\n", error.message.c_str(), error.stack.c_str());
    };

    ewgl::Engine &engine = host.engine();
    const ewgl::Value runner = engine.object();
    runner.set("quit", engine.function("quit", [&](ewgl::CallInfo &call) {
        // After the task that asked: what it still does runs first.
        const int code = call.arg(0).isUndefined() ? 0 : int(call.arg(0).toNumber());
        loop.postFromAnyThread([&loop, code] { loop.quit(code); });
        return ewgl::Value();
    }));
    runner.set("engine", engine.string(engine.version()));
    // __runner.env(name): an environment variable, or undefined.  For what must not appear on a command line.
    runner.set("env", engine.function("env", [](ewgl::CallInfo &call) {
        const char *value = getenv(call.arg(0).toString().c_str());
        return value ? call.engine.string(value) : ewgl::Value();
    }));
    // __runner.screenshot(path): the newest frame, as a PNG file.  False when there is none.
    runner.set("screenshot", engine.function("screenshot", [&](ewgl::CallInfo &call) {
        return call.engine.boolean(surface && writePng(call.arg(0).toString(), grab()));
    }));
    // __runner.frame(): the newest frame as {width, height, data}, or null when there is none.
    // `data` is an ArrayBuffer of RGBA pixels, premultiplied, top row first.
    runner.set("frame", engine.function("frame", [&](ewgl::CallInfo &call) {
        if (!surface)
            return call.engine.null();
        auto image = std::make_shared<ewgl::EglSurface::Image>(grab());
        if (image->pixels.empty())
            return call.engine.null();
        const ewgl::Value frame = call.engine.object();
        frame.set("width", call.engine.number(image->width));
        frame.set("height", call.engine.number(image->height));
        frame.set("data", call.engine.arrayBuffer(image->pixels.data(), image->pixels.size(), [image] {}));
        return frame;
    }));
    // __runner.audioCapture(): what each AudioContext has played so far (--audio-capture), as a
    // list of {sampleRate, channels, data}.  `data` is an ArrayBuffer of floats, frame after
    // frame with the channels side by side.
    runner.set("audioCapture", engine.function("audioCapture", [&](ewgl::CallInfo &call) {
        const ewgl::Value list = call.engine.object();
        double count = 0;
        if (host.audioCapture) {
            for (ewgl::Host::AudioCapture &capture : host.audioCapture()) {
                auto samples = std::make_shared<std::vector<float>>(std::move(capture.samples));
                const ewgl::Value entry = call.engine.object();
                entry.set("sampleRate", call.engine.number(capture.sampleRate));
                entry.set("channels", call.engine.number(capture.channels));
                entry.set("data", call.engine.arrayBuffer(samples->data(), samples->size() * sizeof(float), [samples] {}));
                list.set(std::to_string(int(count++)), entry);
            }
        }
        list.set("length", call.engine.number(count));
        return list;
    }));
    // __runner.input(kind, ...): input as from a user, which arrives in a later task.
    //   ('mouse', 'press' | 'release' | 'move' | 'dblclick', x, y, button, buttons, modifiers)
    //       button: 0 left, 1 middle, 2 right; buttons: 1 left, 2 right, 4 middle; modifiers: 1 shift, 2 control, 4 alt, 8 meta
    //   ('wheel', x, y, angleDeltaY, modifiers): 120 is one notch away from the user
    //   ('touch', 'begin' | 'update' | 'end' | 'cancel', "id:state:x:y,...") with state p(ressed), u(pdated), s(tationary), r(eleased)
    //   ('resize', width, height)
    //   ('leave')
    //   ('key', 'press' | 'release', Qt key code, text, modifiers): the codes of ewgl-run, for the keys in keyOf() above
    //   ('motion', dx, dy, buttons, modifiers): the mouse moved while the page has the pointer locked
    //   ('focus', true | false): the window gained or lost the keyboard focus
    //   ('unlock'): the embedder took the locked pointer back
    runner.set("input", engine.function("input", [&](ewgl::CallInfo &call) {
        const std::string kind = call.arg(0).toString();
        const auto number = [&](size_t index) { return call.arg(index).isUndefined() ? 0.0 : call.arg(index).toNumber(); };
        std::function<void()> send;
        if (kind == "mouse" || kind == "leave") {
            const std::string type = kind == "leave" ? kind : call.arg(1).toString();
            ewgl::input::Mouse event;
            event.type = type == "leave" ? ewgl::input::Mouse::Type::Leave : type == "move" ? ewgl::input::Mouse::Type::Move
                : type == "release" ? ewgl::input::Mouse::Type::Up : ewgl::input::Mouse::Type::Down;
            event.x = number(2);
            event.y = number(3);
            event.button = type == "move" ? 0 : int(number(4));
            event.buttons = unsigned(number(5));
            event.modifiers = unsigned(number(6));
            event.clickCount = type == "dblclick" ? 2 : 1;
            send = [&host, event] { ewgl::input::mouse(host, event); };
        } else if (kind == "wheel") {
            ewgl::input::Wheel event;
            event.x = number(1);
            event.y = number(2);
            // As a browser reports a wheel: 100 pixels a notch, and away from the user is up.
            event.deltaY = -number(3) * (100.0 / 120.0);
            event.modifiers = unsigned(number(4));
            send = [&host, event] { ewgl::input::wheel(host, event); };
        } else if (kind == "touch") {
            const std::string type = call.arg(1).toString();
            ewgl::input::Touch event;
            event.type = type == "begin" ? ewgl::input::Touch::Type::Start : type == "end" ? ewgl::input::Touch::Type::End
                : type == "cancel" ? ewgl::input::Touch::Type::Cancel : ewgl::input::Touch::Type::Move;
            parseTouches(call.arg(2).toString(), event);
            send = [&host, event] { ewgl::input::touch(host, event); };
        } else if (kind == "key") {
            const ewgl::input::Key event = keyOf(call.arg(1).toString() != "release", int(number(2)),
                                                 call.arg(3).isUndefined() ? std::string() : call.arg(3).toString(), unsigned(number(4)));
            send = [&host, event] { ewgl::input::key(host, event); };
        } else if (kind == "motion") {
            ewgl::input::Mouse event;
            event.relative = true;
            event.movementX = number(1);
            event.movementY = number(2);
            event.buttons = unsigned(number(3));
            event.modifiers = unsigned(number(4));
            send = [&host, event] { ewgl::input::mouse(host, event); };
        } else if (kind == "focus") {
            const bool focused = call.arg(1).toBoolean();
            send = [&host, focused] { ewgl::input::setFocus(host, focused); };
        } else if (kind == "unlock") {
            send = [&host] { ewgl::input::pointerLockLost(host); };
        } else if (kind == "resize") {
            const double width = number(1), height = number(2);
            send = [&host, width, height] { ewgl::input::resize(host, width, height, host.options().environment.devicePixelRatio); };
        } else {
            call.throwError("__runner.input: unknown kind '" + kind + "'");
            return ewgl::Value();
        }
        loop.postFromAnyThread(std::move(send));
        return ewgl::Value();
    }));
    // __runner.pointerLock(): whether the page has the pointer, as the embedder was last told.
    static bool pointerLocked = false;
    host.onPointerLock = [](bool locked) { pointerLocked = locked; };
    runner.set("pointerLock", engine.function("pointerLock", [](ewgl::CallInfo &call) { return call.engine.boolean(pointerLocked); }));
    std::string joined;
    for (const std::string &value : scriptArgs)
        joined += (joined.empty() ? "" : "\n") + value;
    runner.set("args", engine.string(joined));
    // __runner.imports: the address of each module given with --import, by its global name.
    const ewgl::Value imports = engine.object();
    runner.set("imports", imports);
    engine.global().set("__runner", runner);

    // The steps run one after the other; a module is waited for.
    size_t next = 0;
    bool loading = false;
    std::function<void()> advance = [&] {
        while (next < steps.size()) {
            const Step step = steps[next++];
            if (step.kind == Step::Kind::Import) {
                // --import NAME=MODULE: the module runs before the next file is read.
                const size_t equals = step.text.find('=');
                const std::string global = equals == std::string::npos ? std::string() : step.text.substr(0, equals);
                const std::string module = step.text.substr(equals == std::string::npos ? 0 : equals + 1);
                const std::string address = module.find("://") != std::string::npos ? module : fileUrl(module);
                loading = true;
                host.importModule(address, [&, global, module, address](std::expected<ewgl::Value, ewgl::JsError> result) {
                    loading = false;
                    if (!result) {
                        fprintf(stderr, "%s: %s\n%s\n", module.c_str(), result.error().message.c_str(), result.error().stack.c_str());
                        loop.quit(1);
                        return;
                    }
                    if (!global.empty()) {
                        imports.set(global, host.engine().string(address));
                        // The default export when there is one, as `import NAME from` gives it.
                        const ewgl::Value byDefault = result->get("default");
                        host.engine().global().set(global, byDefault.isUndefined() ? *result : byDefault);
                    }
                    advance();
                });
                return;
            }
            if (step.kind == Step::Kind::Page) {
                // --page ADDRESS: the next step runs after the `load` event of the page.
                const bool isAddress = step.text.find("://") != std::string::npos || step.text.starts_with("data:");
                loading = true;
                host.loadPage(isAddress ? step.text : fileUrl(step.text), [&, page = step.text](std::expected<void, ewgl::JsError> result) {
                    loading = false;
                    if (!result) {
                        fprintf(stderr, "%s: %s\n", page.c_str(), result.error().message.c_str());
                        loop.quit(1);
                        return;
                    }
                    // Not inside the task that ended the load: the next step is a task of its own.
                    loop.postFromAnyThread(advance);
                });
                return;
            }
            if (step.kind == Step::Kind::File) {
                const std::optional<std::string> source = readFile(step.text);
                if (!source) {
                    fprintf(stderr, "ewgl-run-native: cannot read %s\n", step.text.c_str());
                    loop.quit(2);
                    return;
                }
                const auto result = host.evaluate(*source, step.text);
                if (!result) {
                    fprintf(stderr, "%s: %s\n%s\n", step.text.c_str(), result.error().message.c_str(), result.error().stack.c_str());
                    loop.quit(1);
                    return;
                }
                continue;
            }
            const auto result = host.evaluate(step.text, "-e");
            if (!result) {
                fprintf(stderr, "-e: %s\n", result.error().message.c_str());
                loop.quit(1);
                return;
            }
            printf("%s\n", result->toString().c_str());
        }
    };
    loop.postFromAnyThread(advance);

    // Leave when every step ran and no timer is pending; a script that waits
    // for something else calls __runner.quit().  The check is not a timer of
    // the page: it does not count as pending.
    std::function<void()> idle = [&] {
        if (!loading && next == steps.size() && loop.pendingCount() == 0) {
            loop.quit(uncaught ? 1 : 0);
            return;
        }
        loop.postFromAnyThread(idle, 5);
    };
    if (!wait)
        loop.postFromAnyThread(idle, 5);
    // --timeout 0 waits for ever.
    if (timeout > 0) {
        loop.postFromAnyThread([&loop] {
            fprintf(stderr, "ewgl-run-native: timed out\n");
            loop.quit(124);
        }, timeout);
    }
    const int code = loop.run();
    fflush(stdout);
    return code;
}
