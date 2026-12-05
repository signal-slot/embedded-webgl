// The unmodified bundle draws a map on a real OpenGL ES context, and the
// pixels are the ones the style asks for.
//
// The tests run without a Mapbox access token.  Mapbox GL JS then clears the
// map as soon as it has loaded (Map#_revokeAuth), and the runtime must not
// stand in its way (SoW 3.1).  So the pixels are read inside the first `idle`
// event, which the library fires just before it checks the token, and
// whatever a test changes, it changes while the map is still loading.
// tests/runtime/render/manual/ has the same scene for a run with a token.
'use strict';

const size = 256;
const container = document.createElement('div');
container.style.width = `${size}px`;
container.style.height = `${size}px`;
document.body.appendChild(container);

// A square around the centre, a line across it, and a circle in a corner.
const style = {
    version: 8,
    sources: {
        shapes: {
            type: 'geojson',
            data: {type: 'FeatureCollection', features: [
                {type: 'Feature', properties: {kind: 'square'}, geometry: {type: 'Polygon', coordinates: [[[-10, -10], [10, -10], [10, 10], [-10, 10], [-10, -10]]]}},
                {type: 'Feature', properties: {kind: 'line'}, geometry: {type: 'LineString', coordinates: [[-40, 0], [40, 0]]}},
                {type: 'Feature', properties: {kind: 'dot'}, geometry: {type: 'Point', coordinates: [-30, 30]}}
            ]}
        }
    },
    layers: [
        {id: 'background', type: 'background', paint: {'background-color': '#204060'}},
        {id: 'square', type: 'fill', source: 'shapes', filter: ['==', ['get', 'kind'], 'square'], paint: {'fill-color': '#ff0000', 'fill-antialias': false}},
        {id: 'line', type: 'line', source: 'shapes', filter: ['==', ['get', 'kind'], 'line'], paint: {'line-color': '#00ff00', 'line-width': 6}},
        {id: 'dot', type: 'circle', source: 'shapes', filter: ['==', ['get', 'kind'], 'dot'], paint: {'circle-color': '#ffff00', 'circle-radius': 10}}
    ]
};

// Creates a map, lets `whileLoading` change it at `load`, and reads the pixel
// under each of `places` from the last frame drawn before the library checks
// the token: after every frame, until the error that follows the check.
const drawn = (places, whileLoading, mapStyle = style) => new Promise((resolve) => {
    const map = new mapboxgl.Map({container, style: mapStyle, center: [0, 0], zoom: 1, fadeDuration: 0, attributionControl: false});
    const errors = [];
    let result = null, checked = false;
    const read = (x, y) => { const gl = map.painter.context.gl, p = new Uint8Array(4); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return Array.from(p); };
    map.on('error', (event) => {
        const message = String(event.error && event.error.message || event.error);
        errors.push(message);
        if (!message.includes('access token')) return;
        checked = true;
        resolve(result);
    });
    if (whileLoading) map.once('load', () => whileLoading(map));
    map.on('render', () => {
        if (checked || !map.loaded()) return;
        const gl = map.painter.context.gl;
        const ratio = gl.drawingBufferWidth / map.getContainer().clientWidth;
        const pixels = {};
        for (const [name, lngLat] of Object.entries(places)) {
            // CSS pixels from the top left; the drawing buffer has its origin at the bottom left.
            const point = map.project(lngLat);
            pixels[name] = read(Math.round(point.x * ratio), gl.drawingBufferHeight - 1 - Math.round(point.y * ratio));
        }
        pixels.centre = read(gl.drawingBufferWidth >> 1, gl.drawingBufferHeight >> 1);
        result = {map, gl, pixels, errors, read, errorsBefore: errors.slice(), glError: gl.getError(), bufferSize: [gl.drawingBufferWidth, gl.drawingBufferHeight]};
    });
});

let first;

