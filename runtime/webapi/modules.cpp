// ES modules: what the loader (js/28-modules.js) needs of the engine, and
// the reading of module scripts that are files of this machine.

#include "host.h"

#include <fstream>
#include <iterator>
#include <string>

namespace mbrt {

namespace {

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

    // moduleCompile(source, url) -> the specifiers of its static imports, one per line
    internal.set("moduleCompile", engine.function("moduleCompile", [](CallInfo &call) {
        const auto specifiers = call.engine.compileModule(call.arg(0).toString(), call.arg(1).toString());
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
    internal.set("moduleEvaluate", engine.function("moduleEvaluate", [](CallInfo &call) {
        auto result = call.engine.evaluateModule(call.arg(0).toString());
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
    internal.set("moduleReadFile", engine.function("moduleReadFile", [](CallInfo &call) {
        const std::string path = call.arg(0).toString();
        std::ifstream file(path, std::ios::binary);
        if (!file) {
            call.throwError("cannot read " + path);
            return Value();
        }
        const std::string text((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
        return call.engine.string(text);
    }));
}

} // namespace mbrt
