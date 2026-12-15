// The map runtime on Zephyr without a surface: runs a test of tests/runtime
// (the harness, the WebGL stand-in, Mapbox GL JS and the test, all in the
// image) in a window Host, as ewgl-run would, with the time each step took.

#include "host.h"
#include "platform/native/eventloop.h"
#include "platform/native/threadfactory.h"
#include "platform/qt/qtgraphics.h"

#include <QGuiApplication>

#include <zephyr/sys/mem_stats.h>

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <string_view>

extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);

#define EMBEDDED(name) \
    extern "C" const char name[]; \
    extern "C" const uint64_t name##_size;
EMBEDDED(ewgl_harness)
EMBEDDED(ewgl_null_gl)
EMBEDDED(ewgl_bundle)
EMBEDDED(ewgl_test)

namespace {

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

} // namespace

int main(int argc, char **argv)
{
    using namespace ewgl;
    std::printf("map-hello: start\n");
    // QtGraphics needs one for text; its event loop is not run.
    QGuiApplication app(argc, argv);
    QtGraphics graphics;
    NativeEventLoop loop;
    NativeThreadFactory threads(nullptr); // no HTTP yet

    HostOptions options;
    // Threads have 1 MB of stack (prj.conf); V8 must stop well before.
    options.engine.flags = "--stack-size=768";
    options.environment.hardwareConcurrency = 2;
    options.environment.platform = "Zephyr";

    double start = now();
    Host host(Platform{loop, nullptr, &threads, nullptr, &graphics}, options);
    host.onConsole = [](LogLevel, const std::string &text) { std::printf("map-hello: %s\n", text.c_str()); };
    host.onUncaught = [](const JsError &error) { std::printf("map-hello: uncaught: %s\n%s\n", error.message.c_str(), error.stack.c_str()); };
    std::printf("map-hello: host (%.0f ms: engine %.0f, Web APIs %.0f)\n", now() - start, host.engineStartMs, host.webApiStartMs);

    int exitCode = -1;
    Engine &engine = host.engine();
    Value runner = engine.object();
    runner.set("quit", engine.function("quit", [&](CallInfo &call) {
        exitCode = call.arg(0).isUndefined() ? 0 : int(call.arg(0).toNumber());
        loop.quit();
        return Value();
    }));
    engine.global().set("__runner", runner);

    const struct {
        const char *name;
        const char *text;
        uint64_t size;
    } scripts[] = {
        {"harness.js", ewgl_harness, ewgl_harness_size},
        {"null-gl.js", ewgl_null_gl, ewgl_null_gl_size},
        {"mapbox-gl.js", ewgl_bundle, ewgl_bundle_size},
        {"test.js", ewgl_test, ewgl_test_size},
    };
    for (const auto &script : scripts) {
        start = now();
        const auto result = host.evaluate(std::string_view(script.text, size_t(script.size)), script.name);
        if (!result) {
            std::printf("map-hello: %s: %s\n%s\n", script.name, result.error().message.c_str(), result.error().stack.c_str());
            return 1;
        }
        std::printf("map-hello: %s evaluated (%zu bytes, %.0f ms)\n", script.name, size_t(script.size), now() - start);
    }

    start = now();
    loop.run();
    std::printf("map-hello: exit %d (%.0f ms)\n", exitCode, now() - start);
    if (sys_memory_stats stats{}; malloc_runtime_stats_get(&stats) == 0)
        std::printf("map-hello: malloc %zu MB in use, at most %zu MB\n", stats.allocated_bytes >> 20, stats.max_allocated_bytes >> 20);
    return exitCode;
}
