// Runtime API tracer. Loaded before Mapbox GL JS in the page and (through a
// wrapped Worker constructor) in every worker. It wraps the methods,
// accessors and constructors of every Web platform interface exposed on the
// global object and counts calls per phase. Mapbox GL JS itself is unmodified.
//
// Not traced: plain data properties (e.g. WebGL constants) and ECMAScript
// built-ins other than the few listed in JS_TRACED.
(function () {
    'use strict';
    var global = self;
    if (global.__trace) return;

    var isWorker = typeof WorkerGlobalScope !== 'undefined' && global instanceof WorkerGlobalScope;
    var counts = Object.create(null);   // "phase\tapi" -> count
    var stats = Object.create(null);    // "phase\tname" -> number (sums)
    var phase = 'script';
    var paused = 0;

    // Originals used by the tracer itself, captured before wrapping.
    var OrigBroadcastChannel = global.BroadcastChannel;
    var OrigWorker = global.Worker;
    var OrigBlob = global.Blob;
    var createObjectURL = global.URL && global.URL.createObjectURL.bind(global.URL);
    var origSetTimeout = global.setTimeout.bind(global);
    var apply = Reflect.apply, construct = Reflect.construct;

    function hit(api) {
        if (paused) return;
        var key = phase + '\t' + api;
        counts[key] = (counts[key] || 0) + 1;
    }
    function addStat(name, value) {
        if (paused) return;
        var key = phase + '\t' + name;
        stats[key] = (stats[key] || 0) + value;
    }

    // ECMAScript globals: not traced, except JS_TRACED.
    var JS_GLOBALS = ('Object Function Array Number Boolean String Symbol BigInt Math JSON Reflect Proxy Promise Date RegExp ' +
        'Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError SuppressedError ' +
        'Map Set WeakMap WeakSet ArrayBuffer SharedArrayBuffer DataView Atomics Iterator AsyncDisposableStack DisposableStack ' +
        'Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float16Array Float32Array Float64Array ' +
        'BigInt64Array BigUint64Array globalThis eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent encodeURI ' +
        'encodeURIComponent escape unescape undefined NaN Infinity').split(' ');
    var JS_TRACED = ['WeakRef', 'FinalizationRegistry', 'Intl', 'WebAssembly'];
    var skip = Object.create(null);
    JS_GLOBALS.forEach(function (n) { skip[n] = true; });
    ['__trace', 'window', 'self', 'top', 'parent', 'frames', 'globalThis', 'constructor'].forEach(function (n) { skip[n] = true; });

    var GLOBAL_OWNERS = {Window: 1, WorkerGlobalScope: 1, DedicatedWorkerGlobalScope: 1, WindowProperties: 1, EventTarget: 0};
    function apiName(owner, member) {
        return GLOBAL_OWNERS[owner] ? member : owner + '.' + member;
    }

    function typeName(value) {
        if (value === null) return 'null';
        if (value === undefined) return 'undefined';
        if (typeof value !== 'object' && typeof value !== 'function') return typeof value;
        try {
            var proto = Object.getPrototypeOf(value);
            return (proto && proto.constructor && proto.constructor.name) || 'Object';
        } catch (e) {
            return 'Object';
        }
    }

    function sanitizeUrl(url) {
        return String(url)
            .replace(/([?&](?:access_token|sku|key|token)=)[^&]*/g, '$1<redacted>')
            .replace(/^blob:.*/, 'blob:<id>')
            .replace(/^data:([^;,]*).*/, 'data:$1,<data>');
    }

    // Extra detail appended to the API name for calls where the argument
    // decides which code path an implementation needs.
    var ARG0_STRING = {addEventListener: 1, removeEventListener: 1, getContext: 1, getExtension: 1, createElement: 1,
        getEntriesByType: 1, importScripts: 0, matchMedia: 1, querySelector: 1, getAttribute: 1, setAttribute: 1, removeAttribute: 1};
    var GL_TYPED = /^(texImage2D|texSubImage2D|texImage3D|texSubImage3D|compressedTexImage2D|bufferData|bufferSubData|readPixels|uniform\d\w*v|uniformMatrix\w+|drawBuffers|invalidateFramebuffer)$/;

    function detail(owner, member, args) {
        if (ARG0_STRING[member] && typeof args[0] === 'string') return '(' + args[0] + ')';
        if (member === 'createElementNS') return '(' + args[1] + ')';
        if (owner === 'WebGL2RenderingContext' || owner === 'WebGLRenderingContext') {
            if (member === 'getParameter' && typeof args[0] === 'number') return '(0x' + args[0].toString(16).toUpperCase() + ')';
            if (GL_TYPED.test(member)) {
                var types = [];
                for (var i = 0; i < args.length; i++) {
                    if (typeof args[i] === 'object') types.push(typeName(args[i]));
                }
                return '/' + args.length + (types.length ? ':' + types.join(',') : '');
            }
        }
        if (member === 'postMessage') {
            var transfer = args[1];
            if (transfer && !Array.isArray(transfer) && transfer.transfer) transfer = transfer.transfer;
            if (Array.isArray(transfer) && transfer.length) {
                var seen = {}, bytes = 0;
                for (var j = 0; j < transfer.length; j++) {
                    seen[typeName(transfer[j])] = 1;
                    if (transfer[j] instanceof ArrayBuffer) bytes += transfer[j].byteLength;
                }
                addStat('postMessage.transferredObjects', transfer.length);
                addStat('postMessage.transferredBytes', bytes);
                return '[transfer:' + Object.keys(seen).sort().join(',') + ']';
            }
            return '[no transfer]';
        }
        if (member === 'fetch' || (owner === 'XMLHttpRequest' && member === 'open')) {
            var url = member === 'fetch' ? (typeof args[0] === 'string' ? args[0] : args[0] && args[0].url) : args[1];
            try {
                var u = new URL(sanitizeUrl(url), global.location && global.location.href);
                var path = u.protocol === 'blob:' || u.protocol === 'data:' ? '' : u.pathname.replace(/\/\d+(?=\/|\.|$)/g, '/{n}').replace(/[0-9a-f]{16,}/g, '{hash}');
                return '(' + u.protocol + '//' + u.host + path + ')';
            } catch (e) {
                return '(unparsed url)';
            }
        }
        if (member === 'createImageBitmap' || member === 'drawImage') return '(' + typeName(args[0]) + ')/' + args.length;
        return '';
    }

    function wrapFunction(name, owner, member, original) {
        var wrapped = function () {
            if (!paused) {
                var extra = '';
                try { extra = detail(owner, member, arguments); } catch (e) { extra = ''; }
                hit(name + extra);
            }
            return apply(original, this, arguments);
        };
        try {
            Object.defineProperty(wrapped, 'name', {value: original.name, configurable: true});
            Object.defineProperty(wrapped, 'length', {value: original.length, configurable: true});
        } catch (e) { /* ignore */ }
        return wrapped;
    }

    function wrapMembers(owner, object, isStatic) {
        var keys;
        try { keys = Object.getOwnPropertyNames(object); } catch (e) { return; }
        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            if (key === 'constructor' || key === 'prototype' || key === 'name' || key === 'length' || key === 'caller' || key === 'arguments') continue;
            var d;
            try { d = Object.getOwnPropertyDescriptor(object, key); } catch (e) { continue; }
            if (!d || !d.configurable) continue;
            var label = isStatic ? owner + '.' + key : apiName(owner, key);
            try {
                if (typeof d.value === 'function') {
                    // Static members that are themselves interfaces (WebAssembly.Module, Intl.Collator, ...)
                    if (isStatic && d.value.prototype && /^[A-Z]/.test(key)) {
                        wrapMembers(owner + '.' + key, d.value.prototype, false);
                        d.value = wrapConstructor(owner + '.' + key, d.value);
                    } else {
                        d.value = wrapFunction(label, owner, key, d.value);
                    }
                    Object.defineProperty(object, key, d);
                } else if (d.get || d.set) {
                    if (d.get) d.get = wrapAccessor(label + ' [get]', d.get);
                    if (d.set) d.set = wrapAccessor(label + ' [set]', d.set);
                    Object.defineProperty(object, key, d);
                }
            } catch (e) { /* leave untouched */ }
        }
    }

    function wrapAccessor(label, original) {
        return function () {
            hit(label);
            return apply(original, this, arguments);
        };
    }

    function wrapConstructor(name, original) {
        var proxy = new Proxy(original, {
            construct: function (target, args, newTarget) {
                var extra = '';
                if (name === 'Worker') extra = '(' + sanitizeUrl(args[0]) + (args[1] && args[1].type ? ', type=' + args[1].type : '') + ')';
                if (name === 'OffscreenCanvas' || name === 'ImageData') extra = '/' + args.length;
                hit('new ' + name + extra);
                return construct(target, args, newTarget === proxy ? target : newTarget);
            },
            apply: function (target, thisArg, args) {
                hit(name + '()');
                return apply(target, thisArg, args);
            }
        });
        return proxy;
    }

    // --- wrap everything reachable from the global object -------------------

    var done = [];
    function wrapGlobalsOf(object, ownerLabel) {
        var names = Object.getOwnPropertyNames(object);
        for (var i = 0; i < names.length; i++) {
            var name = names[i];
            if (skip[name] && JS_TRACED.indexOf(name) < 0) continue;
            var d;
            try { d = Object.getOwnPropertyDescriptor(object, name); } catch (e) { continue; }
            if (!d) continue;
            try {
                if ('value' in d) {
                    var value = d.value;
                    if (typeof value === 'function' && value.prototype && /^[A-Z]/.test(name)) {
                        if (done.indexOf(value) >= 0) continue;
                        done.push(value);
                        wrapMembers(name, value.prototype, false);
                        wrapMembers(name, value, true);
                        if (d.writable || d.configurable) {
                            object[name] = wrapConstructor(name, value);
                        }
                    } else if (typeof value === 'function') {
                        if (d.configurable || d.writable) {
                            d.value = wrapFunction(name, ownerLabel, name, value);
                            if (d.configurable) Object.defineProperty(object, name, d); else object[name] = d.value;
                        }
                    } else if (value && typeof value === 'object' && JS_TRACED.indexOf(name) >= 0) {
                        wrapMembers(name, value, true); // namespaces: WebAssembly, Intl
                    }
                } else if (d.configurable) {
                    if (d.get) d.get = wrapAccessor(name + ' [get]', d.get);
                    if (d.set) d.set = wrapAccessor(name + ' [set]', d.set);
                    Object.defineProperty(object, name, d);
                }
            } catch (e) { /* leave untouched */ }
        }
    }

    paused++;
    wrapGlobalsOf(global, isWorker ? 'WorkerGlobalScope' : 'Window');
    // Named objects whose interface is not exposed as a global constructor are
    // covered through their prototypes above (console is a namespace object).
    if (global.console) wrapMembers('console', global.console, true);
    paused--;

    // --- workers: inject this script, share the phase, collect counts -------

    var channel = OrigBroadcastChannel ? new OrigBroadcastChannel('__trace') : null;
    var workerReports = Object.create(null);
    var id = isWorker ? 'worker-' + Math.random().toString(36).slice(2, 8) : 'main';

    function snapshot() {
        return {id: id, counts: counts, stats: stats};
    }

    if (channel) {
        channel.onmessage = function (event) {
            var message = event.data;
            if (isWorker) {
                if (message.type === 'phase') phase = message.phase;
                if (message.type === 'collect') channel.postMessage({type: 'report', report: snapshot()});
            } else if (message.type === 'report') {
                workerReports[message.report.id] = message.report;
            }
        };
    }

    if (!isWorker && OrigWorker) {
        var scriptUrl = document.currentScript && document.currentScript.src;
        global.Worker = new Proxy(OrigWorker, {
            construct: function (target, args) {
                hit('new Worker(' + sanitizeUrl(args[0]) + (args[1] && args[1].type ? ', type=' + args[1].type : '') + ')');
                // Module workers cannot use importScripts(); static imports run in order.
                var isModule = args[1] && args[1].type === 'module';
                var urls = [JSON.stringify(scriptUrl), JSON.stringify(String(args[0]))];
                var bootstrap = isModule ?
                    'import ' + urls[0] + ';import ' + urls[1] + ';' :
                    'importScripts(' + urls[0] + ');importScripts(' + urls[1] + ');';
                var url = createObjectURL(new OrigBlob([bootstrap], {type: 'text/javascript'}));
                return construct(target, [url, args[1]]);
            }
        });
    }

    global.__trace = {
        // For the driver's own inspection calls, which are not Mapbox GL JS.
        pause: function () { paused++; },
        resume: function () { paused--; },
        setPhase: function (name) {
            phase = name;
            if (channel && !isWorker) channel.postMessage({type: 'phase', phase: name});
        },
        collect: function () {
            if (channel) channel.postMessage({type: 'collect'});
            return new Promise(function (resolve) {
                origSetTimeout(function () {
                    var reports = [snapshot()];
                    for (var key in workerReports) reports.push(workerReports[key]);
                    resolve(reports);
                }, 500);
            });
        }
    };
})();
