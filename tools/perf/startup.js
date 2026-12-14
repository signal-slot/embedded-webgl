// How long a map takes to appear, for measuring: makes the map of tour.js,
// reports when it first drew, when it had loaded and when nothing was left to
// load or draw, and ends.  The times are the clock's (Date.now()), so that
// whoever started the process can take them from the moment before it did:
// that includes loading the program itself.
//
// Runs in ewgl-run and in tools/webengine-ref, like tour.js.
// Environment: MAPBOX_ACCESS_TOKEN; MAPBOX_STYLE (default Streets v12);
// TOUR_ZOOM, TOUR_PITCH (default 14 and 0).
// Every run is one map load on the account of the token.
'use strict';
(function () {
    const token = __runner.env('MAPBOX_ACCESS_TOKEN');
    if (!token) {
        console.error('MAPBOX_ACCESS_TOKEN is not set.');
        __runner.quit(2);
        return;
    }
    const report = (name, value) => console.log(`result ${name} ${value}`);
    report('script_at', Date.now());
    mapboxgl.accessToken = token;
    const style = __runner.env('MAPBOX_STYLE') || 'mapbox://styles/mapbox/streets-v12';
    const zoom = Number(__runner.env('TOUR_ZOOM') || 14), pitch = Number(__runner.env('TOUR_PITCH') || 0);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const map = new mapboxgl.Map({container, style, center: [139.767, 35.681], zoom, pitch});
    report('map_at', Date.now());
    let errors = 0;
    map.on('error', () => errors++);
    const once = (type) => new Promise((resolve) => map.once(type, resolve));
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    (async () => {
        await once('render');
        report('first_render_at', Date.now());
        await once('load');
        report('load_at', Date.now());
        await Promise.race([once('idle'), sleep(30000)]);
        report('idle_at', Date.now());
        report('errors', errors);
        map.remove();
        __runner.quit(0);
    })();
})();
