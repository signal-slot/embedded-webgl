// performance: now(), timeOrigin, and the User Timing calls (mark, measure
// and the entry lists).  Resource Timing entries are not recorded yet, so
// getEntriesByType('resource') is empty.

#include "host.h"

namespace mbrt {

namespace {

const char script[] = R"JS((function (native) {
    'use strict';
    const entries = [];
    const entry = (name, entryType, startTime, duration, detail) => ({
        name, entryType, startTime, duration, detail: detail === undefined ? null : detail,
        toJSON() { return {name, entryType, startTime, duration, detail: this.detail}; }
    });
    const markTime = (name) => {
        for (let i = entries.length - 1; i >= 0; i--) if (entries[i].entryType === 'mark' && entries[i].name === name) return entries[i].startTime;
        throw new DOMExceptionLike(`Failed to execute 'measure' on 'Performance': The mark '${name}' does not exist.`);
    };
    // DOMException arrives with the DOM; a SyntaxError carries the same name until then.
    const DOMExceptionLike = function (message) { const e = new Error(message); e.name = 'SyntaxError'; return e; };
    const time = (value, fallback) => (value === undefined ? fallback : typeof value === 'number' ? value : markTime(String(value)));
    const insert = (e) => {
        // Keep the list ordered by startTime, as the entry lists are.
        let i = entries.length;
        while (i > 0 && entries[i - 1].startTime > e.startTime) i--;
        entries.splice(i, 0, e);
        return e;
    };
    globalThis.performance = {
        now: native.now,
        timeOrigin: native.timeOrigin,
        mark(name, options = {}) {
            if (arguments.length === 0) throw new TypeError("Failed to execute 'mark' on 'Performance': 1 argument required, but only 0 present.");
            return insert(entry(String(name), 'mark', options.startTime === undefined ? native.now() : options.startTime, 0, options.detail));
        },
        measure(name, startOrOptions, endMark) {
            if (arguments.length === 0) throw new TypeError("Failed to execute 'measure' on 'Performance': 1 argument required, but only 0 present.");
            let start, end, detail;
            if (startOrOptions !== null && typeof startOrOptions === 'object') {
                const o = startOrOptions;
                detail = o.detail;
                end = o.end !== undefined ? time(o.end) : o.start !== undefined && o.duration !== undefined ? time(o.start) + o.duration : native.now();
                start = o.start !== undefined ? time(o.start) : o.duration !== undefined ? end - o.duration : 0;
            } else {
                end = time(endMark, native.now());
                start = time(startOrOptions, 0);
            }
            return insert(entry(String(name), 'measure', start, end - start, detail));
        },
        clearMarks(name) { remove('mark', name); },
        clearMeasures(name) { remove('measure', name); },
        getEntries() { return entries.slice(); },
        getEntriesByType(type) { return entries.filter((e) => e.entryType === type); },
        getEntriesByName(name, type) { return entries.filter((e) => e.name === name && (type === undefined || e.entryType === type)); },
        toJSON() { return {timeOrigin: native.timeOrigin}; }
    };
    function remove(type, name) {
        for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].entryType === type && (name === undefined || entries[i].name === name)) entries.splice(i, 1);
        }
    }
}))JS";

} // namespace

void installPerformance(Host &host)
{
    Engine &engine = host.engine();
    Value native = engine.object();
    native.set("now", engine.function("now", [&host](CallInfo &call) { return call.engine.number(host.loop().now()); }));
    native.set("timeOrigin", engine.number(host.loop().timeOrigin()));
    runInternal(host, "mbrt:performance", script, native);
}

} // namespace mbrt
