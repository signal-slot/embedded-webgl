// ES modules: what the loader (js/28-modules.js) needs of the engine, and
// the reading of module scripts that are files of this machine.

#include "host.h"

#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>

namespace ewgl {

namespace {

// The last part of an address, for the log: the rest may hold what is not for a log.
std::string shortName(const std::string &url)
{
    const size_t end = url.find_first_of("?#");
    const std::string path = url.substr(0, end);
    const size_t slash = path.find_last_of('/');
    return slash == std::string::npos ? path : path.substr(slash + 1);
}

// The exception the engine caught, as it was; a message when there is none.
void rethrow(CallInfo &call, const JsError &error)
{
    if (error.exception.isUndefined())
        call.throwError(error.message);
    else
        call.throwValue(error.exception);
}

} // namespace

void installModules(Host &host)
{
    Engine &engine = host.engine();
    const Value internal = host.internal();

    // moduleCompile(source, url) -> the specifiers of its static imports, one per line.
    // moduleCompile(source, url, name, line, metaUrl) for a module written in a document (Engine::InlineModule).
    internal.set("moduleCompile", engine.function("moduleCompile", [&host](CallInfo &call) {
        const double start = host.loop().now();
        const std::string source = call.arg(0).toString(), url = call.arg(1).toString();
        Engine::InlineModule inlineOf;
        const bool isInline = call.arg(2).isString();
        if (isInline)
            inlineOf = {call.arg(2).toString(), int(call.arg(3).toNumber()), call.arg(4).toString()};
        const auto specifiers = call.engine.compileModule(source, url, isInline ? &inlineOf : nullptr);
        if (host.onLog) {
            char text[64];
            snprintf(text, sizeof text, ": %zu bytes compiled in %.1f ms", source.size(), host.loop().now() - start);
            host.log("module", shortName(url) + text);
        }
        if (!specifiers) {
            rethrow(call, specifiers.error());
            return Value();
        }
        std::string lines;
        for (const std::string &specifier : *specifiers)
            lines += (lines.empty() ? "" : "\n") + specifier;
        return call.engine.string(lines);
    }));
    internal.set("moduleHas", engine.function("moduleHas", [](CallInfo &call) {
        return call.engine.boolean(call.engine.hasModule(call.arg(0).toString()));
    }));
    // moduleResolve(referrer, specifier, url)
    internal.set("moduleResolve", engine.function("moduleResolve", [](CallInfo &call) {
        call.engine.resolveModule(call.arg(0).toString(), call.arg(1).toString(), call.arg(2).toString());
        return Value();
    }));
    // moduleEvaluate(url) -> a promise that settles when the module has run
    internal.set("moduleEvaluate", engine.function("moduleEvaluate", [&host](CallInfo &call) {
        const double start = host.loop().now();
        const std::string url = call.arg(0).toString();
        auto result = call.engine.evaluateModule(url);
        if (host.onLog) {
            // Up to the first await of the graph; what follows runs in later tasks.
            char text[64];
            snprintf(text, sizeof text, ": linked and run in %.1f ms", host.loop().now() - start);
            host.log("module", shortName(url) + text);
        }
        if (!result) {
            rethrow(call, result.error());
            return Value();
        }
        return *result;
    }));
    internal.set("moduleNamespace", engine.function("moduleNamespace", [](CallInfo &call) {
        return call.engine.moduleNamespace(call.arg(0).toString());
    }));
    internal.set("moduleSetImportHook", engine.function("moduleSetImportHook", [](CallInfo &call) {
        call.engine.setImportHook(call.arg(0));
        return Value();
    }));
    // moduleReadFile(path) -> the text of a file of this machine.  The loader
    // decides who may ask; page scripts do not reach this.
    internal.set("moduleReadFile", engine.function("moduleReadFile", [&host](CallInfo &call) {
        const double start = host.loop().now();
        const std::string path = call.arg(0).toString();
        std::ifstream file(path, std::ios::binary);
        if (!file) {
            call.throwError("cannot read " + path);
            return Value();
        }
        const std::string text((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
        Value string = call.engine.string(text);
        if (host.onLog) {
            char line[64];
            snprintf(line, sizeof line, ": %zu bytes read in %.1f ms", text.size(), host.loop().now() - start);
            host.log("module", shortName(path) + line);
        }
        return string;
    }));
}

} // namespace ewgl
