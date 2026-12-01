// One kind of map per run (globe, satellite, terrain, hillshade, heatmap,
// clusters, extruded buildings, line gradient and patterns, a custom layer,
// a canvas source, Standard with a light preset, rain and snow, another
// projection, particles), for checking that the runtime draws it: the same
// script runs in mbgl-run and, with tools/perf/chrome-run.mjs, in Chrome, and
// tools/perf/compare-images.py compares the pictures.
//
//   MAPBOX_ACCESS_TOKEN=... MBRT_GLQUEUE_ERRORS=1 mbgl-run --gl 900x650 --wait --timeout 100000 \
//       --arg PICTURE.png --arg KIND mapbox-gl.js tools/perf/features.js
//
// Arguments: picture file, name of the kind (the keys of `kinds` below).
// Prints `result settled`, `result gl_error`, `result errors` and the
// messages of Mapbox GL JS's error events (URLs removed).  One map load each.
'use strict';
(function () {
    mapboxgl.accessToken = __runner.env('MAPBOX_ACCESS_TOKEN');
    const [picture, kind] = __runner.args.split('\n');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const report = (name, value) => console.log(`result ${name} ${value}`);
    const tokyo = [139.767, 35.681], fuji = [138.7274, 35.3606];
    const points = (n) => ({type: 'FeatureCollection', features: Array.from({length: n}, (v, i) => ({type: 'Feature', properties: {w: i % 7, id: i},
        geometry: {type: 'Point', coordinates: [tokyo[0] + 0.05 * Math.sin(i * 12.9898) * Math.cos(i * 0.37), tokyo[1] + 0.04 * Math.sin(i * 78.233) * Math.sin(i * 0.11)]}}))});
    const kinds = {
        globe: {options: {style: 'mapbox://styles/mapbox/streets-v12', center: [138, 36], zoom: 1.6, projection: 'globe'}, after: (map) => map.setFog({})},
        'globe-satellite': {options: {style: 'mapbox://styles/mapbox/satellite-streets-v12', center: [138, 36], zoom: 2.2, projection: 'globe'}, after: (map) => map.setFog({})},
        satellite: {options: {style: 'mapbox://styles/mapbox/satellite-v9', center: fuji, zoom: 11}},
        'satellite-terrain': {options: {style: 'mapbox://styles/mapbox/satellite-streets-v12', center: fuji, zoom: 11.5, pitch: 70, bearing: 20}, after: (map) => {
            map.addSource('dem', {type: 'raster-dem', url: 'mapbox://mapbox.mapbox-terrain-dem-v1', tileSize: 512, maxzoom: 14});
            map.setTerrain({source: 'dem', exaggeration: 1.5});
            map.addLayer({id: 'sky', type: 'sky', paint: {'sky-type': 'atmosphere', 'sky-atmosphere-sun': [0, 80], 'sky-atmosphere-sun-intensity': 12}});
        }},
        hillshade: {options: {style: 'mapbox://styles/mapbox/light-v11', center: fuji, zoom: 10}, after: (map) => {
            map.addSource('dem', {type: 'raster-dem', url: 'mapbox://mapbox.mapbox-terrain-dem-v1', tileSize: 512, maxzoom: 14});
            map.addLayer({id: 'hills', type: 'hillshade', source: 'dem', paint: {'hillshade-exaggeration': 0.8}});
        }},
        heatmap: {options: {style: 'mapbox://styles/mapbox/dark-v11', center: tokyo, zoom: 11}, after: (map) => {
            map.addSource('pts', {type: 'geojson', data: points(3000)});
            map.addLayer({id: 'heat', type: 'heatmap', source: 'pts', paint: {'heatmap-weight': ['/', ['get', 'w'], 6], 'heatmap-radius': 24, 'heatmap-intensity': 1.2}});
        }},
        cluster: {options: {style: 'mapbox://styles/mapbox/light-v11', center: tokyo, zoom: 10.5}, after: (map) => {
            map.addSource('pts', {type: 'geojson', data: points(3000), cluster: true, clusterRadius: 50});
            map.addLayer({id: 'clusters', type: 'circle', source: 'pts', filter: ['has', 'point_count'], paint: {'circle-color': '#f28cb1', 'circle-radius': ['step', ['get', 'point_count'], 14, 50, 22, 200, 30]}});
            map.addLayer({id: 'count', type: 'symbol', source: 'pts', filter: ['has', 'point_count'], layout: {'text-field': ['get', 'point_count_abbreviated'], 'text-size': 12}});
            map.addLayer({id: 'single', type: 'circle', source: 'pts', filter: ['!', ['has', 'point_count']], paint: {'circle-color': '#11b4da', 'circle-radius': 4}});
        }},
        buildings: {options: {style: 'mapbox://styles/mapbox/streets-v12', center: tokyo, zoom: 16, pitch: 62, bearing: -20}, after: (map) => {
            map.addLayer({id: '3d', type: 'fill-extrusion', source: 'composite', 'source-layer': 'building', minzoom: 14, filter: ['==', 'extrude', 'true'],
                paint: {'fill-extrusion-color': '#aab', 'fill-extrusion-height': ['get', 'height'], 'fill-extrusion-base': ['get', 'min_height'], 'fill-extrusion-opacity': 0.8}});
        }},
        lines: {options: {style: 'mapbox://styles/mapbox/light-v11', center: tokyo, zoom: 12}, after: (map) => {
            const line = {type: 'Feature', properties: {}, geometry: {type: 'LineString', coordinates: Array.from({length: 40}, (v, i) => [tokyo[0] - 0.05 + i * 0.0025, tokyo[1] + 0.02 * Math.sin(i / 3)])}};
            map.addSource('grad', {type: 'geojson', lineMetrics: true, data: line});
            map.addLayer({id: 'grad', type: 'line', source: 'grad', layout: {'line-cap': 'round', 'line-join': 'round'}, paint: {'line-width': 12,
                'line-gradient': ['interpolate', ['linear'], ['line-progress'], 0, 'blue', 0.5, 'lime', 1, 'red']}});
            const dashed = JSON.parse(JSON.stringify(line)); dashed.geometry.coordinates = dashed.geometry.coordinates.map(([x, y]) => [x, y - 0.03]);
            map.addSource('dash', {type: 'geojson', data: dashed});
            map.addLayer({id: 'dash', type: 'line', source: 'dash', paint: {'line-width': 6, 'line-color': '#c33', 'line-dasharray': [2, 1.5]}});
            map.addSource('poly', {type: 'geojson', data: {type: 'Feature', properties: {}, geometry: {type: 'Polygon', coordinates: [[[tokyo[0] - 0.03, tokyo[1] + 0.04], [tokyo[0] + 0.03, tokyo[1] + 0.04], [tokyo[0] + 0.03, tokyo[1] + 0.07], [tokyo[0] - 0.03, tokyo[1] + 0.07], [tokyo[0] - 0.03, tokyo[1] + 0.04]]]}}});
            const size = 16, data = new Uint8Array(size * size * 4);
            for (let i = 0; i < size * size; i++) { const on = ((i % size) + Math.floor(i / size)) % 8 < 4; data.set(on ? [30, 120, 200, 255] : [255, 255, 255, 120], i * 4); }
            map.addImage('stripes', {width: size, height: size, data});
            map.addLayer({id: 'pattern', type: 'fill', source: 'poly', paint: {'fill-pattern': 'stripes'}});
        }},
        custom: {options: {style: 'mapbox://styles/mapbox/light-v11', center: tokyo, zoom: 9}, after: (map) => {
            map.addLayer({id: 'tri', type: 'custom',
                onAdd(m, gl) {
                    const sh = (t, s) => { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); return x; };
                    this.program = gl.createProgram();
                    gl.attachShader(this.program, sh(gl.VERTEX_SHADER, '#version 300 es\nuniform mat4 u_matrix; in vec2 a_pos; void main() { gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0); }'));
                    gl.attachShader(this.program, sh(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float; out vec4 c; void main() { c = vec4(1.0, 0.0, 0.0, 0.5); }'));
                    gl.linkProgram(this.program);
                    const p = [[139.2, 35.3], [140.3, 35.5], [139.7, 36.2]].map((c) => mapboxgl.MercatorCoordinate.fromLngLat(c));
                    this.buffer = gl.createBuffer();
                    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
                    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(p.flatMap((m2) => [m2.x, m2.y])), gl.STATIC_DRAW);
                },
                render(gl, matrix) {
                    gl.useProgram(this.program);
                    gl.uniformMatrix4fv(gl.getUniformLocation(this.program, 'u_matrix'), false, matrix);
                    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
                    const at = gl.getAttribLocation(this.program, 'a_pos');
                    gl.enableVertexAttribArray(at);
                    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
                    gl.enable(gl.BLEND);
                    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
                    gl.drawArrays(gl.TRIANGLES, 0, 3);
                }});
        }},
        image: {options: {style: 'mapbox://styles/mapbox/light-v11', center: tokyo, zoom: 10}, after: (map) => {
            const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 256;
            const ctx = canvas.getContext('2d');
            const g = ctx.createLinearGradient(0, 0, 256, 256); g.addColorStop(0, '#f00'); g.addColorStop(1, '#00f');
            ctx.fillStyle = g; ctx.fillRect(0, 0, 256, 256); ctx.fillStyle = '#fff'; ctx.font = '40px sans-serif'; ctx.fillText('canvas', 50, 140);
            map.addSource('cv', {type: 'canvas', canvas, coordinates: [[139.6, 35.8], [139.9, 35.8], [139.9, 35.6], [139.6, 35.6]]});
            map.addLayer({id: 'cv', type: 'raster', source: 'cv', paint: {'raster-opacity': 0.8}});
        }},
        'standard-dusk': {options: {style: 'mapbox://styles/mapbox/standard', center: tokyo, zoom: 15.5, pitch: 62, bearing: 30}, after: (map) => {
            map.setConfigProperty('basemap', 'lightPreset', 'dusk');
        }},
        'standard-rain': {options: {style: 'mapbox://styles/mapbox/standard', center: tokyo, zoom: 15.5, pitch: 62, bearing: 30}, after: (map) => {
            if (map.setRain) map.setRain({density: 0.6, intensity: 1.0}); else report('note', 'no setRain');
        }},
        'standard-snow': {options: {style: 'mapbox://styles/mapbox/standard', center: tokyo, zoom: 15.5, pitch: 62, bearing: 30}, after: (map) => {
            if (map.setSnow) map.setSnow({density: 0.8, intensity: 1.0}); else report('note', 'no setSnow');
        }},
        'standard-satellite': {options: {style: 'mapbox://styles/mapbox/standard-satellite', center: fuji, zoom: 11.5, pitch: 65}},
        projection: {options: {style: 'mapbox://styles/mapbox/light-v11', center: [0, 30], zoom: 0.8, projection: 'equalEarth'}},
        wind: {options: {style: 'mapbox://styles/mapbox/dark-v11', center: [138, 36], zoom: 2}, after: (map) => {
            map.addSource('wind', {type: 'raster-array', url: 'mapbox://mapbox.gfs-winds', tileSize: 512});
            map.addLayer({id: 'wind', type: 'raster-particle', source: 'wind', 'source-layer': '10winds', paint: {'raster-particle-speed-factor': 0.4, 'raster-particle-count': 2048,
                'raster-particle-max-speed': 40, 'raster-particle-color': ['interpolate', ['linear'], ['raster-particle-speed'], 0, 'blue', 20, 'yellow', 40, 'red']}});
        }}
    };
    const chosen = kinds[kind];
    const map = new mapboxgl.Map({container, ...chosen.options});
    const errors = [];
    map.on('error', (event) => errors.push(String(event.error && event.error.message || event.error)));
    let idles = 0;
    map.on('idle', () => idles++);
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const settle = async (limit) => { const from = idles; for (let i = 0; i < limit / 100 && idles === from; i++) await sleep(100); return idles !== from; };
    map.on('load', async () => {
        try { if (chosen.after) chosen.after(map); } catch (e) { report('threw', String(e && e.message || e)); }
        const settled = await settle(25000);
        await sleep(kind.startsWith('standard-') || kind === 'wind' ? 4000 : 800);
        const gl = map.painter.context.gl;
        report('settled', settled);
        report('gl_error', gl.getError());
        if (picture) { __runner.screenshot(picture); await sleep(600); }
        report('errors', errors.length);
        for (const error of [...new Set(errors)].slice(0, 4)) console.log(`error: ${error.replace(/access_token=[^&\s]+/g, 'access_token=...').replace(/https?:\/\/\S+/g, 'URL').slice(0, 300)}`);
        map.remove();
        __runner.quit(0);
    });
    setTimeout(() => { report('load', 'not reached in 60 s'); report('errors', errors.length); for (const error of [...new Set(errors)].slice(0, 4)) console.log(`error: ${error.replace(/https?:\/\/\S+/g, 'URL').slice(0, 300)}`); __runner.quit(3); }, 60000);
})();
