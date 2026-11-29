// A fixed tour of a Mapbox style, for measuring: the same camera moves every
// run, each announced with __runner.mark() so that the frames recorded by
// `mbgl-run --frame-csv` can be told apart.  tools/perf/run.sh runs it;
// tools/perf/frames.py reads the result.
//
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
    mapboxgl.accessToken = token;
    const style = __runner.env('MAPBOX_STYLE') || 'mapbox://styles/mapbox/streets-v12';
    const zoom = Number(__runner.env('TOUR_ZOOM') || 14), pitch = Number(__runner.env('TOUR_PITCH') || 0);
    const [picture] = __runner.args.split('\n');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const start = performance.now();
    const stamp = () => (performance.now() - start).toFixed(0);
    const report = (name, value) => console.log(`result ${name} ${value}`);
    const map = new mapboxgl.Map({container, style, center: [139.767, 35.681], zoom, pitch});
    const errors = [];
    map.on('error', (event) => errors.push(String(event.error && event.error.message || event.error)));

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const once = (type) => new Promise((resolve) => map.once(type, resolve));
    // Waits until the map has nothing left to load or draw, but not for ever.
    const idle = () => Promise.race([once('idle'), sleep(15000)]);
    const linear = (t) => t;
    const move = async (name, options) => {
        __runner.mark(name);
        const from = performance.now();
        map.easeTo({easing: linear, ...options});
        await once('moveend');
        __runner.mark(`${name}-settle`);
        await idle();
        report(`${name}_ms`, (performance.now() - from).toFixed(0));
    };

    (async () => {
        __runner.mark('load');
        await once('load');
        report('load_ms', stamp());
        await idle();
        report('first_idle_ms', stamp());
        // From the start of the process: what a user waits for.
        report('first_idle_since_process_start_ms', Math.round(__runner.uptime()));
        const gl = map.painter.context.gl, info = gl.getExtension('WEBGL_debug_renderer_info');
        report('renderer', `${info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)}; ${gl.getParameter(gl.VERSION)}`);
        report('drawing_buffer', `${gl.drawingBufferWidth}x${gl.drawingBufferHeight}, devicePixelRatio ${devicePixelRatio}`);
        report('user_agent', navigator.userAgent);
        report('memory_after_load', __runner.memory());
        await sleep(300);
        if (picture) __runner.screenshot(picture);

        // About two kilometres east, then back: new tiles on the way out, known ones on the way back.
        await move('pan-out', {center: [139.789, 35.681], duration: 5000});
        await move('pan-back', {center: [139.767, 35.681], duration: 5000});
        await move('zoom-in', {zoom: zoom + 2, duration: 4000});
        await move('zoom-out', {zoom, duration: 4000});
        await move('turn', {bearing: 180, pitch: 60, duration: 5000});
        await move('turn-back', {bearing: 0, pitch, duration: 5000});
        __runner.mark('end');
        report('memory_after_tour', __runner.memory());
        report('errors', errors.length);
        for (const error of errors.slice(0, 5)) console.log(`error: ${error.replace(/access_token=[^&\s]+/g, 'access_token=...')}`);
        map.remove();
        __runner.quit(0);
    })();
})();
