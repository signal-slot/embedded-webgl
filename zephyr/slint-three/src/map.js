// A map for slint-three (-DSLINT_THREE_LIBRARY=mapbox): Mapbox GL JS, its
// module build unmodified, draws the shapes of ../../map-quick/style.json
// (Tokyo's bay, a park, roads) with no network, and turns slowly, as a map in
// a device's screen does while it follows a route.
//
// Mapbox GL JS 3 draws nothing without an access token, even a style that
// asks for no Mapbox data.  The build gives the token as MAPBOX_ACCESS_TOKEN
// (SLINT_THREE_ACCESS_TOKEN_FILE).  Offline, no request with it leaves the
// board.
//
// Lines: the first `idle` (everything loaded and drawn), then every 5 s the
// map's frames a second and the time of its render() (the 'render' events'
// spacing would include the window's own frames).
'use strict';
(function () {
    if (globalThis.MAPBOX_ACCESS_TOKEN)
        mapboxgl.setAccessToken(globalThis.MAPBOX_ACCESS_TOKEN);
    else
        console.log('map: no access token in the build (SLINT_THREE_ACCESS_TOKEN_FILE): Mapbox GL JS draws nothing');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const began = performance.now();
    const map = new mapboxgl.Map({
        container,
        style: 'https://local-data.invalid/style.json',
        center: [139.767, 35.65],
        zoom: 10.5,
        attributionControl: false,
    });
    map.on('error', (event) => console.log(`map: error: ${event.error && event.error.message}`));

    let frames = 0, rendering = 0, renderBegan = 0;
    map.on('renderstart', () => { renderBegan = performance.now(); });
    map.on('render', () => {
        frames++;
        rendering += performance.now() - renderBegan;
    });

    map.once('idle', () => {
        const gl = map.painter.context.gl;
        console.log(`map: Mapbox GL JS ${mapboxgl.version}, ${gl.getParameter(gl.RENDERER)}, first idle after ${(performance.now() - began).toFixed(0)} ms, GL error ${gl.getError()}`);
        let since = performance.now();
        frames = 0;
        rendering = 0;
        const turn = (now) => {
            map.setBearing((now / 100) % 360);
            if (now - since >= 5000) {
                console.log(`map: ${(frames * 1000 / (now - since)).toFixed(1)} frames per second, render ${(rendering / Math.max(frames, 1)).toFixed(1)} ms a frame, GL error ${gl.getError()}`);
                since = now;
                frames = 0;
                rendering = 0;
            }
            requestAnimationFrame(turn);
        };
        requestAnimationFrame(turn);
    });
})();
