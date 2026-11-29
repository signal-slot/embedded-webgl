// Runs in Chrome before mapbox-gl.js. Wraps the WebGL 2 context that Mapbox
// creates and records every call with its arguments, so that the stream can be
// replayed against a native OpenGL ES context (tests/gl).
//
// Stream format, sent to the capture server in order:
//   one JSON array per call: [name, [args...], result]
//   {o: id}            a WebGL object (buffer, texture, uniform location, ...)
//   {d: [offset, length], t: 'Float32Array'}   bytes in the blob file
//   {img: [width, height, offset, length]}     an image source, as RGBA rows top to bottom
(function () {
    'use strict';
    var ops = [];
    var chunks = [];
    var pending = 0;
    var blobOffset = 0;
    var sequence = 0;
    var chain = Promise.resolve();
    var recording = true;
    var ids = new WeakMap();
    var nextId = 1;
    var stats = {calls: 0, bytes: 0};
    var scratch = null;
    var context = null;

    function blob(bytes) {
        var copy = new Uint8Array(bytes); // the caller may reuse its buffer
        chunks.push(copy);
        var at = blobOffset;
        blobOffset += copy.length;
        pending += copy.length;
        stats.bytes += copy.length;
        return [at, copy.length];
    }

    function imagePixels(source) {
        var w = source.width, h = source.height;
        if (source instanceof ImageData) return {img: [w, h].concat(blob(new Uint8Array(source.data.buffer, source.data.byteOffset, source.data.byteLength)))};
        scratch = scratch || new OffscreenCanvas(1, 1);
        scratch.width = w;
        scratch.height = h;
        var ctx = scratch.getContext('2d', {willReadFrequently: true});
        ctx.drawImage(source, 0, 0);
        var data = ctx.getImageData(0, 0, w, h).data;
        return {img: [w, h].concat(blob(new Uint8Array(data.buffer))), from: source.constructor.name};
    }

    function describe(v) {
        if (v === null || v === undefined) return null;
        var t = typeof v;
        if (t === 'number') return Number.isFinite(v) ? v : String(v);
        if (t === 'boolean' || t === 'string') return v;
        if (t !== 'object') return String(v);
        if (ids.has(v)) return {o: ids.get(v)};
        if (v instanceof ArrayBuffer) return {d: blob(new Uint8Array(v)), t: 'ArrayBuffer'};
        if (ArrayBuffer.isView(v)) return {d: blob(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)), t: v.constructor.name};
        if (Array.isArray(v)) return v.map(describe);
        if (typeof ImageBitmap !== 'undefined' && (v instanceof ImageBitmap || v instanceof HTMLImageElement || v instanceof HTMLCanvasElement ||
            v instanceof ImageData || v instanceof OffscreenCanvas || v instanceof HTMLVideoElement)) return imagePixels(v);
        if (/^(WebGL|EXT_|OES_|KHR_|WEBGL_)/.test(v.constructor.name) || /Extension|WebGL/.test(Object.prototype.toString.call(v))) {
            var id = nextId++;
            ids.set(v, id);
            return {o: id, type: v.constructor.name};
        }
        try { return JSON.parse(JSON.stringify(v)); } catch (e) { return String(v); }
    }

    function flush() {
        if (!ops.length) return;
        var json = new TextEncoder().encode(ops.join('\n') + '\n');
        var header = new Uint32Array([json.length, pending]);
        var body = new Blob([header, json].concat(chunks));
        var n = sequence++;
        ops = [];
        chunks = [];
        pending = 0;
        chain = chain.then(function () { return fetch('/stream?n=' + n, {method: 'POST', body: body}); });
    }

    function record(name, args, result) {
        if (!recording) return;
        stats.calls++;
        ops.push(JSON.stringify([name, Array.prototype.map.call(args, describe), describe(result)]));
        if (pending > (8 << 20) || ops.length > 20000) flush();
    }

    function wrapExtension(name, ext) {
        return new Proxy(ext, {
            get: function (target, key) {
                var value = target[key];
                if (typeof value !== 'function') return value;
                return function () {
                    var result = value.apply(target, arguments);
                    record(name + '.' + String(key), arguments, result);
                    return result;
                };
            }
        });
    }

    var realGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attributes) {
        var real = realGetContext.apply(this, arguments);
        if (type !== 'webgl2' || !real) return real;
        record('getContext', [type, attributes || null, this.width, this.height], real.getContextAttributes());
        context = real;
        var extensions = {};
        var methods = {};
        return new Proxy(real, {
            get: function (target, key) {
                var value = target[key];
                if (typeof value !== 'function') return value;
                return methods[key] || (methods[key] = function () {
                    var result = value.apply(target, arguments);
                    if (key === 'getExtension' && result) {
                        record(key, arguments, true);
                        return extensions[arguments[0]] || (extensions[arguments[0]] = wrapExtension(arguments[0], result));
                    }
                    record(key, arguments, result);
                    return result;
                });
            },
            set: function (target, key, value) {
                target[key] = value;
                return true;
            }
        });
    };

    var realRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = function (callback) {
        return realRaf.call(window, function (time) {
            // The drawing buffer follows canvas.width/height, which are not WebGL calls.
            record('@frame', context ? [context.drawingBufferWidth, context.drawingBufferHeight] : [], null);
            callback(time);
        });
    };

    window.__gl = {
        mark: function (name, detail) { record('@' + name, [detail === undefined ? null : detail], null); },
        stop: function () { recording = false; flush(); return chain.then(function () { return stats; }); }
    };
})();
