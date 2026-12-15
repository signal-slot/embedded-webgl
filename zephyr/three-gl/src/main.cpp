// three-gl: three.js on the screen of a board, drawn by its GPU through
// YakoGL.  The unmodified WebGLRenderer draws src/scene.js; each frame is
// copied to a window of the board layer (yakogl_board.h) and shown.
//
// Everything runs on the main thread: the script, the page's OpenGL ES calls
// (EglWindowSurface gives the runtime the driver's own functions) and the
// screen.  The run lasts CONFIG_YAKOGL_BOARD_ANIMATE_S seconds and ends as
// YakoGL's examples do (board_finish).

#include "host.h"
#include "platform/native/eglwindowsurface.h"
#include "platform/native/eventloop.h"
#include "platform/native/localdata.h"
#include "platform/native/offlinehttpclient.h"
#include "platform/native/threadfactory.h"

#include <EGL/egl.h>

#include <yakogl_board.h>

#include <zephyr/kernel.h>
#include <zephyr/sys/mem_stats.h>

#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <string>
#include <string_view>

extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);

#define EMBEDDED(name) \
    extern "C" const char name[]; \
    extern "C" const uint64_t name##_size;
EMBEDDED(ewgl_scene)
EMBEDDED(ewgl_three_pack)

namespace {

constexpr uint32_t windowWidth = CONFIG_THREE_GL_WINDOW_WIDTH;
constexpr uint32_t windowHeight = CONFIG_THREE_GL_WINDOW_HEIGHT;
constexpr size_t maximumParts = CONFIG_THREE_GL_WINDOW_BUFFERS;

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// The window of the board layer and its EGL surfaces.  With several buffers it
// is that many times as high, and each part of it is a surface.
struct Screen {
    // "struct": board_window is also the name of the function.
    struct board_window parts[maximumParts] = {};
    gles_native_window native[maximumParts] = {};
    size_t partCount = 0;
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLConfig config = nullptr;
    EGLSurface surfaces[maximumParts] = {};
    bool showFailed = false;
    double showMs = 0; // spent in board_show()

    // One buffer on the screen, one being drawn, one for the next frame.
    bool pipelined() const { return partCount >= 3; }

    // Empty when the window and its surfaces were made, else what failed.
    std::string open()
    {
        // board_window() gives one window in a run, and a refusal takes
        // nothing: a board without the memory for all parts gets fewer.
        struct board_window window = {};
        int result = -EINVAL;
        for (partCount = maximumParts; partCount > 0; --partCount) {
            result = board_window(windowWidth, uint32_t(windowHeight * partCount), &window);
            if (!result)
                break;
            std::printf("three-gl: no window for %zu buffer(s) (%d)\n", partCount, result);
        }
        if (result)
            return "board_window() = " + std::to_string(result);
        for (size_t i = 0; i < partCount; ++i) {
            const size_t offset = size_t(window.stride) * windowHeight * i;
            parts[i] = window;
            parts[i].phys += offset;
            parts[i].cpu = static_cast<uint8_t *>(window.cpu) + offset;
            parts[i].h = windowHeight;
            native[i] = {parts[i].phys, parts[i].w, parts[i].h, parts[i].stride, parts[i].format};
            // The GPU draws one frame while the page makes the next; without
            // this the swap waits for its own frame (eglplatform.h).
            if (pipelined())
                native[i].format |= GLES_NATIVE_WINDOW_PIPELINED;
        }
        display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        if (!eglInitialize(display, nullptr, nullptr))
            return eglFailure("eglInitialize");
        // With depth and stencil the page draws straight into the windows
        // (EglWindowSurface::drawsIntoWindow()).
        const EGLint wanted[] = {EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
                                 EGL_DEPTH_SIZE, 24, EGL_STENCIL_SIZE, 8,
                                 EGL_SURFACE_TYPE, EGL_WINDOW_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT, EGL_NONE};
        EGLint count = 0;
        if (!eglChooseConfig(display, wanted, &config, 1, &count))
            return eglFailure("eglChooseConfig");
        if (count != 1)
            return "no EGL configuration for RGBA8888 windows";
        // The application shows the window itself (board_show after the
        // swap): it is drawn in place, not through buffers of EGL's own.
        const EGLint inPlace[] = {EGL_RENDER_BUFFER, EGL_SINGLE_BUFFER, EGL_NONE};
        for (size_t i = 0; i < partCount; ++i) {
            surfaces[i] = eglCreateWindowSurface(display, config, &native[i], inPlace);
            if (surfaces[i] == EGL_NO_SURFACE)
                return eglFailure("eglCreateWindowSurface");
        }
        return {};
    }

    static std::string eglFailure(const char *call)
    {
        char text[64];
        snprintf(text, sizeof text, "%s failed (EGL error 0x%04x)", call, unsigned(eglGetError()));
        return text;
    }

