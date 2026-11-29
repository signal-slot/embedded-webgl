// Runs the unmodified Mapbox GL JS bundle on Node, without a browser, and
// records which members of the host objects it touches.
//
// Usage: node host.mjs [--style <mapbox://... | file.json>] [--name <name>] [--csp]
//                      [--ops <build/gl/<name>/ops.ndjson>] [--out <dir>]
// A mapbox:// style needs MAPBOX_ACCESS_TOKEN in the environment and counts as
// one map load.  The token goes only to Mapbox's servers; it is not written out.
//
// Node supplies fetch, URL, Blob, TextDecoder, AbortController, performance,
// structuredClone, MessageChannel, WebAssembly and the timers.  Everything
// else Mapbox GL JS needs is defined here and in dom.cjs, canvas.cjs and gl.cjs.

import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {Worker as NodeWorker} from 'node:worker_threads';
import {resolveObjectURL} from 'node:buffer';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const {record, setPhase, traced, countGlobal, dump, fetches, logFetch} = require('./record.cjs');
const dom = require('./dom.cjs');
const canvas = require('./canvas.cjs');
const {createGL, constants} = require('./gl.cjs');

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const argv = process.argv.slice(2);
const option = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const styleArg = option('--style', resolve(here, 'style-local.json'));
const name = option('--name', 'local');
const csp = argv.includes('--csp');
const opsFile = resolve(option('--ops', resolve(root, 'build/gl/streets-v12/ops.ndjson')));
const outDir = resolve(option('--out', resolve(root, 'docs/research/data')));
const dist = resolve(root, 'third_party/mapbox-gl-js/npm/dist');
const token = process.env.MAPBOX_ACCESS_TOKEN ?? '';

const log = {name, style: styleArg.startsWith('mapbox://') ? styleArg : 'local', bundle: csp ? 'mapbox-gl-csp.js' : 'mapbox-gl.js',
    node: process.version, phases: {}, events: [], console: [], errors: [], workers: [], absentGlobals: []};

// ------------------------------------------------------------- the window
const location = {href: 'http://localhost/', protocol: 'http:', host: 'localhost', hostname: 'localhost', origin: 'http://localhost', pathname: '/', search: '', hash: ''};
const document = traced(new dom.Document(location), 'Document');
const windowTarget = new dom.EventTarget();
windowTarget._iface = 'Window';

const storage = new Map();
const localStorage = traced({
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); }
}, 'Storage');

const messageTypes = new Map();
const tally = (prefix) => (type, bytes = 0) => {
    const e = messageTypes.get(`${prefix}\t${type}`) ?? [0, 0];
    e[0]++;
    e[1] += bytes;
    messageTypes.set(`${prefix}\t${type}`, e);
};

let hostGlobals = [];
const workerDumps = [];

class Worker {
    constructor(url, options = {}) {
        record('Worker', `constructor(${Object.keys(options).sort().map((k) => (k === 'name' ? k : `${k}=${options[k]}`)).join(', ')})`, 'call');
        this._listeners = new Set();
        this._queue = [];
        this._worker = null;
        this.onmessage = this.onerror = null;
        url = String(url);
        log.workers.push({scheme: url.split(':')[0], type: options.type ?? 'classic'});
        const source = url.startsWith('blob:') ? resolveObjectURL(url).text() :
            url.startsWith('file:') ? Promise.resolve(readFileSync(fileURLToPath(url), 'utf8')) : fetch(url).then((r) => r.text());
        source.then((text) => {
            this._worker = new NodeWorker(resolve(here, 'worker-boot.cjs'), {workerData: {source: text, name: options.name ?? '', url, origin: location.origin, globals: hostGlobals}});
            this._worker.on('message', (m) => {
                if (m.$error) { log.errors.push(`worker: ${m.$error}`); return; }
                if (m.$dump) { this._dumped(m); return; }
                const event = {data: canvas.unpack(m.data), type: 'message', target: this};
                for (const fn of [...this._listeners]) fn(event);
                if (this.onmessage) this.onmessage(event);
            });
            this._worker.on('error', (e) => log.errors.push(`worker: ${e.stack ?? e}`));
            for (const [data, transfer] of this._queue) this._worker.postMessage(data, transfer);
            this._queue = null;
        });
    }
    postMessage(data, transfer) {
        const message = [{data: canvas.pack(data, tally('clone'))}, canvas.transferList(transfer, tally('transfer'))];
        if (this._worker) this._worker.postMessage(...message); else this._queue.push(message);
    }
    addEventListener(type, fn) { if (type === 'message') this._listeners.add(fn); }
    removeEventListener(type, fn) { this._listeners.delete(fn); }
    terminate() {
        record('Worker', 'terminate', 'call');
        workerDumps.push(new Promise((done) => {
            this._dumped = (m) => { done(m); this._worker.terminate(); };
            this._worker.postMessage({$dump: true});
        }));
    }
}

