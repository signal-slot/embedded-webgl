#include "webapi/scripts.h"

#include "host.h"

#include <algorithm>
#include <cstdio>
#include <string>
#include <utility>
#include <vector>

namespace ewgl {

namespace {

std::string quote(const std::string &text)
{
    std::string out = "\"";
    for (const char c : text) {
        if (c == '"' || c == '\\') { out += '\\'; out += c; }
        else if (static_cast<unsigned char>(c) < 0x20) { char buffer[8]; snprintf(buffer, sizeof buffer, "\\u%04x", c); out += buffer; }
        else out += c;
    }
    return out + "\"";
}

std::string number(double value)
{
    char buffer[32];
    snprintf(buffer, sizeof buffer, "%.17g", value);
    return buffer;
}

std::string toJson(const Environment &e)
{
    std::string languages;
    for (const std::string &language : e.languages)
        languages += (languages.empty() ? "" : ",") + quote(language);
    return "({url:" + quote(e.url) + ",userAgent:" + quote(e.userAgent) + ",languages:[" + languages + "],platform:" + quote(e.platform)
        + ",hardwareConcurrency:" + number(e.hardwareConcurrency) + ",width:" + number(e.width) + ",height:" + number(e.height)
        + ",devicePixelRatio:" + number(e.devicePixelRatio) + ",screenWidth:" + number(e.screenWidth) + ",screenHeight:"
        + number(e.screenHeight) + ",frameInterval:" + number(e.frameInterval) + ",workerName:" + quote(e.workerName)
        + ",workerScriptUrl:" + quote(e.workerScriptUrl) + ",scriptBase:" + quote(e.scriptBase)
        + ",importMap:" + quote(e.importMap) + ",importMapBase:" + quote(e.importMapBase) + "})";
}

// The leading number of a script's name says where it belongs:
// 10-29 every global scope, 30-49 windows, 50-69 workers.
bool belongsTo(HostOptions::Kind kind, const char *name)
{
    if (name[0] < '3')
        return true;
    return (name[0] < '5') == (kind == HostOptions::Kind::Window);
}

} // namespace

void installScripts(Host &host)
{
    Engine &engine = host.engine();
    Value native = engine.object();
    native.set("now", engine.function("now", [&host](CallInfo &call) { return call.engine.number(host.loop().now()); }));
    native.set("reportError", engine.function("reportError", [&host](CallInfo &call) {
        const Value error = call.arg(0);
        const Value stack = error.get("stack");
        host.reportUncaught({error.toString(), stack.isString() ? stack.toString() : std::string(), {}});
        return Value();
    }));
    native.set("environment", *engine.evaluate(toJson(host.options().environment), "ewgl:environment"));
    std::vector<std::pair<double, std::string>> times;
    for (int i = 0; i < embeddedScriptCount; ++i) {
        const EmbeddedScript &script = embeddedScripts[i];
        if (!belongsTo(host.options().kind, script.name))
            continue;
        const double start = host.loop().now();
        runInternal(host, std::string("ewgl:") + script.name, script.source, native);
        times.emplace_back(host.loop().now() - start, script.name);
    }
    std::sort(times.rbegin(), times.rend());
    for (size_t i = 0; i < times.size() && i < 6; ++i) {
        char text[96];
        snprintf(text, sizeof text, "%s%s %.1f", i ? ", " : "", times[i].second.c_str(), times[i].first);
        host.webApiScripts += text;
    }
}

} // namespace ewgl
