// three-gl: three.js on the screen of a board, drawn by its GPU through
// YakoGL.  The unmodified WebGLRenderer draws src/scene.js; each frame is
// copied to a window of the board layer (yakogl_board.h) and shown.
//
// Everything runs on the main thread: the script, the page's OpenGL ES calls
// (EglWindowSurface gives the runtime the driver's own functions) and the
// screen.  The run lasts CONFIG_YAKOGL_BOARD_ANIMATE_S seconds and ends as
// YakoGL's examples do (board_finish).

#include "../../board-screen.h"
#include "../../v8/page-pool.h"
#include "host.h"
#include "platform/native/eglwindowsurface.h"
#include "platform/native/eventloop.h"
#include "platform/native/localdata.h"
#include "platform/native/offlinehttpclient.h"
#include "platform/native/threadfactory.h"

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
EMBEDDED(ewgl_page)
EMBEDDED(ewgl_page_pack)

namespace {

constexpr uint32_t windowWidth = CONFIG_THREE_GL_WINDOW_WIDTH;
constexpr uint32_t windowHeight = CONFIG_THREE_GL_WINDOW_HEIGHT;

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

int run()
{
    using namespace ewgl;

    BoardScreen screen;
    if (const std::string problem = screen.open("three-gl", windowWidth, windowHeight, CONFIG_THREE_GL_WINDOW_BUFFERS); !problem.empty()) {
        std::printf("three-gl: %s\n", problem.c_str());
        return -EIO;
    }
    std::printf("three-gl: a window of %ux%u, %zu buffer(s)\n", unsigned(windowWidth), unsigned(windowHeight), screen.partCount);

    // three.js is loaded as a module by its address: the block in the image
    // answers the requests for its files (../page-pack.cmake).
    LocalData files;
    if (const std::string problem = files.open(reinterpret_cast<const uint8_t *>(ewgl_page_pack), ewgl_page_pack_size); !problem.empty()) {
        std::printf("three-gl: the block of three.js: %s\n", problem.c_str());
        return -EINVAL;
    }
    LocalData::installed() = &files;

    NativeEventLoop loop;
    OfflineHttpClient offline(loop); // there is no network
    LocalDataHttpClient http(loop, offline);
    NativeThreadFactory threads(nullptr); // workers have no HTTP
    EglWindowSurface::Target target{screen.display, screen.config, {}, [&](size_t index) { screen.show(index); }, screen.pipelined()};
    target.surfaces.assign(screen.surfaces, screen.surfaces + screen.partCount);
    EglWindowSurface surface(loop, std::move(target));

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

    // The library as its global (THREE), then the scene.
    int result = 0;
    start = now();
    host.importModule(std::string(LocalData::urlPrefix) + EWGL_PAGE_MODULE, [&](std::expected<Value, JsError> module) {
        if (!module) {
            std::printf("three-gl: %s: %s\n%s\n", EWGL_PAGE_MODULE, module.error().message.c_str(), module.error().stack.c_str());
            result = -ENOEXEC;
            loop.quit();
            return;
        }
        std::printf("three-gl: %s imported (%.0f ms)\n", EWGL_PAGE_MODULE, now() - start);
        board_watchdog_feed();
        host.engine().global().set(EWGL_PAGE_GLOBAL, *module);
        if (const auto evaluated = host.evaluate(std::string_view(ewgl_page, size_t(ewgl_page_size)), "scene.js"); !evaluated) {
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

    std::printf("three-gl: %u frames shown, %d uncaught errors, %u programs the GPU's compiler refused\n", surface.frames(), uncaught, host.webglProgramsNotLinked);
    if (const unsigned frames = surface.frames())
        std::printf("three-gl: the page draws %s; a frame took %.1f ms to show after render() (board_show() %.1f ms of it)\n",
                    surface.direct() ? "into the window" : "into a texture", surface.presentMilliseconds() / frames, screen.showMs / frames);
    if (sys_memory_stats stats{}; malloc_runtime_stats_get(&stats) == 0)
        std::printf("three-gl: malloc %zu MB in use, at most %zu MB\n", stats.allocated_bytes >> 20, stats.max_allocated_bytes >> 20);
    if (v8_page_pool_stats pool{}; v8_page_pool_get_stats(&pool), pool.size)
        std::printf("three-gl: V8's page pool: %zu MB in use, at most %zu of %zu MB; %u blocks from malloc when it was full; the heaps asked to collect %u times, %u of them at once\n", pool.in_use >> 20, pool.peak >> 20, pool.size >> 20, pool.missed, pool.pressure, pool.critical);
    // A page draws on without a program that did not link: not a pass.
    if (result == 0 && (surface.frames() == 0 || uncaught || host.webglProgramsNotLinked))
        result = -EIO;
    return result;
}

} // namespace

int main()
{
    std::printf("three-gl: three.js through YakoGL\n");
    board_finish("three-gl", run());
}