let frame = 0;
const frames = new Map();
const define = (values) => { for (const key of Object.keys(values)) Object.defineProperty(globalThis, key, {value: values[key], writable: true, configurable: true, enumerable: true}); };
define({
    document,
    location,
    localStorage,
    navigator: traced({userAgent: 'web-host (Node.js)', language: 'ja-JP', languages: ['ja-JP', 'ja'], onLine: true}, 'Navigator'),
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    screen: traced({width: 1920, height: 1080}, 'Screen'),
    Worker,
    DOMParser: dom.DOMParser,
    // Mapbox reads constants from the interface object as well as from the context (src/render/texture.ts).
    WebGL2RenderingContext: traced(constants('/usr/include/GLES3/gl3.h'), 'WebGL2RenderingContext(static)'),
    Event: dom.Event, MouseEvent: dom.MouseEvent, WheelEvent: dom.WheelEvent, KeyboardEvent: dom.KeyboardEvent, TouchEvent: dom.TouchEvent,
    HTMLElement: dom.HTMLElement, HTMLCanvasElement: dom.HTMLCanvasElement, HTMLImageElement: dom.HTMLImageElement, HTMLVideoElement: dom.HTMLVideoElement,
    ImageData: canvas.ImageData, ImageBitmap: canvas.ImageBitmap, OffscreenCanvas: canvas.OffscreenCanvas, Path2D: canvas.Path2D, DOMMatrix: canvas.DOMMatrix,
    createImageBitmap: canvas.createImageBitmap,
    addEventListener: (...a) => windowTarget.addEventListener(...a),
    removeEventListener: (...a) => windowTarget.removeEventListener(...a),
    getComputedStyle(element) {
        record('Window', 'getComputedStyle', 'call');
        return traced({
            transform: 'none',
            // The colour mapbox-gl.css gives to .mapboxgl-canary; Map#_detectMissingCSS() looks for it.
            getPropertyValue: (property) => (property === 'background-color' && element.className === 'mapboxgl-canary' ? 'rgb(250, 128, 114)' : '')
        }, 'CSSStyleDeclaration(computed)');
    },
    matchMedia: (query) => { record('Window', `matchMedia(${query})`, 'call'); return traced({matches: false, media: query}, 'MediaQueryList'); },
    requestAnimationFrame(callback) {
        const id = ++frame;
        frames.set(id, setTimeout(() => { frames.delete(id); callback(performance.now()); }, 16));
        return id;
    },
    cancelAnimationFrame(id) { clearTimeout(frames.get(id)); frames.delete(id); }
});
globalThis.self = globalThis.window = traced(globalThis, 'Window', {plain: true});
document._createGL = (element, type, attributes) => {
    if (type !== 'webgl2') return null;
    log.contextAttributes = attributes;
    return createGL(element, attributes, {header: '/usr/include/GLES3/gl3.h', opsFile});
};
for (const type of ['log', 'warn', 'error']) {
    const original = console[type].bind(console);
    console[type] = (...args) => { log.console.push(`${type}: ${args.map(String).join(' ').replace(/access_token=[^&\s]+/g, 'access_token=…')}`); if (argv.includes('--verbose')) original(...args); };
}
logFetch(globalThis);

