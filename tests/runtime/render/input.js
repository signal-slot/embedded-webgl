// Input, resizing and the overlay, end to end: Qt events posted to the
// surface (__runner.input) move the map that the unmodified bundle draws,
// and the logo and the attribution it builds as DOM reach the embedder.
//
// The map has no access token: Mapbox GL JS stops drawing it once loaded, but
// its camera still follows the input, which is what is checked here.
'use strict';

const container = document.createElement('div');
document.body.appendChild(container); // no size of its own: it is as large as the surface

const style = {
    version: 8,
    sources: {shapes: {type: 'geojson', attribution: '<a href="https://example.com/data" target="_blank">© Example</a> and friends',
        data: {type: 'Feature', properties: {}, geometry: {type: 'Polygon', coordinates: [[[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]]}}}},
    layers: [{id: 'background', type: 'background', paint: {'background-color': '#204060'}}, {id: 'square', type: 'fill', source: 'shapes', paint: {'fill-color': '#ff0000'}}]
};
let map;
const seen = [];
const settle = async () => { await sleep(60); for (let i = 0; i < 100 && map.isMoving(); i++) await sleep(20); };
const KEY = {right: 0x01000014, equal: 0x3d, minus: 0x2d};

test('the map fills the surface and loads', async () => {
    map = new mapboxgl.Map({container, style, center: [0, 0], zoom: 2, fadeDuration: 0, testMode: true});
    await new Promise((resolve) => map.once('load', resolve));
    const canvas = map.getCanvas();
    assertEqual([container.clientWidth, container.clientHeight, canvas.width, canvas.height], [256, 256, 256, 256]);
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel', 'keydown', 'keyup', 'touchstart', 'touchmove', 'touchend', 'mouseover', 'mouseout']) {
        map.getCanvasContainer().addEventListener(type, (event) => seen.push(event));
    }
    await settle();
});

test('a mouse drag pans the map', async () => {
    const before = map.getCenter();
    __runner.input('mouse', 'move', 100, 100, 0, 0);
    __runner.input('mouse', 'press', 100, 100, 0, 1);
    for (let i = 1; i <= 8; i++) { __runner.input('mouse', 'move', 100 + i * 5, 100 + i * 3, 0, 1); await sleep(16); }
    __runner.input('mouse', 'release', 140, 124, 0, 0);
    await settle();
    const after = map.getCenter();
    assert(after.lng < before.lng - 5 && after.lat > before.lat + 3, `the centre moved against the drag: ${after.lng}, ${after.lat}`);
    const types = seen.map((event) => event.type);
    // No click after a drag: Mapbox GL JS stops it on its way down from the window.
    assertEqual([types[0], types.includes('mousedown'), types.at(-1), types.includes('click')], ['mouseover', true, 'mouseup', false]);
    const down = seen.find((event) => event.type === 'mousedown');
    assert(down instanceof MouseEvent && down.isTrusted && down.target === map.getCanvas(), 'a trusted MouseEvent on the canvas');
    assertEqual([down.clientX, down.clientY, down.button, down.buttons, down.shiftKey], [100, 100, 0, 1, false]);
    assert(document.activeElement === map.getCanvas(), 'the press gave the canvas the focus');
});

test('a double click zooms in; shift and a double click zooms out', async () => {
    const before = map.getZoom();
    seen.length = 0;
    __runner.input('mouse', 'press', 128, 128, 0, 1);
    __runner.input('mouse', 'release', 128, 128, 0, 0);
    __runner.input('mouse', 'dblclick', 128, 128, 0, 1);
    __runner.input('mouse', 'release', 128, 128, 0, 0);
    await settle();
    assert(Math.abs(map.getZoom() - (before + 1)) < 0.01, `zoom ${before} -> ${map.getZoom()}`);
    assertEqual(seen.filter((event) => event.type === 'dblclick' || event.type === 'click').map((event) => [event.type, event.detail]), [['click', 1], ['click', 2], ['dblclick', 2]]);
    __runner.input('mouse', 'press', 128, 128, 0, 1, 1);
    __runner.input('mouse', 'release', 128, 128, 0, 0, 1);
    __runner.input('mouse', 'dblclick', 128, 128, 0, 1, 1);
    __runner.input('mouse', 'release', 128, 128, 0, 0, 1);
    await settle();
    assert(Math.abs(map.getZoom() - before) < 0.01, `back to ${before}: ${map.getZoom()}`);
});

