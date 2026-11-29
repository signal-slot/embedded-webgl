// Records which members of the host objects Mapbox GL JS touches.
// Shared by the main thread (host.mjs) and the worker threads (worker-boot.cjs).
'use strict';

const counts = new Map();
let phase = '';
function setPhase(name) { phase = name; }

// kind: get, set, call, in, missing (read of a member the host does not define)
function record(iface, member, kind) {
    const key = `${iface}.${member}\t${kind}`;
    const entry = counts.get(key);
    if (entry) entry.n++; else counts.set(key, {n: 1, phase});
}

// Host methods run with recording suspended, so that only accesses made by
// Mapbox GL JS are counted.  outside() re-enables it for callbacks into Mapbox.
let depth = 0;
function inside(fn) {
    depth++;
    try { return fn(); } finally { depth--; }
}
function outside(fn) {
    const saved = depth;
    depth = 0;
    try { return fn(); } finally { depth = saved; }
}

// Wraps an object so that every property access is recorded under `iface`.
function traced(target, iface, options = {}) {
    const note = (p, kind) => { if (depth === 0 && p[0] !== '_') record(iface, p, kind); };
    return new Proxy(target, {
        get(t, p, receiver) {
            if (typeof p === 'symbol') return Reflect.get(t, p, receiver);
            if (p in t) {
                const v = inside(() => Reflect.get(t, p, receiver));
                if (typeof v !== 'function' || p === 'constructor' || options.plain) {
                    note(p, 'get');
                    return v;
                }
                note(p, 'call');
                return function (...args) { return inside(() => v.apply(this, args)); };
            }
            if (options.fallback) return options.fallback(p);
            if (p !== 'then' && p !== 'toJSON') note(p, 'missing');
            return undefined;
        },
        set(t, p, v, receiver) {
            if (typeof p !== 'symbol') note(p, 'set');
            return inside(() => Reflect.set(t, p, v, receiver));
        },
        has(t, p) {
            if (typeof p !== 'symbol') note(p, 'in');
            return Reflect.has(t, p);
        }
    });
}

// Replaces a global by an accessor that counts reads.
function countGlobal(scope, name) {
    const d = Object.getOwnPropertyDescriptor(scope, name);
    if (!d) return false;
    let value = 'value' in d ? d.value : d.get.call(scope);
    Object.defineProperty(scope, name, {
        configurable: true,
        enumerable: d.enumerable,
        get() { record('global', name, 'get'); return value; },
        set(v) { value = v; }
    });
    return true;
}

function dump() {
    return [...counts].map(([key, {n, phase}]) => {
        const [api, kind] = key.split('\t');
        return [api, kind, n, phase];
    });
}

// Logs every fetch() without its query string, which may carry an access token.
const fetches = [];
function logFetch(scope) {
    const original = scope.fetch;
    scope.fetch = function (input, init) {
        const url = new URL(typeof input === 'string' ? input : input.url);
        const entry = {method: init?.method ?? input.method ?? 'GET', url: `${url.origin}${url.pathname}`, phase, start: Math.round(performance.timeOrigin + performance.now())};
        fetches.push(entry);
        return original.call(this, input, init).then((response) => {
            entry.status = response.status;
            entry.ms = Math.round(performance.timeOrigin + performance.now()) - entry.start;
            entry.type = response.headers.get('content-type');
            for (const reader of ['arrayBuffer', 'json', 'text']) {
                const read = response[reader];
                response[reader] = function () {
                    return read.call(this).finally(() => { entry.bodyMs = Math.round(performance.timeOrigin + performance.now()) - entry.start; });
                };
            }
            return response;
        }, (error) => {
            entry.error = error.name;
            throw error;
        });
    };
}

module.exports = {record, setPhase, fetches, logFetch, traced, inside, outside, countGlobal, dump};
