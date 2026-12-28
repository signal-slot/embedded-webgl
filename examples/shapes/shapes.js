// A map of a few shapes, drawn by the unmodified Mapbox GL JS bundle.
//
//   export MAPBOX_ACCESS_TOKEN=...      # a Mapbox access token
//   ewgl-run --window 800x600 --timeout 0 --wait third_party/mapbox-gl-js/npm/dist/mapbox-gl.js examples/shapes/shapes.js
//
// The style and its data are in this file; nothing is fetched from Mapbox
// except what the library itself sends (the map session and its telemetry).
// Without a token the library shows the map for a moment and then clears it.
//
// With --arg FILE.png the frame after the first `idle` is saved and the run ends.
'use strict';
(function () {
    const token = __runner.env('MAPBOX_ACCESS_TOKEN');
    if (token) mapboxgl.accessToken = token;
    else console.warn('MAPBOX_ACCESS_TOKEN is not set: Mapbox GL JS will clear the map once it has loaded.');

    // Without a size of its own the container is as large as the window, and follows it.
    const container = document.createElement('div');
    document.body.appendChild(container);

    const ring = (lng, lat, radius, points) => {
        const out = [];
        for (let i = 0; i <= points; i++) {
            const angle = (i % points) / points * 2 * Math.PI;
            out.push([lng + Math.cos(angle) * radius, lat + Math.sin(angle) * radius * 0.8]);
        }
        return out;
    };
    const features = [
        {type: 'Feature', properties: {kind: 'land', tone: 0}, geometry: {type: 'Polygon', coordinates: [ring(139.76, 35.68, 0.25, 48)]}},
        {type: 'Feature', properties: {kind: 'land', tone: 1}, geometry: {type: 'Polygon', coordinates: [ring(139.9, 35.6, 0.12, 6)]}},
        {type: 'Feature', properties: {kind: 'land', tone: 2}, geometry: {type: 'Polygon', coordinates: [[[139.55, 35.78], [139.7, 35.78], [139.7, 35.88], [139.55, 35.88], [139.55, 35.78]]]}},
        {type: 'Feature', properties: {kind: 'road'}, geometry: {type: 'LineString', coordinates: [[139.4, 35.5], [139.6, 35.62], [139.76, 35.68], [139.95, 35.72], [140.1, 35.86]]}},
        {type: 'Feature', properties: {kind: 'road'}, geometry: {type: 'LineString', coordinates: [[139.5, 35.9], [139.7, 35.75], [139.76, 35.68], [139.8, 35.5]]}}
    ];
    for (let i = 0; i < 40; i++) {
        features.push({type: 'Feature', properties: {kind: 'place', size: 3 + (i * 7) % 9},
            geometry: {type: 'Point', coordinates: [139.45 + ((i * 37) % 100) / 150, 35.48 + ((i * 53) % 100) / 220]}});
    }
    const style = {
        version: 8,
        sources: {shapes: {type: 'geojson', data: {type: 'FeatureCollection', features}}},
        layers: [
            {id: 'background', type: 'background', paint: {'background-color': '#dfe8ee'}},
            {id: 'land', type: 'fill', source: 'shapes', filter: ['==', ['get', 'kind'], 'land'],
                paint: {'fill-color': ['match', ['get', 'tone'], 0, '#b9d8a8', 1, '#f2d28b', '#c9b6e4'], 'fill-outline-color': '#5a6b52'}},
            {id: 'road-case', type: 'line', source: 'shapes', filter: ['==', ['get', 'kind'], 'road'], layout: {'line-cap': 'round', 'line-join': 'round'},
                paint: {'line-color': '#7a5c2e', 'line-width': 9}},
            {id: 'road', type: 'line', source: 'shapes', filter: ['==', ['get', 'kind'], 'road'], layout: {'line-cap': 'round', 'line-join': 'round'},
                paint: {'line-color': '#ffd27a', 'line-width': 6}},
            {id: 'place', type: 'circle', source: 'shapes', filter: ['==', ['get', 'kind'], 'place'],
                paint: {'circle-color': '#d1495b', 'circle-radius': ['get', 'size'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5}}
        ]
    };

    const map = new mapboxgl.Map({container, style, center: [139.76, 35.68], zoom: 9.2, bearing: -15, pitch: 30});
    globalThis.map = map;
    const start = performance.now();
    const stamp = () => `${(performance.now() - start).toFixed(0)} ms`;
    map.on('error', (event) => console.error('map error:', String(event.error && event.error.message || event.error)));
    map.once('load', () => console.log(`load at ${stamp()}`));
    map.once('idle', () => {
        console.log(`idle at ${stamp()}`);
        const path = __runner.args.split('\n')[0];
        if (!path) return;
        // The frame is shown when the animation frame ends; after that it can be saved.
        setTimeout(() => {
            console.log(__runner.screenshot(path) ? `saved ${path}` : 'no frame to save');
            map.remove();
            __runner.quit(0);
        }, 500);
    });
})();