test('the wheel zooms about the pointer', async () => {
    const before = map.getZoom(), under = map.unproject([200, 60]);
    seen.length = 0;
    for (let i = 0; i < 3; i++) { __runner.input('wheel', 200, 60, 120); await sleep(30); }
    await settle();
    await sleep(300);
    await settle();
    assert(map.getZoom() > before + 0.3, `zoom ${before} -> ${map.getZoom()}`);
    const now = map.project(under);
    assert(Math.abs(now.x - 200) < 3 && Math.abs(now.y - 60) < 3, `the place under the pointer stayed: ${now.x}, ${now.y}`);
    const wheel = seen.find((event) => event.type === 'wheel');
    assert(wheel instanceof WheelEvent && wheel.deltaY === -100 && wheel.deltaMode === 0, `one notch up is -100 pixels: ${wheel.deltaY}`);
});

test('keys reach the focused canvas: arrows pan, plus and minus zoom', async () => {
    const centre = map.getCenter(), zoom = map.getZoom();
    seen.length = 0;
    __runner.input('key', 'press', KEY.right, '');
    __runner.input('key', 'release', KEY.right, '');
    await settle();
    assert(map.getCenter().lng > centre.lng + 1, `panned east: ${map.getCenter().lng}`);
    // The keyboard zooms to whole levels.
    __runner.input('key', 'press', KEY.equal, '=');
    __runner.input('key', 'release', KEY.equal, '=');
    await settle();
    assertEqual(map.getZoom(), Math.round(zoom) + 1, 'zoomed in');
    // With Control held the key belongs to the application, and Mapbox GL JS leaves it alone.
    __runner.input('key', 'press', KEY.minus, '-', 2);
    __runner.input('key', 'release', KEY.minus, '-', 2);
    await settle();
    assertEqual(map.getZoom(), Math.round(zoom) + 1, 'not zoomed with Control');
    __runner.input('key', 'press', KEY.minus, '-');
    __runner.input('key', 'release', KEY.minus, '-');
    await settle();
    assertEqual(map.getZoom(), Math.round(zoom), 'zoomed out');
    const keys = seen.filter((event) => event.type === 'keydown').map((event) => [event.key, event.code, event.keyCode, event.ctrlKey]);
    assertEqual(keys, [['ArrowRight', 'ArrowRight', 39, false], ['=', 'Equal', 187, false], ['-', 'Minus', 189, true], ['-', 'Minus', 189, false]]);
});

test('touch: one finger pans, two fingers pinch', async () => {
    const before = map.getCenter();
    seen.length = 0;
    __runner.input('touch', 'begin', '1:p:120:120');
    for (let i = 1; i <= 8; i++) { __runner.input('touch', 'update', `1:u:${120 - i * 5}:120`); await sleep(16); }
    __runner.input('touch', 'end', '1:r:80:120');
    await settle();
    assert(map.getCenter().lng > before.lng + 1, `panned east by a drag to the west: ${before.lng} -> ${map.getCenter().lng}`);
    const start = seen.find((event) => event.type === 'touchstart'), end = seen.find((event) => event.type === 'touchend');
    assert(start instanceof TouchEvent && start.touches.length === 1 && start.changedTouches[0].identifier === 1 && start.changedTouches[0].clientX === 120, 'touchstart');
    assertEqual([end.touches.length, end.changedTouches.length, end.changedTouches[0].clientX], [0, 1, 80]);

    const zoom = map.getZoom();
    __runner.input('touch', 'begin', '1:p:108:128');
    __runner.input('touch', 'update', '1:s:108:128,2:p:148:128');
    for (let i = 1; i <= 10; i++) { __runner.input('touch', 'update', `1:u:${108 - i * 4}:128,2:u:${148 + i * 4}:128`); await sleep(16); }
    __runner.input('touch', 'update', '1:r:68:128,2:s:188:128');
    __runner.input('touch', 'end', '2:r:188:128');
    await settle();
    assert(map.getZoom() > zoom + 0.8, `pinched out: ${zoom} -> ${map.getZoom()}`);
    const two = seen.filter((event) => event.type === 'touchstart').at(-1);
    assertEqual([two.touches.length, two.changedTouches.length, two.changedTouches[0].identifier], [2, 1, 2]);
});

