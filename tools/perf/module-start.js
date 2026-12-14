// The start of a map, for comparing the single-file build of Mapbox GL JS
// with its ES module build: when the script ran, when the map first drew,
// when it had loaded and when nothing was left to do, as milliseconds since
// the process started, and the memory three seconds later.
//
// Runs in ewgl-run and in tools/webengine-ref (with and without --module).
// Environment: MAPBOX_ACCESS_TOKEN; MAPBOX_STYLE (default Streets v12).
// Every run is one map load on the account of the token.
'use strict';
(function () {
    const token = __runner.env('MAPBOX_ACCESS_TOKEN');
    if (!token) {
        console.error('MAPBOX_ACCESS_TOKEN is not set.');
        __runner.quit(2);
        return;
    }
    mapboxgl.accessToken = token;
    const at = {script: __runner.uptime()};
    const container = document.createElement('div');
    document.body.appendChild(container);
    const map = new mapboxgl.Map({container, style: __runner.env('MAPBOX_STYLE') || 'mapbox://styles/mapbox/streets-v12', center: [139.767, 35.681], zoom: 14});
    let errors = 0;
    map.on('error', () => errors++);
    const once = (type) => new Promise((resolve) => map.once(type, resolve));
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    (async () => {
        await once('render');
        at.render = __runner.uptime();
        await once('load');
        at.load = __runner.uptime();
        await Promise.race([once('idle'), sleep(30000)]);
        at.idle = __runner.uptime();
        await sleep(3000);
        // ewgl-run answers with JSON; webengine-ref prints a line of its own for all its processes.
        let memory = '';
        try {
            const m = JSON.parse(__runner.memory());
            memory = ` pss_mb ${(m.pssKb / 1024).toFixed(0)} heap_used_mb ${(m.heapUsed / 1048576).toFixed(1)}`;
        } catch (error) { /* webengine-ref */ }
        console.log(`result script ${at.script.toFixed(0)} render ${at.render.toFixed(0)} load ${at.load.toFixed(0)} idle ${at.idle.toFixed(0)} errors ${errors}${memory}`);
        map.remove();
        __runner.quit(0);
    })();
})();
