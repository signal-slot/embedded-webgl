// ewgl-run-native: ewgl-run without Qt.  Evaluates JavaScript files in the
// runtime on the platform adapter that the Slint and Flutter bindings use
// (runtime/platform/native), and runs its event loop.
//
// Usage: ewgl-run-native [--icu FILE] [--timeout MS] [--wait] [--worker] [--url PAGE_URL] [--arg VALUE]...
//                        [--import-map FILE] (FILE | --import NAME=MODULE)... [-e EXPRESSION]...
//
// The options mean what they mean to ewgl-run (examples/run/main.cpp); the
// ones that are missing here are not implemented yet.  __runner has quit,
// env, engine, args and imports.
//
// The process ends when a script calls __runner.quit(code), when no timer is
// pending (unless --wait is given), or at the timeout (exit code 124).

#include "host.h"
#include "platform/allocator.h"
#include "platform/native/environment.h"
#include "platform/native/eventloop.h"
#include "platform/native/threadfactory.h"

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

struct Step {
    enum class Kind { File, Import, Expression };
    Kind kind;
    std::string text;
};

} // namespace

int main(int argc, char **argv)
{
    // Before any thread starts (platform/allocator.h).
    ewgl::tuneAllocator();

    std::vector<Step> steps;
    std::vector<std::string> expressions, scriptArgs;
    std::string icu = EWGL_DEFAULT_ICU_DATA, pageUrl, importMapFile;
    int timeout = 10000;
    bool wait = false, worker = false;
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
        else if (arg == "--import" && more) steps.push_back({Step::Kind::Import, argv[++i]});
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
                        "                       [--import-map FILE] (FILE | --import NAME=MODULE)... [-e EXPRESSION]...\n");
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

    ewgl::NativeThreadFactory threads;
    ewgl::Host host(ewgl::Platform{loop, nullptr, &threads, nullptr, nullptr}, options);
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
