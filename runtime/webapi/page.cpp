// Loading a page from its HTML document: what the loader (js/43-page.js)
// needs of the host.  Page scripts do not reach these functions.

#include "host.h"

#include <fstream>
#include <iterator>
#include <memory>
#include <string>

namespace ewgl {

void installPage(Host &host)
{
    Engine &engine = host.engine();
    const Value internal = host.internal();

    // pageEvaluate(source, name, line): runs a classic script of the
    // document.  An exception, also one of the compiler, is reported as
    // uncaught (the `error` event of the window) and does not reach the loader:
    // the scripts after this one still run.
    internal.set("pageEvaluate", engine.function("pageEvaluate", [&host](CallInfo &call) {
        const std::string source = call.arg(0).toString(), name = call.arg(1).toString();
        const auto result = call.engine.evaluate(source, name, int(call.arg(2).toNumber()));
        if (!result)
            host.reportUncaught(result.error());
        return Value();
    }));

    // pageReadFile(path) -> the bytes of a file of this machine, as an
    // ArrayBuffer.  The loader decides who may ask: the embedder, for the
    // document, and a document that is itself a file, for its scripts.
    internal.set("pageReadFile", engine.function("pageReadFile", [](CallInfo &call) {
        const std::string path = call.arg(0).toString();
        std::ifstream file(path, std::ios::binary);
        if (!file) {
            call.throwError("cannot read " + path);
            return Value();
        }
        auto bytes = std::make_shared<std::string>(std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>());
        return call.engine.arrayBuffer(bytes->data(), bytes->size(), [bytes] {});
    }));

    // pageFailed(message): a script of the document could not be loaded.  A
    // browser writes that to its console; here the embedder hears of it the
    // way it hears of an uncaught exception.  The window gets no `error`
    // event, as in a browser: the element of the script got one.
    internal.set("pageFailed", engine.function("pageFailed", [&host](CallInfo &call) {
        const JsError error{call.arg(0).toString(), {}, {}};
        if (host.onUncaught)
            host.onUncaught(error);
        else
            host.onConsole(LogLevel::Error, error.message);
        return Value();
    }));
}

} // namespace ewgl
