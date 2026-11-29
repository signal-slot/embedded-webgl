// Runs the unmodified Mapbox GL JS worker bundle in a Node worker thread.
// The bundle text is the string the main bundle put into a Blob.
'use strict';

const {parentPort, workerData} = require('node:worker_threads');
const vm = require('node:vm');
const {record, traced, countGlobal, dump, fetches, logFetch} = require('./record.cjs');
const canvas = require('./canvas.cjs');
const {constants} = require('./gl.cjs');

const listeners = new Map();
const messageTypes = new Map();
const tally = (prefix) => (name, bytes = 0) => {
    const e = messageTypes.get(`${prefix}\t${name}`) ?? [0, 0];
    e[0]++;
    e[1] += bytes;
    messageTypes.set(`${prefix}\t${name}`, e);
};

class WorkerGlobalScope {
    static [Symbol.hasInstance](v) { return v === globalThis; }
}

const define = (values) => { for (const key of Object.keys(values)) Object.defineProperty(globalThis, key, {value: values[key], writable: true, configurable: true, enumerable: true}); };
define({
    self: globalThis,
    WorkerGlobalScope,
    // No context is created here, but shared code reads constants from the interface object.
    WebGL2RenderingContext: traced(constants('/usr/include/GLES3/gl3.h'), 'WebGL2RenderingContext(static)'),
    name: workerData.name,
    location: {href: workerData.url, protocol: 'blob:', origin: workerData.origin},
    ImageData: canvas.ImageData,
    ImageBitmap: canvas.ImageBitmap,
    OffscreenCanvas: canvas.OffscreenCanvas,
    Path2D: canvas.Path2D, DOMMatrix: canvas.DOMMatrix,
    createImageBitmap: canvas.createImageBitmap,
    onerror: null,
    addEventListener(type, fn) {
        record('WorkerGlobalScope', `addEventListener(${type})`, 'call');
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
        record('WorkerGlobalScope', `removeEventListener(${type})`, 'call');
        listeners.get(type)?.delete(fn);
    },
    postMessage(data, transfer) {
        record('WorkerGlobalScope', 'postMessage', 'call');
        parentPort.postMessage({data: canvas.pack(data, tally('clone'))}, canvas.transferList(transfer, tally('transfer')));
    }
});

logFetch(globalThis);
for (const name of workerData.globals) countGlobal(globalThis, name);

parentPort.on('message', (m) => {
    if (m.$dump) {
        parentPort.postMessage({$dump: dump(), messageTypes: [...messageTypes], fetches});
        return;
    }
    const event = {data: canvas.unpack(m.data), type: 'message', target: globalThis};
    for (const fn of listeners.get('message') ?? []) fn(event);
});

process.on('uncaughtException', (e) => parentPort.postMessage({$error: String(e?.stack ?? e)}));
process.on('unhandledRejection', (e) => parentPort.postMessage({$error: `unhandled rejection: ${e?.stack ?? e}`}));

vm.runInThisContext(workerData.source, {
    filename: 'mapbox-gl-worker.js',
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
});
