// The drive of the Qt Quick example (examples/quick/NaviDemo.qml) as a page
// script, for measuring it in mbgl-run and in Qt WebEngine
// (tools/webengine-ref) alike: the same route, the same layers for the route
// and the car, the guiding view (zoom 18, direction of travel up), the camera
// and the car moved together once per animation frame at 60 km/h, to the end
// of the route and back for as long as the drive lasts.
//
// Arguments (--arg): a file for a picture of the map (may be empty), then the
// text of examples/quick/DemoStyle.js, the style of the example.
// Environment: MAPBOX_ACCESS_TOKEN; MAPBOX_STYLE, a style URL to drive on
// instead of the example's (a style with many layers); DRIVE_SECONDS (60);
// DRIVE_ZOOM (18).  Every run is one map load on the account of the token.
'use strict';
(function () {
    const token = __runner.env('MAPBOX_ACCESS_TOKEN');
    if (!token) {
        console.error('MAPBOX_ACCESS_TOKEN is not set.');
        __runner.quit(2);
        return;
    }
    mapboxgl.accessToken = token;
    const lines = __runner.args.split('\n');
    const picture = lines[0], demoStyle = lines.slice(1).join('\n');
    const seconds = Number(__runner.env('DRIVE_SECONDS') || 60), zoom = Number(__runner.env('DRIVE_ZOOM') || 18);
    const style = __runner.env('MAPBOX_STYLE') || new Function(demoStyle.replace('.pragma library', '') + '\nreturn createStyle;')()(token);

    // Koenji to Shinjuku, 4.6 km: the route of the example.
    const route = [
        [139.650941, 35.7061748], [139.6562, 35.7049], [139.6628, 35.7018], [139.6701, 35.6987],
        [139.6779, 35.6968], [139.6858, 35.6941], [139.6923, 35.6917], [139.6985957, 35.6900898]
    ];
    const driveSeconds = 276;
    const lengths = [];
    let total = 0;
    for (let i = 1; i < route.length; i++) {
        lengths.push(Math.hypot((route[i][0] - route[i - 1][0]) * Math.cos(route[i][1] * Math.PI / 180), route[i][1] - route[i - 1][1]));
        total += lengths[i - 1];
    }
    const along = (t) => {
        let rest = Math.max(0, Math.min(1, t)) * total;
        for (let i = 0; i < lengths.length; i++) {
            if (rest <= lengths[i] || i === lengths.length - 1) {
                const f = lengths[i] ? Math.min(1, rest / lengths[i]) : 0, a = route[i], b = route[i + 1];
                const bearing = Math.atan2((b[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), b[1] - a[1]) * 180 / Math.PI;
                return {center: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], bearing: (bearing + 360) % 360};
            }
            rest -= lengths[i];
        }
    };
    const car = (at) => ({type: 'Feature', geometry: {type: 'Point', coordinates: at.center}, properties: {}});

    const container = document.createElement('div');
    document.body.appendChild(container);
    const report = (name, value) => console.log(`result ${name} ${value}`);
    const first = along(0);
    const map = new mapboxgl.Map({container, style, center: first.center, zoom, bearing: first.bearing});
    const errors = [];
    map.on('error', (event) => errors.push(String(event.error && event.error.message || event.error)));
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const once = (type) => new Promise((resolve) => map.once(type, resolve));
    const idle = () => Promise.race([once('idle'), sleep(15000)]);

    (async () => {
        await once('load');
        map.addSource('route', {type: 'geojson', data: {type: 'Feature', properties: {}, geometry: {type: 'LineString', coordinates: route}}});
        map.addLayer({id: 'route-line', type: 'line', source: 'route', layout: {'line-cap': 'round', 'line-join': 'round'},
            paint: {'line-color': '#4285F4', 'line-width': 8, 'line-opacity': 0.75}});
        // maxzoom 15: what the map item gives a source of one point (runtime/quick/mapdriver.js).
        map.addSource('car-marker', {type: 'geojson', maxzoom: 15, data: car(first)});
        map.addLayer({id: 'car-marker-halo', type: 'circle', source: 'car-marker', paint: {'circle-radius': 16, 'circle-color': '#ffffff'}});
        map.addLayer({id: 'car-marker-dot', type: 'circle', source: 'car-marker', paint: {'circle-radius': 11, 'circle-color': '#1a73e8'}});
        await idle();
        const gl = map.painter.context.gl;
        report('drawing_buffer', `${gl.drawingBufferWidth}x${gl.drawingBufferHeight}, devicePixelRatio ${devicePixelRatio}`);
        report('layers', map.getStyle().layers.length);

        __runner.mark('drive');
        report('drive_start', Date.now());
        const from = performance.now();
        let frames = 0;
        await new Promise((resolve) => {
            const step = () => {
                const elapsed = (performance.now() - from) / 1000;
                if (elapsed >= seconds) {
                    resolve();
                    return;
                }
                // To the end of the route and back, for as long as the drive lasts.
                const lap = elapsed / driveSeconds % 2, at = along(lap <= 1 ? lap : 2 - lap);
                if (lap > 1) at.bearing = (at.bearing + 180) % 360;
                map.getSource('car-marker').setData(car(at));
                map.jumpTo(at);
                frames++;
                requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        });
        __runner.mark('end');
        report('drive_end', Date.now());
        report('drive_fps', (frames / seconds).toFixed(1));
        if (globalThis.__lineDiag) globalThis.__lineDiag(); // tools/perf/line-diag.js, when it is loaded
        if (picture) {
            __runner.screenshot(picture);
            await sleep(1000);
        }
        report('errors', errors.length);
        for (const error of errors.slice(0, 5)) console.log(`error: ${error.replace(/access_token=[^&\s]+/g, 'access_token=...')}`);
        map.remove();
        __runner.quit(0);
    })();
})();
