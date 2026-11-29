// The unmodified bundle draws labels and icons: glyphs made on a 2D canvas in
// a worker, and images that reach a texture through Canvas 2D.
//
// No network is used.  Mapbox GL JS draws ideographs from a local font
// (localIdeographFontFamily), so a label in kanji needs no glyph request, and
// the icons are added with map.addImage().
//
// As in shapes.js there is no access token, so the frame is read after every
// `render` until the error that follows the token check.
'use strict';

const size = 256;
const container = document.createElement('div');
container.style.width = `${size}px`;
container.style.height = `${size}px`;
document.body.appendChild(container);

const point = (kind, coordinates) => ({type: 'Feature', properties: {kind}, geometry: {type: 'Point', coordinates}});
const style = {
    version: 8,
    glyphs: 'http://localhost/fonts/{fontstack}/{range}.pbf', // never requested: the label has ideographs only
    sources: {points: {type: 'geojson', data: {type: 'FeatureCollection', features: [point('label', [0, 0]), point('data', [-40, 40]), point('bitmap', [40, 40])]}}},
    layers: [
        {id: 'background', type: 'background', paint: {'background-color': '#ffffff'}},
        {id: 'label', type: 'symbol', source: 'points', filter: ['==', ['get', 'kind'], 'label'],
            layout: {'text-field': '東京', 'text-size': 48, 'text-font': ['Open Sans Regular'], 'text-allow-overlap': true},
            paint: {'text-color': '#000000'}},
        {id: 'icons', type: 'symbol', source: 'points', filter: ['!=', ['get', 'kind'], 'label'],
            layout: {'icon-image': ['get', 'kind'], 'icon-allow-overlap': true}}
    ]
};

const solid = (r, g, b) => {
    const data = new Uint8ClampedArray(24 * 24 * 4);
    for (let i = 0; i < data.length; i += 4) data.set([r, g, b, 255], i);
    return new ImageData(data, 24, 24);
};

// The last frame drawn before the library checks the token, as RGBA rows from the top.
const drawn = async () => {
    const bitmap = await createImageBitmap(solid(0, 160, 0));
    return new Promise((resolve) => {
        const map = new mapboxgl.Map({container, style, center: [0, 0], zoom: 1, fadeDuration: 0, attributionControl: false});
        const errors = [], requests = [];
        let frame = null, done = false;
        map.on('style.load', () => {
            map.addImage('data', solid(220, 0, 0));
            map.addImage('bitmap', bitmap);
        });
        map.on('error', (event) => {
            const message = String(event.error && event.error.message || event.error);
            if (!message.includes('access token')) { errors.push(message); return; }
            done = true;
            resolve({map, frame, errors});
        });
        map.on('render', () => {
            if (done || !map.loaded()) return;
            const gl = map.painter.context.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
            const bottomUp = new Uint8Array(w * h * 4);
            gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bottomUp);
            const at = (x, y) => Array.from(bottomUp.subarray(((h - 1 - y) * w + x) * 4, ((h - 1 - y) * w + x) * 4 + 4));
            frame = {w, h, at, project: (lngLat) => { const p = map.project(lngLat); return [Math.round(p.x * w / size), Math.round(p.y * h / size)]; }};
        });
    });
};

let result;

test('a label in kanji is drawn from glyphs made on a canvas', async () => {
    result = await drawn();
    const {frame, errors} = result;
    assertEqual(errors, [], 'no errors but the missing token');
    assert(frame, 'a frame was drawn');
    // Two 48-pixel characters around the centre: count dark pixels in the box and around it.
    const [cx, cy] = frame.project([0, 0]);
    let ink = 0, light = 0, stray = 0;
    for (let y = cy - 60; y < cy + 60; y++) {
        for (let x = cx - 100; x < cx + 100; x++) {
            const [r, g, b] = frame.at(x, y);
            const dark = r < 80 && g < 80 && b < 80;
            const inBox = Math.abs(x - cx) <= 56 && Math.abs(y - cy) <= 34;
            if (dark && inBox) ink++;
            else if (dark) stray++;
            else if (inBox && r > 200) light++;
        }
    }
    assert(ink > 600 && ink < 5000, `ink in the label: ${ink}`);
    assert(light > 2000, `paper in the label: ${light}`);
    assertEqual(stray, 0, 'ink outside the label');
    // The left character and the right one both have ink.
    let left = 0, right = 0;
    for (let y = cy - 34; y < cy + 34; y++) {
        for (let x = cx - 56; x < cx + 56; x++) { if (frame.at(x, y)[0] < 80) { if (x < cx) left++; else right++; } }
    }
    assert(left > 200 && right > 200, `both characters: ${left}, ${right}`);
});

test('icons from an ImageData and from an ImageBitmap are drawn in their colours', () => {
    const {frame} = result;
    const [dx, dy] = frame.project([-40, 40]), [bx, by] = frame.project([40, 40]);
    assertEqual([frame.at(dx, dy), frame.at(dx - 8, dy + 8), frame.at(bx, by), frame.at(bx - 8, by + 8)],
        [[220, 0, 0, 255], [220, 0, 0, 255], [0, 160, 0, 255], [0, 160, 0, 255]]);
    assertEqual([frame.at(dx + 20, dy), frame.at(bx - 20, by)], [[255, 255, 255, 255], [255, 255, 255, 255]], 'beside the icons');
});

test('the map can be saved for a look', () => {
    const path = __runner.args.split('\n')[0];
    if (path) assert(__runner.screenshot(path), 'screenshot');
    result.map.remove();
});