// Count reads of every non-ECMAScript global the distributed bundles refer to.
const builtins = new Set(vm.runInNewContext('Object.getOwnPropertyNames(globalThis)'));
const bundleGlobals = readFileSync(resolve(root, 'docs/research/data/bundle-globals.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(',')[0]);
for (const g of bundleGlobals) {
    if (builtins.has(g) || ['define', 'exports', 'module', 'this', 'globalThis'].includes(g)) continue;
    if (g in globalThis) hostGlobals.push(g); else log.absentGlobals.push(g);
}
hostGlobals = hostGlobals.filter((g) => !['self', 'window'].includes(g));
for (const g of hostGlobals) countGlobal(globalThis, g);
hostGlobals = hostGlobals.filter((g) => !['document', 'location', 'localStorage', 'navigator', 'Worker', 'HTMLElement', 'HTMLCanvasElement', 'HTMLImageElement',
    'HTMLVideoElement', 'MouseEvent', 'WheelEvent', 'KeyboardEvent', 'TouchEvent', 'Event', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'matchMedia',
    'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'addEventListener', 'removeEventListener', 'ImageData', 'ImageBitmap',
    'OffscreenCanvas', 'Path2D', 'createImageBitmap'].includes(g));

// -------------------------------------------------------------- the bundle
const started = performance.now();
const phase = (p) => { setPhase(p); log.phases[p] = Math.round(performance.now() - started); };
const run = (file) => vm.runInThisContext(readFileSync(resolve(dist, file), 'utf8'), {filename: file, importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER});

phase('script');
run(csp ? 'mapbox-gl-csp.js' : argv.includes('--dev') ? 'mapbox-gl-dev.js' : 'mapbox-gl.js');
const mapboxgl = globalThis.mapboxgl;
if (csp) mapboxgl.workerUrl = String(new URL(`file://${resolve(dist, 'mapbox-gl-csp-worker.js')}`));
log.version = mapboxgl.version;
log.supported = mapboxgl.supported();
mapboxgl.accessToken = token;

const container = document.createElement('div');
container._box = {width: 800, height: 600};
container.id = 'map';
document.body.appendChild(container);

const style = styleArg.startsWith('mapbox://') ? styleArg : JSON.parse(readFileSync(styleArg, 'utf8'));
const waitFor = (map, type, ms = 60000) => new Promise((done) => {
    const timer = setTimeout(() => { log.events.push(`${type}: timed out after ${ms} ms`); done(false); }, ms);
    map.once(type, () => { clearTimeout(timer); log.events.push(`${type} at ${Math.round(performance.now() - started)} ms`); done(true); });
});
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

phase('init');
const map = new mapboxgl.Map({container: 'map', style, center: [139.767, 35.681], zoom: 14});
map.on('error', (e) => log.errors.push(`map: ${String(e.error?.message ?? e.error).replace(/access_token=[^&\s]+/g, 'access_token=…')}`));
// Both listeners are registered now: `idle` can fire in the same frame as `load`.
const firstIdle = waitFor(map, 'idle', 300000);
const loaded = await waitFor(map, 'load', 240000);
if (!loaded) {
    log.stalled = {styleLoaded: map.isStyleLoaded(), tilesLoaded: map.areTilesLoaded(), frames: frame,
        pending: map.style?.dispatcher?.actors.map((a) => a.pendingResponses.size)};
}
phase('idle');
const state = () => ({loaded: map.loaded(), styleLoaded: map.isStyleLoaded(), tilesLoaded: map.areTilesLoaded(), moving: map.isMoving(),
    framePending: !!map._frame, frames: frame, styleDirty: map._styleDirty, sourcesDirty: map._sourcesDirty, repaint: map._repaint,
    placementDirty: map._placementDirty, fullyLoaded: map._fullyLoaded,
    pending: map.style?.dispatcher?.actors.map((a) => a.pendingResponses.size),
    sourcesNotLoaded: Object.entries(map.style?._mergedSourceCaches ?? {}).filter(([, c]) => !c.loaded()).map(([id]) => id),
    tilesNotLoaded: Object.entries(map.style?._mergedSourceCaches ?? {}).flatMap(([id, c]) => Object.values(c._tiles ?? {}).filter((t) => t.state !== 'loaded' && t.state !== 'errored').map((t) => `${id} ${t.tileID?.canonical?.z} ${t.state}`)).slice(0, 12)});
if (loaded && !await firstIdle) {
    log.stalled = state();
    await new Promise((done) => setTimeout(done, 5000));
    log.stalledLater = state();
}

const find = (node, className) => {
    if (String(node.className).split(' ').includes(className)) return node;
    for (const child of node.childNodes) { const hit = find(child, className); if (hit) return hit; }
    return null;
};
const target = find(container, 'mapboxgl-canvas');
if (loaded && target) {
    phase('input');
    const before = map.getCenter().toArray().concat(map.getZoom());
    const mouse = (type, x, y, extra = {}) => target.dispatchEvent(new dom.MouseEvent(type, {bubbles: true, cancelable: true, clientX: x, clientY: y, ...extra}));
    mouse('mousedown', 400, 300, {button: 0, buttons: 1});
    for (let i = 1; i <= 10; i++) { mouse('mousemove', 400 + i * 10, 300 + i * 5, {buttons: 1}); await sleep(20); }
    mouse('mouseup', 500, 350, {button: 0});
    mouse('click', 500, 350, {button: 0});
    await waitFor(map, 'idle', 20000);
    log.afterDrag = map.getCenter().toArray().concat(map.getZoom());
    target.dispatchEvent(new dom.WheelEvent('wheel', {bubbles: true, cancelable: true, clientX: 400, clientY: 300, deltaY: -240}));
    await waitFor(map, 'idle', 20000);
    log.afterWheel = map.getCenter().toArray().concat(map.getZoom());
    target.dispatchEvent(new dom.KeyboardEvent('keydown', {bubbles: true, cancelable: true, key: 'ArrowRight', code: 'ArrowRight', keyCode: 39}));
    target.dispatchEvent(new dom.KeyboardEvent('keyup', {bubbles: true, cancelable: true, key: 'ArrowRight', code: 'ArrowRight', keyCode: 39}));
    await waitFor(map, 'idle', 20000);
    log.afterKey = map.getCenter().toArray().concat(map.getZoom());
    log.before = before;

    phase('resize');
    container._box = {width: 640, height: 480};
    windowTarget.dispatchEvent(new dom.Event('resize'));
    await waitFor(map, 'idle', 20000);
    log.canvasAfterResize = [target.width, target.height];
}

phase('remove');
map.remove();
const dumps = await Promise.all(workerDumps);
await sleep(200);

// ------------------------------------------------------------------ output
const rows = [['thread', 'api', 'kind', 'count', 'first_phase']];
const add = (thread, list) => { for (const [api, kind, n, p] of list) rows.push([thread, `"${api.replaceAll('"', '""')}"`, kind, n, p]); };
add('main', dump());
const workerCounts = new Map();
for (const d of dumps) {
    for (const [api, kind, n] of d.$dump) workerCounts.set(`${api}\t${kind}`, (workerCounts.get(`${api}\t${kind}`) ?? 0) + n);
    for (const [key, [n, bytes]] of d.messageTypes) {
        const e = messageTypes.get(`worker ${key}`) ?? [0, 0];
        messageTypes.set(`worker ${key}`, [e[0] + n, e[1] + bytes]);
    }
}
add('worker', [...workerCounts].map(([key, n]) => [...key.split('\t'), n, '']));
mkdirSync(outDir, {recursive: true});
writeFileSync(resolve(outDir, `web-host-${name}.csv`), rows.map((r) => r.join(',')).join('\n') + '\n');

const summarize = (list) => {
    const groups = new Map();
    for (const f of list) {
        // Collapse tile coordinates and hashes so that one line stands for one kind of request.
        const key = `${f.method} ${f.url.replace(/\/\d+\/\d+\/\d+(?=[.@]|$)/, '/{z}/{x}/{y}').replace(/\/[0-9a-f]{20,}/g, '/{id}').replace(/\/\d+-\d+\.pbf/, '/{range}.pbf')} [${f.type ?? f.error ?? ''}] ${f.status ?? ''}`;
        groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    return Object.fromEntries([...groups].sort());
};
const origin = Math.round(performance.timeOrigin + started);
log.fetchTimeline = [...fetches.map((f) => ['main', f]), ...dumps.flatMap((d) => d.fetches.map((f) => ['worker', f]))]
    .map(([thread, f]) => [f.start - origin, f.ms ?? null, f.bodyMs ?? null, thread, f.url.replace(/^https:\/\/[^/]+/, '').slice(0, 60)]).sort((a, b) => a[0] - b[0]);
log.fetchMain = summarize(fetches);
log.fetchWorker = summarize(dumps.flatMap((d) => d.fetches));
log.messages = Object.fromEntries([...messageTypes].sort().map(([key, [n, bytes]]) => [key.replace('\t', ' '), bytes ? `${n} (${bytes} bytes)` : n]));
log.console = [...new Set(log.console)];
log.errors = [...new Set(log.errors)];
writeFileSync(resolve(outDir, `web-host-${name}.json`), JSON.stringify(log, null, 2) + '\n');
process.stdout.write(JSON.stringify({...log, fetchMain: undefined, fetchWorker: undefined, fetchTimeline: undefined}, null, 2) + '\n');
process.exit(0);
