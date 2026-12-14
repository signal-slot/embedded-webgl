// The parts of the Web API layer that are written in JavaScript
// (runtime/webapi/js), compiled into the library.

#pragma once

namespace ewgl {

struct EmbeddedScript {
    const char *name;   // file name; the leading number is the load order
    const char *source; // an expression yielding function (native, internal)
};

extern const EmbeddedScript embeddedScripts[];
extern const int embeddedScriptCount;

} // namespace ewgl
