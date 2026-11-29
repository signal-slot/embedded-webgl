// new mapboxgl.Map() on the runtime's DOM, with the unmodified bundle and its
// own workers.  Only the drawing is a no-op (lib/null-gl.js).
'use strict';

// Observe the workers Mapbox GL JS creates, without changing them.
const workers = [];
const RealWorker = Worker;
globalThis.Worker = class extends RealWorker {
    constructor(url, options) { super(url, options); this.record = {url: String(url), options, posted: 0, received: 0, terminated: false}; workers.push(this.record);
        this.addEventListener('message', () => this.record.received++); }
    postMessage(...args) { this.record.posted++; return super.postMessage(...args); }
    terminate() { this.record.terminated = true; return super.terminate(); }
};

const style = {version: 8, sources: {}, layers: [{id: 'background', type: 'background', paint: {'background-color': '#e8e8e8'}}]};
const errors = [];
let map;

test('the bundle set up its worker source as an object URL', () => {
    assertEqual(mapboxgl.version, '3.35.0');
    assert(/^blob:http:\/\/localhost\//.test(mapboxgl.workerUrl), String(mapboxgl.workerUrl));
});

test('mapboxgl.supported() is true', () => {
    // The check needs getContext('2d') with getImageData, and a WebGL 2 context (here the stand-in).
    assertEqual(mapboxgl.supported(), true);
});

test('new mapboxgl.Map() completes', () => {
    const container = document.createElement('div');
    container.id = 'map';
    document.body.appendChild(container);
    const before = nullGL.contexts;
    map = new mapboxgl.Map({container: 'map', style, center: [139.767, 35.681], zoom: 14, testMode: true});
    map.on('error', (e) => errors.push(String(e.error && e.error.message)));
    assertEqual([map.getZoom(), map.getCenter().lng, map.getCenter().lat], [14, 139.767, 35.681]);
    assertEqual(nullGL.contexts - before, 1);
});

test('Mapbox GL JS built its DOM under the container', () => {
    const container = document.getElementById('map');
    assertEqual(container.className, 'mapboxgl-map');
    assertEqual(container.children.map((e) => e.className.split(' ')[0]), ['mapboxgl-canary', 'mapboxgl-canvas-container', 'mapboxgl-control-container']);
    assert(map.getCanvasContainer().classList.contains('mapboxgl-interactive'), 'interactive');
    const canvas = map.getCanvas();
    assert(canvas instanceof HTMLCanvasElement && canvas.parentNode === map.getCanvasContainer(), 'canvas');
    assertEqual([canvas.className, canvas.width, canvas.height, canvas.style.width, canvas.style.height, canvas.getAttribute('tabindex'), canvas.getAttribute('role')],
        ['mapboxgl-canvas', 800, 600, '800px', '600px', '0', 'region']);
    const positions = container.querySelector('.mapboxgl-control-container').children.map((e) => e.className);
    assertEqual(positions, ['mapboxgl-ctrl-top-left', 'mapboxgl-ctrl-top', 'mapboxgl-ctrl-top-right', 'mapboxgl-ctrl-right',
        'mapboxgl-ctrl-bottom-right', 'mapboxgl-ctrl-bottom', 'mapboxgl-ctrl-bottom-left', 'mapboxgl-ctrl-left']);
    const logo = container.querySelector('.mapboxgl-ctrl-logo');
    assertEqual([logo.tagName, logo.href, logo.getAttribute('aria-label'), logo.parentNode.parentNode.className], ['A', 'https://www.mapbox.com/', 'Mapbox homepage', 'mapboxgl-ctrl-bottom-left']);
    assert(container.querySelector('.mapboxgl-ctrl-attrib') !== null, 'attribution control');
});

test('two module workers were requested from the object URL', () => {
    assertEqual(workers.length, 2);
    assertEqual(workers.map((w) => [w.url === mapboxgl.workerUrl, w.options.type]), [[true, 'module'], [true, 'module']]);
    assert(workers.every((w) => w.posted > 0), 'messages were posted');
});

test('the map reaches load and idle, and the workers answered', async () => {
    await new Promise((resolve, reject) => { map.once('idle', resolve); setTimeout(() => reject(new Error(`no idle; errors: ${errors}`)), 10000); });
    assertEqual([map.loaded(), map.isStyleLoaded()], [true, true]);
    // A style without sources is idle before the workers have started; their first replies follow.
    for (let i = 0; i < 100 && !workers.every((w) => w.received > 0); i++) await sleep(50);
    assert(workers.every((w) => w.received > 0), `worker replies: ${workers.map((w) => w.received)}`);
    assert(nullGL.calls > 100, `GL calls: ${nullGL.calls}`);
    assertEqual(errors, []);
});

test('project and unproject work on the 800x600 box', () => {
    const p = map.project([139.767, 35.681]);
    assertEqual([Math.round(p.x), Math.round(p.y)], [400, 300]);
    const ll = map.unproject([400, 300]);
    assert(Math.abs(ll.lng - 139.767) < 1e-9 && Math.abs(ll.lat - 35.681) < 1e-9, JSON.stringify(ll));
});

test('a mouse drag pans the map', async () => {
    const canvas = map.getCanvas();
    const mouse = (type, x, y, extra = {}) => canvas.dispatchEvent(new MouseEvent(type, {bubbles: true, cancelable: true, clientX: x, clientY: y, ...extra}));
    mouse('mousedown', 400, 300, {button: 0, buttons: 1});
    for (let i = 1; i <= 10; i++) { mouse('mousemove', 400 + i * 10, 300 + i * 5, {buttons: 1}); await sleep(20); }
    mouse('mouseup', 500, 350, {button: 0});
    await sleep(300);
    const center = map.getCenter();
    assert(center.lng < 139.767 - 0.001 && center.lat > 35.681 + 0.001, `center after drag: ${center.lng}, ${center.lat}`);
});

test('a wheel event zooms and a key press pans', async () => {
    const canvas = map.getCanvas();
    canvas.dispatchEvent(new WheelEvent('wheel', {bubbles: true, cancelable: true, clientX: 400, clientY: 300, deltaY: -240}));
    await sleep(600);
    assert(map.getZoom() > 14.1, `zoom after wheel: ${map.getZoom()}`);
    const before = map.getCenter().lng;
    canvas.dispatchEvent(new KeyboardEvent('keydown', {bubbles: true, cancelable: true, key: 'ArrowRight', keyCode: 39}));
    canvas.dispatchEvent(new KeyboardEvent('keyup', {bubbles: true, cancelable: true, key: 'ArrowRight', keyCode: 39}));
    await sleep(600);
    assert(map.getCenter().lng > before + 0.0005, `center after key: ${map.getCenter().lng} (was ${before})`);
});

test('map.remove() takes the DOM down and ends the workers', () => {
    map.remove();
    const container = document.getElementById('map');
    assertEqual([container.childNodes.length, container.className], [0, '']);
    assertEqual([workers.map((w) => w.terminated), nullGL.lost], [[true, true], 1]);
    assertEqual(errors, []);
});