test('background, fill, line and circle are drawn in their colours and places', async () => {
    first = await drawn({background: [35, -30], square: [5, 5], squareToo: [-5, -6], lineOverSquare: [0, 0], line: [30, 0], circle: [-30, 30], outside: [20, 20]});
    const {gl, pixels} = first;
    assert(gl instanceof WebGL2RenderingContext, 'context');
    assertEqual(first.bufferSize, [size * devicePixelRatio, size * devicePixelRatio], 'drawing buffer');
    assertEqual(first.glError, gl.NO_ERROR, 'WebGL errors');
    assertEqual(first.errorsBefore, [], 'map errors before the token is checked');
    assertEqual(pixels.background, [0x20, 0x40, 0x60, 255], 'background');
    assertEqual(pixels.square, [255, 0, 0, 255], 'inside the square');
    assertEqual(pixels.squareToo, [255, 0, 0, 255], 'inside the square, other side');
    assertEqual(pixels.lineOverSquare, [0, 255, 0, 255], 'the line lies over the square');
    assertEqual(pixels.line, [0, 255, 0, 255], 'the line outside the square');
    assertEqual(pixels.circle, [255, 255, 0, 255], 'the circle');
    assertEqual(pixels.outside, [0x20, 0x40, 0x60, 255], 'just outside the square');
});

test('without an access token Mapbox GL JS clears the map, and the runtime lets it', async () => {
    await sleep(100);
    assertEqual(first.read(128, 128), [0, 0, 0, 0], 'cleared by the library');
    assert(first.errors.some((message) => message.includes('access token')), `the library says why: ${first.errors}`);
});

test('remove() loses the context, and the next map gets a new one', async () => {
    const lost = new Promise((resolve) => first.map.getCanvas().addEventListener('webglcontextlost', resolve));
    first.map.remove();
    assertEqual(first.gl.isContextLost(), true);
    await lost;
});

test('camera, paint and size changes made while loading are drawn', async () => {
    const second = await drawn({square: [5, 5], line: [30, 0], background: [40, 15]}, (map) => {
        map.getContainer().style.width = '200px';
        map.resize();
        // The same zoom: no new tiles, so the frame that follows is complete.
        map.jumpTo({center: [30, 0], bearing: 45});
        map.setPaintProperty('square', 'fill-color', '#0000ff');
        map.setPaintProperty('background', 'background-color', '#ffffff');
    });
    const {gl, pixels} = second;
    assert(gl !== first.gl && !gl.isContextLost(), 'a new context');
    assertEqual(second.bufferSize, [200 * devicePixelRatio, size * devicePixelRatio], 'the drawing buffer follows the container');
    assertEqual(second.glError, gl.NO_ERROR, 'WebGL errors');
    assertEqual(pixels.square, [0, 0, 255, 255], 'the square, in its new colour, where the camera puts it');
    assertEqual(pixels.line, [0, 255, 0, 255], 'the line at the new centre');
    assertEqual(pixels.centre, [0, 255, 0, 255], 'the centre of the drawing buffer');
    assertEqual(pixels.background, [255, 255, 255, 255], 'the new background colour');
    second.map.remove();
});

// Pages hand over files the user picked as blob: URLs, and the library reads
// a GeoJSON source given by URL in its worker: the worker must see an address
// the window made.
test('a GeoJSON source given as a blob: URL of the page is drawn', async () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(style.sources.shapes.data)], {type: 'application/json'}));
    const fromBlob = {...style, sources: {shapes: {type: 'geojson', data: url}}};
    container.style.width = `${size}px`; // the test before made it narrower
    const third = await drawn({square: [5, 5], circle: [-30, 30], background: [35, -30]}, null, fromBlob);
    assertEqual(third.errorsBefore, [], 'map errors before the token is checked');
    assertEqual(third.pixels.square, [255, 0, 0, 255], 'inside the square');
    assertEqual(third.pixels.circle, [255, 255, 0, 255], 'the circle');
    assertEqual(third.pixels.background, [0x20, 0x40, 0x60, 255], 'background');
    third.map.remove();
    URL.revokeObjectURL(url);
});
