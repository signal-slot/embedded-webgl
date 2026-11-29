// console.  Formatting is done in JavaScript so that it can look into
// objects; the native side only receives the finished line.

#include "host.h"

namespace mbrt {

namespace {

const char script[] = R"JS((function (native) {
    'use strict';
    const format = (value, depth) => {
        if (typeof value === 'string') return depth ? JSON.stringify(value) : value;
        if (typeof value === 'function') return `[Function: ${value.name || '(anonymous)'}]`;
        if (typeof value === 'symbol' || typeof value === 'bigint') return String(value) + (typeof value === 'bigint' ? 'n' : '');
        if (value === null || typeof value !== 'object') return String(value);
        if (value instanceof Error) return value.stack && value.stack.startsWith(String(value)) ? value.stack : `${value}\n${value.stack || ''}`.trimEnd();
        if (depth > 2) return Array.isArray(value) ? '[Array]' : '[Object]';
        try {
            if (Array.isArray(value)) return `[${value.slice(0, 100).map((v) => format(v, depth + 1)).join(', ')}${value.length > 100 ? ', ...' : ''}]`;
            if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
                return `${value.constructor.name}(${value.length}) [${Array.from(value.subarray(0, 16)).join(', ')}${value.length > 16 ? ', ...' : ''}]`;
            }
            if (value instanceof ArrayBuffer) return `ArrayBuffer(${value.byteLength})`;
            const name = value.constructor && value.constructor.name !== 'Object' ? `${value.constructor.name} ` : '';
            const keys = Object.keys(value);
            const body = keys.slice(0, 50).map((k) => `${k}: ${format(value[k], depth + 1)}`).join(', ');
            return `${name}{${body}${keys.length > 50 ? ', ...' : ''}}`;
        } catch (e) {
            return Object.prototype.toString.call(value);
        }
    };
    const line = (args) => args.map((a) => format(a, 0)).join(' ');
    const out = (level) => (...args) => { native.write(level, line(args)); };
    const timers = new Map();
    globalThis.console = {
        debug: out(0), log: out(1), info: out(2), warn: out(3), error: out(4),
        trace: (...args) => native.write(1, `Trace: ${line(args)}\n${new Error().stack.split('\n').slice(2).join('\n')}`),
        assert: (condition, ...args) => { if (!condition) native.write(4, `Assertion failed${args.length ? ': ' + line(args) : ''}`); },
        time: (label = 'default') => { timers.set(label, native.now()); },
        timeEnd: (label = 'default') => {
            if (timers.has(label)) native.write(1, `${label}: ${(native.now() - timers.get(label)).toFixed(3)} ms`);
            timers.delete(label);
        },
        group: out(1), groupCollapsed: out(1), groupEnd: () => {}
    };
}))JS";

} // namespace

void installConsole(Host &host)
{
    Engine &engine = host.engine();
    Value native = engine.object();
    native.set("write", engine.function("write", [&host](CallInfo &call) {
        const int level = int(call.arg(0).toNumber());
        host.onConsole(LogLevel(level < 0 || level > 4 ? 1 : level), call.arg(1).toString());
        return Value();
    }));
    native.set("now", engine.function("now", [&host](CallInfo &call) { return call.engine.number(host.loop().now()); }));
    runInternal(host, "mbrt:console", script, native);
}

} // namespace mbrt
