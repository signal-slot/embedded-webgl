// Measurement prelude for load.mjs. It defines the few globals whose behaviour
// matters for getting the worker source out of the bundle (self, Blob,
// URL.createObjectURL) and turns every name in __stubNames into a recording
// stub. It implements nothing else.
var self = globalThis;
var window = globalThis;
var __blobs = {};
var __stubLog = {};
function __makeStub(path) {
    var target = function () {};
    return new Proxy(target, {
        get: function (t, key) {
            if (key === Symbol.toPrimitive) return function () { return '[stub ' + path + ']'; };
            if (typeof key === 'symbol') return undefined;
            if (key === 'prototype') return t.prototype;
            if (key === 'then') return undefined; // never look like a thenable
            var p = path + '.' + key;
            __stubLog[p] = (__stubLog[p] || 0) + 1;
            return __makeStub(p);
        },
        set: function () { return true; },
        has: function () { return true; },
        apply: function () {
            var p = path + '()';
            __stubLog[p] = (__stubLog[p] || 0) + 1;
            return __makeStub(p);
        },
        construct: function () {
            var p = 'new ' + path;
            __stubLog[p] = (__stubLog[p] || 0) + 1;
            return __makeStub(p);
        }
    });
}
// Reached as self.Worker, so a missing one is a TypeError, not a ReferenceError.
globalThis.Worker = __makeStub('Worker');
for (var __i = 0; __i < __stubNames.length; __i++)
    globalThis[__stubNames[__i]] = __makeStub(__stubNames[__i]);

class Blob {
    constructor(parts, options) {
        this.text = parts.join('');
        this.type = (options && options.type) || '';
    }
}
globalThis.Blob = Blob;
globalThis.URL = {
    createObjectURL: function (blob) {
        var url = 'blob:v8-lab/' + Object.keys(__blobs).length;
        __blobs[url] = blob.text;
        return url;
    },
    revokeObjectURL: function () {}
};
