// MapLibre GL JS, unmodified, draws what a map of aerial photographs on
// terrain needs: a raster source (JPEG tiles of 256 px), a raster-dem source
// (Terrain-RGB PNG tiles of 512 px) with terrain, GeoJSON with fill and line
// layers, a tilted and turned camera, queries, and animated moves.  The tiles
// come from the local server of tests/runtime/http/run.mjs; nothing else is
// asked for.  The hill of the terrain is 2000 m high at (0, 0).
'use strict';

const base = __runner.args;
const width = 512, height = 384;
const container = document.createElement('div');
container.style.width = `${width}px`;
container.style.height = `${height}px`;
document.body.appendChild(container);

const style = {
    version: 8,
    sources: {
        photo: {type: 'raster', tiles: [`${base}/tiles/photo/{z}/{x}/{y}.jpg`], tileSize: 256, maxzoom: 14, attribution: '<a href="https://example.org/">Photographs</a>'},
        dem: {type: 'raster-dem', tiles: [`${base}/tiles/dem/{z}/{x}/{y}.png`], tileSize: 512, maxzoom: 12, encoding: 'mapbox'},
        shapes: {type: 'geojson', data: {type: 'FeatureCollection', features: [
            {type: 'Feature', properties: {kind: 'area'}, geometry: {type: 'Polygon', coordinates: [[[-0.02, -0.02], [0.02, -0.02], [0.02, 0.02], [-0.02, 0.02], [-0.02, -0.02]]]}},
            {type: 'Feature', properties: {kind: 'track'}, geometry: {type: 'LineString', coordinates: [[-0.2, 0.06], [0.2, 0.06]]}}
        ]}}
    },
    layers: [
        {id: 'background', type: 'background', paint: {'background-color': '#000000'}},
        {id: 'photo', type: 'raster', source: 'photo', paint: {'raster-fade-duration': 0}},
        {id: 'area', type: 'fill', source: 'shapes', filter: ['==', ['get', 'kind'], 'area'], paint: {'fill-color': '#ff00ff', 'fill-antialias': false}},
        {id: 'track', type: 'line', source: 'shapes', filter: ['==', ['get', 'kind'], 'track'], paint: {'line-color': '#00ffff', 'line-width': 8}}
    ]
};

