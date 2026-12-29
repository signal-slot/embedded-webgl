#include "host.h"

#include "platform/surface.h"

#include <cctype>
#include <cstdio>
#include <cstdlib>
#ifdef __GLIBC__
#include <dlfcn.h>
#endif

namespace ewgl {

namespace {

EngineOptions withLoop(EngineOptions options, EventLoop &loop)
{
    options.post = [&loop](std::function<void()> task, double delayMs) { loop.postFromAnyThread(std::move(task), delayMs); };
    return options;
}

} // namespace

Host::Host(const Platform &platform, const HostOptions &options)
    : m_platform(platform), m_options(options)
{
    const double start = platform.loop.now();
    if (!m_options.objectUrls)
        m_options.objectUrls = std::make_shared<ObjectUrls>();
    EngineOptions engineOptions = withLoop(options.engine, platform.loop);
    const bool profileLater = !options.profileDirectory.empty() && options.profileAfterSeconds > 0;
    engineOptions.cpuProfile = engineOptions.cpuProfile || (!options.profileDirectory.empty() && !profileLater);
    m_engine = Engine::create(engineOptions);
    if (profileLater) {
        auto alive = std::make_shared<bool>(true);
        addCleanup([alive] { *alive = false; });
        platform.loop.postDelayed(int(options.profileAfterSeconds * 1000), [this, alive] {
            if (*alive)
                m_engine->startCpuProfile();
        });
    }
    engineStartMs = platform.loop.now() - start;
    m_internal = m_engine->object();
    onConsole = [](LogLevel level, const std::string &text) {
        static const char *const names[] = {"debug", "log", "info", "warn", "error"};
        fprintf(stderr, "[%s] %s\n", names[int(level)], text.c_str());
    };
    m_engine->onUnhandledRejection = [this](const JsError &error) {
        // The global scope hears of it first (`unhandledrejection`) and may cancel the report.
        const Value hook = m_internal.get("unhandledRejection");
        if (hook.isFunction()) {
            const Value args[] = {error.exception};
            if (const auto handled = hook.call({}, args); handled && handled->toBoolean())
                return;
        }
        JsError copy = error;
        copy.exception = Value();
        copy.message = "Uncaught (in promise) " + copy.message;
        if (onUncaught)
            onUncaught(copy);
        else
            onConsole(LogLevel::Error, copy.stack.empty() ? copy.message : copy.message + "\n" + copy.stack);
    };
    installGlobalScope(*this);
    installConsole(*this);
    installTimers(*this);
    installPerformance(*this);
    installTextDecoder(*this);
    // The natives the scripts look up on the internal object come first.
    installFetch(*this);
    installMessaging(*this);
    installObjectUrls(*this);
    installModules(*this);
    if (options.kind == HostOptions::Kind::Window) {
        installWorkers(*this);
        installPage(*this);
        installInput(*this);
    }
    if (options.kind == HostOptions::Kind::Window && platform.surface) {
        installFrames(*this);
        installWebGL(*this);
    }
    if (options.kind == HostOptions::Kind::Window) {
        // Left out of a build without them (EWGL_WEBGPU, EWGL_WEBAUDIO in
        // CMakeLists.txt): the scripts then define no navigator.gpu and no
        // AudioContext.
#ifdef EWGL_WEBGPU
        installWebGPU(*this);
#endif
#ifdef EWGL_WEBAUDIO
        installWebAudio(*this);
#endif
        installOverlay(*this);
    }
    if (platform.graphics)
        platform.graphics->install(*this);
    installScripts(*this);
    webApiStartMs = platform.loop.now() - start - engineStartMs;
}

void Host::importModule(std::string_view address, std::function<void(std::expected<Value, JsError>)> done)
{
    runTask([&] {
        const Value args[] = {m_engine->string(address), m_engine->undefined(), m_engine->boolean(true)};
        const auto promise = m_internal.get("importModule").call({}, args);
        if (!promise) {
            done(std::unexpected(promise.error()));
            return;
        }
        const auto shared = std::make_shared<std::function<void(std::expected<Value, JsError>)>>(std::move(done));
        const Value handlers[] = {
            m_engine->function("imported", [shared](CallInfo &call) {
                (*shared)(call.arg(0));
                return Value();
            }),
            m_engine->function("importFailed", [shared](CallInfo &call) {
                const Value error = call.arg(0), stack = error.get("stack");
                (*shared)(std::unexpected(JsError{error.toString(), stack.isString() ? stack.toString() : std::string(), error}));
                return Value();
            }),
        };
        if (const auto chained = promise->get("then").call(*promise, handlers); !chained)
            (*shared)(std::unexpected(chained.error()));
    });
}

void Host::loadPage(std::string_view address, std::function<void(std::expected<void, JsError>)> done)
{
    runTask([&] {
        const Value load = m_internal.get("loadPage");
        if (!load.isFunction()) {
            done(std::unexpected(JsError{"a worker has no document to load a page into", {}, {}}));
            return;
        }
        const Value args[] = {m_engine->string(address)};
        const auto promise = load.call({}, args);
        if (!promise) {
            done(std::unexpected(promise.error()));
            return;
        }
        const auto shared = std::make_shared<std::function<void(std::expected<void, JsError>)>>(std::move(done));
        const Value handlers[] = {
            m_engine->function("loaded", [shared](CallInfo &) {
                (*shared)({});
                return Value();
            }),
            m_engine->function("loadFailed", [shared](CallInfo &call) {
                const Value error = call.arg(0), stack = error.get("stack");
                (*shared)(std::unexpected(JsError{error.toString(), stack.isString() ? stack.toString() : std::string(), error}));
                return Value();
            }),
        };
        if (const auto chained = promise->get("then").call(*promise, handlers); !chained)
            (*shared)(std::unexpected(chained.error()));
    });
}

void Host::logMemory(const char *when, double intervalMs)
{
    if (onLog) {
        const MemoryUsage memory = m_engine->memoryUsage();
        char text[256];
        snprintf(text, sizeof text,
                 "%s: heap %.1f MB used of %.1f MB (code %.1f MB, of it bytecode %.1f MB; script texts %.1f MB), %.1f MB in buffers outside the heap, %.1f MB of the engine's own",
                 when, memory.heapUsed / 1048576.0, memory.heapTotal / 1048576.0, memory.code / 1048576.0, memory.bytecode / 1048576.0,
                 memory.sources / 1048576.0, memory.external / 1048576.0, memory.malloced / 1048576.0);
        std::string line = text;
        for (const auto &report : memoryReports)
            line += "; " + report();
#ifdef __GLIBC__
        if (m_options.kind == HostOptions::Kind::Window) {
            // Of the whole process: what malloc has handed out, what it keeps
            // for later, and its large blocks, which are mappings of their own.
            // mallinfo2() is of glibc 2.33.  It is looked up when the program
            // runs, so that a library built against an older glibc (the one
            // that is given out) still has these figures on a newer one.
            struct Info {
                size_t arena, ordblks, smblks, hblks, hblkhd, usmblks, fsmblks, uordblks, fordblks, keepcost;
            };
            static const auto mallinfo2 = reinterpret_cast<Info (*)()>(dlsym(RTLD_DEFAULT, "mallinfo2"));
            if (mallinfo2) {
                const Info info = mallinfo2();
                snprintf(text, sizeof text, "; malloc of the process: %.1f MB in use, %.1f MB free but held, %.1f MB of the use in mappings",
                         (info.uordblks + info.hblkhd) / 1048576.0, info.fordblks / 1048576.0, info.hblkhd / 1048576.0);
                line += text;
            }
        }
#endif
        log("memory", line);
    }
    if (intervalMs > 0) {
        // The timer may outlive the host.
        auto alive = std::make_shared<bool>(true);
        addCleanup([alive] { *alive = false; });
        m_platform.loop.postDelayed(intervalMs, [this, alive, intervalMs] {
            if (*alive)
                logMemory("now", intervalMs);
        });
    }
}

Host::~Host()
{
    logMemory("at the end");
    m_options.objectUrls->forget(this);
    if (!m_options.profileDirectory.empty()) {
        // window.cpuprofile, or worker-<name>.cpuprofile with what is not a letter or a digit replaced.
        std::string name = m_options.kind == HostOptions::Kind::Window ? "window" : "worker-" + m_options.environment.workerName;
        for (char &c : name) {
            if (!isalnum(static_cast<unsigned char>(c)) && c != '-')
                c = '_';
        }
        const std::string path = m_options.profileDirectory + "/" + name + ".cpuprofile";
        const std::string profile = m_engine->stopCpuProfile();
        if (FILE *file = fopen(path.c_str(), "w")) {
            fwrite(profile.data(), 1, profile.size(), file);
            fclose(file);
        } else {
            fprintf(stderr, "ewgl: cannot write %s\n", path.c_str());
        }
    }
    for (auto it = m_cleanups.rbegin(); it != m_cleanups.rend(); ++it)
        (*it)();
    // Values must go before the engine they belong to.
    m_cleanups.clear();
    m_internal = Value();
}

std::expected<Value, JsError> Host::evaluate(std::string_view source, std::string_view name)
{
    if (m_platform.surface)
        m_platform.surface->activate();
    auto result = m_engine->evaluate(source, name);
    m_engine->runMicrotasks();
    return result;
}

void Host::runTask(const std::function<void()> &task)
{
    if (m_platform.surface)
        m_platform.surface->activate();
    task();
    m_engine->runMicrotasks();
}

void Host::callback(const Value &function, const Value &thisValue, std::span<const Value> args)
{
    runTask([&] {
        if (auto result = function.call(thisValue, args); !result)
            reportUncaught(result.error());
    });
}

void Host::reportUncaught(const JsError &error)
{
    // With the exception at hand, script reports it: the `error` event of the
    // global scope, and then back here without the exception (native.reportError).
    if (error.exception.impl()) {
        const Value report = m_internal.get("reportError");
        if (report.isFunction()) {
            const Value args[] = {error.exception};
            if (report.call({}, args))
                return;
        }
    }
    // The handlers may pass the error to another thread; the exception stays here.
    JsError copy = error;
    copy.exception = Value();
    copy.message = "Uncaught " + copy.message;
    if (onUncaught) {
        onUncaught(copy);
        return;
    }
    // V8 starts the stack with the message; do not print it twice.
    if (error.stack.starts_with(error.message))
        onConsole(LogLevel::Error, "Uncaught " + error.stack);
    else
        onConsole(LogLevel::Error, error.stack.empty() ? copy.message : copy.message + "\n" + error.stack);
}

void runInternal(Host &host, std::string_view name, std::string_view source, const Value &native)
{
    auto function = host.engine().evaluate(source, name);
    if (function) {
        const Value args[] = {native, host.internal()};
        function = function->call({}, args);
    }
    if (!function) {
        fprintf(stderr, "ewgl: internal script %.*s failed: %s\n%s\n", int(name.size()), name.data(),
                function.error().message.c_str(), function.error().stack.c_str());
        abort();
    }
}

} // namespace ewgl
