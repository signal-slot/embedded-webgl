// A map whose style and data come from URLs, with the unmodified bundle and
// its own workers: the main thread fetches the style, a worker fetches the
// GeoJSON, cuts it into tiles and lays them out, and the buckets come back as
// transferred ArrayBuffers.  Only the drawing is a no-op (lib/null-gl.js).
'use strict';
const base = __runner.args;

const requests = [];
const realFetch = fetch;
globalThis.fetch = (input, init) => {
    requests.push(input instanceof Request ? {url: input.url, referrer: input.referrer, accept: input.headers.get('accept')} : {url: String(input)});
    return realFetch(input, init);
};

let map;
const errors = [];

test('the style is fetched and parsed', async () => {
    const container = document.createElement('div');
    container.id = 'map';
    document.body.appendChild(container);
    map = new mapboxgl.Map({container, style: `${base}/style.json`, center: [139.767, 35.681], zoom: 14, testMode: true});
    map.on('error', (e) => errors.push(String(e.error && e.error.message)));
    await new Promise((resolve, reject) => { map.once('style.load', resolve); setTimeout(() => reject(new Error(`no style.load; errors: ${errors}`)), 5000); });
    assertEqual(map.getStyle().layers.map((l) => l.id), ['background', 'area', 'route']);
    assertEqual(requests[0], {url: `${base}/style.json`, referrer: location.href, accept: 'application/json'});
    assertEqual(errors, []);
});

test('the map loads: the workers parsed the tiles', async () => {
    if (!map.loaded()) await new Promise((resolve, reject) => { map.once('load', resolve); setTimeout(() => reject(new Error(`no load; errors: ${errors}`)), 10000); });
    if (!map.areTilesLoaded()) await new Promise((resolve) => map.once('idle', resolve));
    assertEqual([map.loaded(), map.isStyleLoaded(), map.areTilesLoaded(), map.isSourceLoaded('shapes')], [true, true, true, true]);
    assertEqual(errors, []);
});

// Mapbox GL JS resolves a relative GeoJSON URL against the page (browser.resolveURL, through an <a> element), not against the style.
// The worker makes that request itself.
test('the GeoJSON was requested by a worker, not by the main thread', () => {
    assertEqual(requests.map((r) => r.url), [`${base}/style.json`]);
});

test('features can be queried from the tiles the workers built', () => {
    const source = map.querySourceFeatures('shapes').map((f) => `${f.geometry.type}:${f.properties.name}`).sort();
    assertEqual([...new Set(source)], ['LineString:line', 'Polygon:area']);
    const point = map.project([139.764, 35.6845]); // inside the polygon
    assertEqual(map.queryRenderedFeatures(point, {layers: ['area']}).map((f) => f.properties.name), ['area']);
    const onLine = map.project([139.767, 35.681]);
    assertEqual(map.queryRenderedFeatures(onLine, {layers: ['route']}).map((f) => f.properties.name), ['line']);
    assertEqual(map.queryRenderedFeatures(map.project([139.75, 35.67])).length, 0, 'nothing in the empty corner');
});

test('the buckets were drawn: buffers were uploaded and draw calls issued', () => {
    assert(nullGL.draws > 0, `draw calls: ${nullGL.draws}`);
    for (const method of ['bufferData', 'drawElements', 'vertexAttribPointer', 'useProgram', 'linkProgram']) assert(nullGL.methods.has(method), `${method} was never called`);
});

test('after a jump the workers build the new tiles', async () => {
    map.jumpTo({center: [139.775, 35.684], zoom: 16});
    await new Promise((resolve) => map.once('idle', resolve));
    assertEqual(map.areTilesLoaded(), true);
    const end = map.project([139.775, 35.684]);
    assertEqual(map.queryRenderedFeatures(end, {layers: ['route']}).map((f) => f.properties.name), ['line']);
});

test('the attribution reached the DOM as sanitized markup', async () => {
    map.fire('sourcedata', {dataType: 'source', sourceDataType: 'metadata'});
    const inner = document.querySelector('.mapboxgl-ctrl-attrib-inner');
    assertEqual(inner.innerHTML, '<a href="https://example.com/data" rel="noopener nofollow">© Example Data</a>');
    assertEqual(inner.querySelector('a').href, 'https://example.com/data');
});

test('a style that does not exist reports an error event', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const failing = new mapboxgl.Map({container, style: `${base}/missing.json`, testMode: true});
    const error = await new Promise((resolve) => failing.once('error', (e) => resolve(e.error)));
    assertEqual([error.status, error.url], [404, `${base}/missing.json`]);
    failing.remove();
    map.remove();
});
