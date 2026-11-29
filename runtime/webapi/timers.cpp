// setTimeout, setInterval, their clear functions and queueMicrotask.
//
// Not implemented: string handlers, and the 4 ms clamp HTML applies to
// timers nested more than five levels deep.

#include "host.h"

#include <memory>
#include <unordered_map>

namespace mbrt {

namespace {

struct Timers {
    Host &host;
    // JavaScript id -> event loop id.  The two are kept separate so that an
    // interval and a timeout share one id space, as HTML requires.
    std::unordered_map<uint32_t, EventLoop::TimerId> active;
    uint32_t nextId = 0;

    Value add(CallInfo &call, bool repeat)
    {
        const Value handler = call.arg(0);
        if (!handler.isFunction()) {
            call.throwTypeError("Timer handler must be a function");
            return Value();
        }
        double delay = call.arg(1).isUndefined() ? 0 : call.arg(1).toNumber();
        if (!(delay > 0))
            delay = 0;
        std::vector<Value> args(call.args.begin() + std::min<size_t>(2, call.args.size()), call.args.end());
        const uint32_t id = ++nextId;
        auto fire = [this, id, repeat, handler, args = std::move(args)] {
            if (!repeat)
                active.erase(id);
            host.callback(handler, {}, args);
        };
        active[id] = repeat ? host.loop().postRepeating(delay, fire) : host.loop().postDelayed(delay, fire);
        return call.engine.number(id);
    }

    Value clear(CallInfo &call)
    {
        const auto it = active.find(uint32_t(call.arg(0).toNumber()));
        if (it != active.end()) {
            host.loop().cancel(it->second);
            active.erase(it);
        }
        return Value();
    }
};

} // namespace

void installTimers(Host &host)
{
    Engine &engine = host.engine();
    // Owned by the native functions, which live as long as the engine.
    auto timers = std::make_shared<Timers>(host);
    Value global = engine.global();
    global.set("setTimeout", engine.function("setTimeout", [timers](CallInfo &call) { return timers->add(call, false); }));
    global.set("setInterval", engine.function("setInterval", [timers](CallInfo &call) { return timers->add(call, true); }));
    const Value clear = engine.function("clearTimeout", [timers](CallInfo &call) { return timers->clear(call); });
    global.set("clearTimeout", clear);
    global.set("clearInterval", clear);
    // The engine's own microtask queue keeps the ordering with promise jobs right.
    runInternal(host, "mbrt:queueMicrotask", R"JS((function () {
        'use strict';
        const resolved = Promise.resolve();
        const report = globalThis.setTimeout;
        globalThis.queueMicrotask = function queueMicrotask(callback) {
            if (typeof callback !== 'function') throw new TypeError('queueMicrotask: callback must be a function');
            // An exception in a microtask is reported, not turned into a rejection.
            resolved.then(callback).catch((error) => report(() => { throw error; }));
        };
    }))JS", {});
}

} // namespace mbrt
