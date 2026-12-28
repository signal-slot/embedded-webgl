// A Mapbox style drawn by the unmodified Mapbox GL JS bundle: Streets around
// Tokyo Station by default.
//
//   export MAPBOX_ACCESS_TOKEN=...      # a Mapbox access token
//   ewgl-run --window 800x600 --timeout 0 --wait third_party/mapbox-gl-js/npm/dist/mapbox-gl.js examples/streets/streets.js
//
// Every run with a token is a map load on the account of the token.
// MAPBOX_STYLE chooses another style (default mapbox://styles/mapbox/streets-v12).
//
// With --arg FILE.png the frame after the first `idle` is saved and the run
// ends; with a second --arg the map is first dragged and zoomed, and saved
// again.  The images show Mapbox map data: keep them out of the repository.
'use strict';
(function () {
    const token = __runner.env('MAPBOX_ACCESS_TOKEN');
    if (!token) {
        console.error('MAPBOX_ACCESS_TOKEN is not set.');
        __runner.quit(2);
        return;
    }
    mapboxgl.accessToken = token;

    // Without a size of its own the container is as large as the window, and follows it.
    const container = document.createElement('div');
    document.body.appendChild(container);

    const style = __runner.env('MAPBOX_STYLE') || 'mapbox://styles/mapbox/streets-v12';
    const map = new mapboxgl.Map({container, style, center: [139.767, 35.681], zoom: 14});
    globalThis.map = map;
    const start = performance.now();
    const stamp = () => `${(performance.now() - start).toFixed(0)} ms`;
    let frames = 0;
    map.on('render', () => { frames++; });
    map.on('error', (event) => console.error(`map error at ${stamp()}:`, String(event.error && event.error.message || event.error)));
    map.once('style.load', () => console.log(`style.load at ${stamp()}`));
    map.once('load', () => console.log(`load at ${stamp()}, ${frames} frames`));
    // With a second --arg, the run goes on after the first picture: a drag and
    // two notches of the wheel, as a user would make them, and a second picture.
    const [path, second] = __runner.args.split('\n');
    const save = (file, then) => setTimeout(() => {
        // The frame is shown when the animation frame ends; after that it can be saved.
        console.log(__runner.screenshot(file) ? `saved ${file}` : 'no frame to save');
        then();
    }, 500);
    const finish = () => { map.remove(); __runner.quit(0); };
    const tour = async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const from = map.getCenter(), zoom = map.getZoom();
        __runner.input('mouse', 'press', 500, 300, 0, 1);
        for (let i = 1; i <= 20; i++) { __runner.input('mouse', 'move', 500 - i * 12, 300 + i * 6, 0, 1); await sleep(16); }
        __runner.input('mouse', 'release', 260, 420, 0, 0);
        await sleep(600);
        for (let i = 0; i < 4; i++) { __runner.input('wheel', 400, 300, 120); await sleep(40); }
        map.once('idle', () => {
            const to = map.getCenter();
            console.log(`moved ${((to.lng - from.lng) * 1000).toFixed(2)}, ${((to.lat - from.lat) * 1000).toFixed(2)} (1/1000 degree), zoom ${zoom} -> ${map.getZoom().toFixed(2)}, idle at ${stamp()}, ${frames} frames`);
            // Only the words: Mapbox GL JS puts the access token into the link of "Improve this map".
            const overlay = JSON.parse(__runner.overlay());
            console.log(`logo ${overlay.logo.visible ? 'shown' : 'hidden'}; attribution: ${overlay.attribution.items.map((item) => item.text.trim()).filter(Boolean).join(' | ')}`);
            save(second, finish);
        });
    };
    map.once('idle', () => {
        console.log(`idle at ${stamp()}, ${frames} frames`);
        if (!path) return;
        save(path, second ? tour : finish);
    });
})();