    ewgl::EglWindowSurface::Target target()
    {
        ewgl::EglWindowSurface::Target target{display, config, {}, [this](size_t index) { show(index); }, pipelined()};
        target.surfaces.assign(surfaces, surfaces + partCount);
        return target;
    }

    // A frame is complete in parts[index].
    void show(size_t index)
    {
        const double began = now();
        const int result = board_show(&parts[index]);
        showMs += now() - began;
        if (result && !showFailed) {
            // Said once; the page goes on drawing.
            std::printf("three-gl: board_show() = %d (the window is not on the screen)\n", result);
            showFailed = true;
        }
        board_watchdog_feed();
    }
};

int run()
{
    using namespace ewgl;

    Screen screen;
    if (const std::string problem = screen.open(); !problem.empty()) {
        std::printf("three-gl: %s\n", problem.c_str());
        return -EIO;
    }
    std::printf("three-gl: a window of %ux%u, %zu buffer(s)\n", unsigned(windowWidth), unsigned(windowHeight), screen.partCount);

    // three.js is loaded as a module by its address: the block in the image
    // answers the requests for its two files.
    LocalData files;
    if (const std::string problem = files.open(reinterpret_cast<const uint8_t *>(ewgl_three_pack), ewgl_three_pack_size); !problem.empty()) {
        std::printf("three-gl: the block of three.js: %s\n", problem.c_str());
        return -EINVAL;
    }
    LocalData::installed() = &files;

    NativeEventLoop loop;
    OfflineHttpClient offline(loop); // there is no network
    LocalDataHttpClient http(loop, offline);
    NativeThreadFactory threads(nullptr); // workers have no HTTP
    EglWindowSurface surface(loop, screen.target());

    HostOptions options;
    // Threads have 1 MB of stack (prj.conf); V8 must stop well before.
    options.engine.flags = "--stack-size=768";
    options.environment.width = options.environment.screenWidth = int(windowWidth);
    options.environment.height = options.environment.screenHeight = int(windowHeight);
    options.environment.platform = "Zephyr";

    double start = now();
    Host host(Platform{loop, &http, &threads, &surface}, options);
    host.onConsole = [](LogLevel, const std::string &text) { std::printf("three-gl: %s\n", text.c_str()); };
    int uncaught = 0;
    host.onUncaught = [&](const JsError &error) {
        std::printf("three-gl: uncaught: %s\n%s\n", error.message.c_str(), error.stack.c_str());
        ++uncaught;
    };
    std::printf("three-gl: host (%.0f ms: engine %.0f, Web APIs %.0f)\n", now() - start, host.engineStartMs, host.webApiStartMs);
    board_watchdog_feed();

    // The library as the global THREE, then the scene.
    int result = 0;
    start = now();
    host.importModule(std::string(LocalData::urlPrefix) + "three.module.js", [&](std::expected<Value, JsError> module) {
        if (!module) {
            std::printf("three-gl: three.module.js: %s\n%s\n", module.error().message.c_str(), module.error().stack.c_str());
            result = -ENOEXEC;
            loop.quit();
            return;
        }
        std::printf("three-gl: three.module.js imported (%.0f ms)\n", now() - start);
        board_watchdog_feed();
        host.engine().global().set("THREE", *module);
        if (const auto evaluated = host.evaluate(std::string_view(ewgl_scene, size_t(ewgl_scene_size)), "scene.js"); !evaluated) {
            std::printf("three-gl: scene.js: %s\n%s\n", evaluated.error().message.c_str(), evaluated.error().stack.c_str());
            result = -ENOEXEC;
            loop.quit();
        }
    });

    // The run is bounded, as the board layer's watchdog is (yakogl_board.h).
#ifndef CONFIG_THREE_GL_RUN_FOREVER
    loop.postDelayed(CONFIG_YAKOGL_BOARD_ANIMATE_S * 1000.0, [&] { loop.quit(); });
#endif
    // While the page shows no frame (it waits, or its programs do not link)
    // the board is alive all the same.
    loop.postRepeating(1000, [] { board_watchdog_feed(); });
    loop.run();

    std::printf("three-gl: %u frames shown, %d uncaught errors\n", surface.frames(), uncaught);
    if (const unsigned frames = surface.frames())
        std::printf("three-gl: the page draws %s; a frame took %.1f ms to show after render() (board_show() %.1f ms of it)\n",
                    surface.direct() ? "into the window" : "into a texture", surface.presentMilliseconds() / frames, screen.showMs / frames);
    if (sys_memory_stats stats{}; malloc_runtime_stats_get(&stats) == 0)
        std::printf("three-gl: malloc %zu MB in use, at most %zu MB\n", stats.allocated_bytes >> 20, stats.max_allocated_bytes >> 20);
    if (result == 0 && (surface.frames() == 0 || uncaught))
        result = -EIO;
    return result;
}

} // namespace

int main()
{
    std::printf("three-gl: three.js through YakoGL\n");
    board_finish("three-gl", run());
}
