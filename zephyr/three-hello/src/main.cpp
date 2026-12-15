// three.js on the runtime on Zephyr, without a GPU: runs tests/three/null-gl.js
// (the harness, the WebGL stand-in, three.js and the test, all in the image)
// in a window Host, as ewgl-run-native would, with the time each step took.

#include "host.h"
#include "platform/native/eventloop.h"
#include "platform/native/localdata.h"
#include "platform/native/offlinehttpclient.h"
#include "platform/native/threadfactory.h"

#include <zephyr/sys/mem_stats.h>

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <string>
#include <string_view>

extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);

#define EMBEDDED(name) \
    extern "C" const char name[]; \
    extern "C" const uint64_t name##_size;
EMBEDDED(ewgl_harness)
EMBEDDED(ewgl_null_gl)
EMBEDDED(ewgl_test)
EMBEDDED(ewgl_three_pack)

namespace {

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// What malloc holds now, in MB: V8's pages come from it too.
size_t mallocMb()
{
    sys_memory_stats stats{};
    return malloc_runtime_stats_get(&stats) == 0 ? stats.allocated_bytes >> 20 : 0;
}

} // namespace

int main()
{
    using namespace ewgl;
    std::printf("three-hello: start, malloc %zu MB\n", mallocMb());

    // three.js is loaded as a module by its address: the block in the image
    // answers the requests for its two files.
    LocalData files;
    if (const std::string problem = files.open(reinterpret_cast<const uint8_t *>(ewgl_three_pack), ewgl_three_pack_size); !problem.empty()) {
        std::printf("three-hello: the block of three.js: %s\n", problem.c_str());
        return 1;
    }
    LocalData::installed() = &files;

    NativeEventLoop loop;
    OfflineHttpClient offline(loop); // there is no network
    LocalDataHttpClient http(loop, offline);
    NativeThreadFactory threads(nullptr); // workers have no HTTP

    HostOptions options;
    // Threads have 1 MB of stack (prj.conf); V8 must stop well before.
    options.engine.flags = "--stack-size=768";
    options.environment.hardwareConcurrency = 2;
    options.environment.platform = "Zephyr";

    double start = now();
    Host host(Platform{loop, &http, &threads}, options);
    host.onConsole = [](LogLevel, const std::string &text) { std::printf("three-hello: %s\n", text.c_str()); };
    host.onUncaught = [](const JsError &error) { std::printf("three-hello: uncaught: %s\n%s\n", error.message.c_str(), error.stack.c_str()); };
    std::printf("three-hello: host (%.0f ms: engine %.0f, Web APIs %.0f), malloc %zu MB\n", now() - start, host.engineStartMs, host.webApiStartMs,
                mallocMb());

    int exitCode = -1;
    Engine &engine = host.engine();
    Value runner = engine.object();
    runner.set("quit", engine.function("quit", [&](CallInfo &call) {
        exitCode = call.arg(0).isUndefined() ? 0 : int(call.arg(0).toNumber());
        loop.quit();
        return Value();
    }));
    engine.global().set("__runner", runner);

    const auto evaluate = [&](const char *name, const char *text, uint64_t size) {
        const double began = now();
        const auto result = host.evaluate(std::string_view(text, size_t(size)), name);
        if (!result) {
            std::printf("three-hello: %s: %s\n%s\n", name, result.error().message.c_str(), result.error().stack.c_str());
            return false;
        }
        std::printf("three-hello: %s evaluated (%zu bytes, %.0f ms)\n", name, size_t(size), now() - began);
        return true;
    };
    if (!evaluate("null-gl.js", ewgl_null_gl, ewgl_null_gl_size))
        return 1;

    // The library as the global THREE, as "--import THREE=..." of the runners
    // gives it.  The harness comes after it, together with the test: it runs
    // the tests it knows in the task after the one that evaluated it.
    start = now();
    host.importModule(std::string(LocalData::urlPrefix) + "three.module.js", [&](std::expected<Value, JsError> module) {
        if (!module) {
            std::printf("three-hello: three.module.js: %s\n%s\n", module.error().message.c_str(), module.error().stack.c_str());
            exitCode = 1;
            loop.quit();
            return;
        }
        std::printf("three-hello: three.module.js imported (%.0f ms), malloc %zu MB\n", now() - start, mallocMb());
        engine.global().set("THREE", *module);
        if (!evaluate("harness.js", ewgl_harness, ewgl_harness_size) || !evaluate("three/null-gl.js", ewgl_test, ewgl_test_size)) {
            exitCode = 1;
            loop.quit();
        }
    });

    start = now();
    loop.run();
    std::printf("three-hello: exit %d (%.0f ms)\n", exitCode, now() - start);
    if (sys_memory_stats stats{}; malloc_runtime_stats_get(&stats) == 0)
        std::printf("three-hello: malloc %zu MB in use, at most %zu MB\n", stats.allocated_bytes >> 20, stats.max_allocated_bytes >> 20);
    return exitCode;
}