test('the logo and the attribution reach the embedder; a narrow map gets the compact attribution', async () => {
    const overlay = JSON.parse(__runner.overlay());
    assertEqual(overlay.logo, {visible: true, corner: 'bottom-left', compact: false, href: 'https://www.mapbox.com/'}); // the logo loses its name below 250 pixels
    assertEqual([overlay.attribution.visible, overlay.attribution.corner, overlay.attribution.compact, overlay.attribution.open], [true, 'bottom-right', true, false]);
    assertEqual(overlay.attribution.items, [{text: '© Example', href: 'https://example.com/data', strong: false}, {text: ' and friends', href: '', strong: false}]);
    // Compact and closed: only the button, in the corner.  A press on it opens the text.
    assertEqual([__runner.overlayHit(234, 234), __runner.overlayHit(128, 128), __runner.overlayHit(20, 240)], ['toggle', '', 'link https://www.mapbox.com/']);
    const centre = map.getCenter();
    __runner.input('mouse', 'press', 234, 234, 0, 1);
    __runner.input('mouse', 'release', 234, 234, 0, 0);
    await sleep(50);
    assertEqual(JSON.parse(__runner.overlay()).attribution.open, true);
    assertEqual(map.getCenter().lng, centre.lng, 'the press did not reach the map');
    // Open: the link is to the left of the button.
    let link = null;
    for (let x = 30; x < 220 && !link; x += 4) if (__runner.overlayHit(x, 234).startsWith('link https://example.com')) link = x;
    assert(link, 'the link of the attribution can be hit');
    __runner.input('mouse', 'press', link, 234, 0, 1);
    __runner.input('mouse', 'release', link, 234, 0, 0);
    await sleep(50);
    assertEqual(__runner.opened(), 'https://example.com/data');
});

test('resizing the surface resizes the map, and a wide map shows the attribution in full', async () => {
    let resizes = 0;
    addEventListener('resize', () => resizes++);
    map.on('resize', () => resizes += 10);
    __runner.input('resize', 800, 600);
    await sleep(100);
    await settle();
    const canvas = map.getCanvas(), gl = map.painter.context.gl;
    assertEqual([resizes, innerWidth, innerHeight, container.clientWidth, canvas.width, canvas.height, gl.drawingBufferWidth, gl.drawingBufferHeight],
        [11, 800, 600, 800, 800, 600, 800, 600]);
    const overlay = JSON.parse(__runner.overlay());
    assertEqual([overlay.logo.compact, overlay.attribution.compact, overlay.attribution.open], [false, false, false]);
    assertEqual([__runner.overlayHit(790, 590) === '', __runner.overlayHit(50, 585)], [true, 'link https://www.mapbox.com/']);
    __runner.input('mouse', 'move', 700, 500, 0, 0);
    await sleep(30);
    assertEqual(map.unproject([400, 300]).lng.toFixed(3), map.getCenter().lng.toFixed(3));
});

test('the map goes away cleanly', async () => {
    const path = __runner.args.split('\n')[0];
    if (path) assert(__runner.screenshot(path), 'screenshot');
    map.remove();
    await sleep(20);
    assertEqual(JSON.parse(__runner.overlay()).logo.visible, false);
    __runner.input('mouse', 'move', 10, 10, 0, 0); // no canvas any more: the body gets it
    await sleep(20);
});