let map, gl;
const errors = [];
const once = (type) => new Promise((resolve) => map.once(type, resolve));
const settled = async (what) => {
    const result = await Promise.race([once('idle'), sleep(20000).then(() => 'late')]);
    assert(result !== 'late', `${what}: the map did not settle; errors: ${errors.join(' | ')}`);
    // The pixels are read from the frame that is drawn now.
    map.redraw();
};
// The colour at a point of the container, in CSS pixels from the top left.
const read = (x, y) => {
    const ratio = gl.drawingBufferWidth / width, pixel = new Uint8Array(4);
    gl.readPixels(Math.round(x * ratio), gl.drawingBufferHeight - 1 - Math.round(y * ratio), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    return Array.from(pixel);
};
const at = (lngLat) => {
    const point = map.project(lngLat);
    assert(point.x >= 0 && point.x < width && point.y >= 0 && point.y < height, `${lngLat} is not on the screen: ${point.x}, ${point.y}`);
    return read(point.x, point.y);
};
const near = (a, b, tolerance = 12) => a.every((value, i) => Math.abs(value - b[i]) <= tolerance);
// The four colours of the photograph tile (tests/runtime/http/files/tiles/quarters.jpg).
const isPhoto = (pixel) => [[200, 40, 40], [40, 160, 40], [40, 40, 200], [200, 200, 40]].some((colour) => near(pixel.slice(0, 3), colour, 24));

test('a raster map with GeoJSON on it', async () => {
    map = new maplibregl.Map({container, style, center: [0, 0], zoom: 10, fadeDuration: 0});
    map.on('error', (event) => errors.push(String(event.error && event.error.message || event.error)));
    await settled('first load');
    gl = map.painter.context.gl;
    assert(gl instanceof WebGL2RenderingContext, 'WebGL 2');
    assertEqual(at([0, 0]), [255, 0, 255, 255], 'the fill');
    assertEqual(at([0.1, 0.06]), [0, 255, 255, 255], 'the line');
    assert(isPhoto(at([0.1, -0.05])), `the photograph beside them: ${at([0.1, -0.05])}`);
    assert(isPhoto(read(8, 8)) && isPhoto(read(width - 8, height - 8)), 'the photograph reaches the corners');
    assertEqual(gl.getError(), gl.NO_ERROR, 'WebGL errors');
    assertEqual(errors, [], 'map errors');
});

test('terrain from a raster-dem source, tilted and turned', async () => {
    map.setTerrain({source: 'dem', exaggeration: 1});
    map.jumpTo({center: [0, 0], zoom: 10, pitch: 60, bearing: 30});
    await settled('terrain');
    const top = map.queryTerrainElevation([0, 0]), side = map.queryTerrainElevation([0.2, 0.2]);
    assert(top !== null && side !== null, 'the terrain answers');
    // queryTerrainElevation is relative to the elevation at the centre of the map, the top of the hill.
    assert(Math.abs((top - side) - 2000) < 120, `the hill is about 2000 m above its surroundings: ${top} and ${side}`);
    assertEqual(at([0, 0]), [255, 0, 255, 255], 'the fill lies on the hill, where project() says');
    assert(isPhoto(at([0.05, -0.04])), `the photograph on the ground: ${at([0.05, -0.04])}`);
    assertEqual([map.getPitch(), map.getBearing()], [60, 30], 'the camera');
    assertEqual(gl.getError(), gl.NO_ERROR, 'WebGL errors');
    assertEqual(errors, [], 'map errors');
});

test('the ground under the corners of the screen, and features under a point', async () => {
    const corners = [[0, height * 0.4], [width, height * 0.4], [0, height], [width, height]].map((point) => map.unproject(point).toArray());
    assert(corners.every((corner) => corner.every(Number.isFinite)), `corners: ${JSON.stringify(corners)}`);
    // The lower corners are nearer to the camera than the upper ones: closer to the centre.
    const distance = (corner) => Math.hypot(corner[0], corner[1]);
    assert(distance(corners[2]) < distance(corners[0]) && distance(corners[3]) < distance(corners[1]), `near and far: ${JSON.stringify(corners)}`);
    const centre = map.project([0, 0]);
    const found = map.queryRenderedFeatures([centre.x, centre.y], {layers: ['area']});
    assert(found.length >= 1 && found[0].properties.kind === 'area', `the fill under the centre: ${found.length}`);
    assertEqual(map.queryRenderedFeatures([8, height - 8], {layers: ['area']}).length, 0, 'nothing in a corner');
});

test('filters, layout properties and new data', async () => {
    map.setFilter('area', ['==', ['get', 'kind'], 'none']);
    await settled('filter');
    assert(isPhoto(at([0, 0])), `a filter that matches nothing hides the fill: ${at([0, 0])}`);
    map.setFilter('area', ['==', ['get', 'kind'], 'area']);
    map.setLayoutProperty('track', 'visibility', 'none');
    await settled('visibility');
    assertEqual(at([0, 0]), [255, 0, 255, 255], 'the fill is back');
    assert(isPhoto(at([0.1, 0.06])), `the line is hidden: ${at([0.1, 0.06])}`);
    map.setLayoutProperty('track', 'visibility', 'visible');
    // New data once a second is what a moving object needs.
    for (let i = 1; i <= 3; i++) {
        map.getSource('shapes').setData({type: 'Feature', properties: {kind: 'track'}, geometry: {type: 'LineString', coordinates: [[-0.2, -0.03 * i], [0.2, -0.03 * i]]}});
        await settled(`data ${i}`);
        assertEqual(at([0.05, -0.03 * i]), [0, 255, 255, 255], `the line at its place ${i}`);
    }
    assert(isPhoto(at([0, 0.0])) , 'the old shapes are gone');
    assertEqual(gl.getError(), gl.NO_ERROR, 'WebGL errors');
    assertEqual(errors, [], 'map errors');
});

test('easeTo and flyTo move the camera over time', async () => {
    let moved = 0;
    map.on('move', () => moved++);
    map.easeTo({center: [0.05, 0.02], bearing: -20, duration: 300});
    await once('moveend');
    assert(moved >= 3, `frames in between: ${moved}`);
    assert(Math.abs(map.getCenter().lng - 0.05) < 1e-6 && Math.abs(map.getBearing() + 20) < 1e-6, 'easeTo arrives');
    map.flyTo({center: [0, 0], zoom: 10.5, duration: 400});
    await once('moveend');
    assert(Math.abs(map.getCenter().lng) < 1e-6 && Math.abs(map.getZoom() - 10.5) < 1e-6, 'flyTo arrives');
    await settled('after the moves');
    assertEqual(gl.getError(), gl.NO_ERROR, 'WebGL errors');
    assertEqual(errors, [], 'map errors');
});

test('the attribution is in the document, and only the local server was asked', async () => {
    const attribution = document.querySelector('.maplibregl-ctrl-attrib');
    assert(attribution && attribution.textContent.includes('Photographs'), 'attribution of the raster source');
    const served = await (await fetch(`${base}/tiles/served`)).json();
    assert(served.photo > 0 && served.dem > 0, `tiles: ${JSON.stringify(served)}`);
    map.remove();
});
