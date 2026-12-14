// Gives a page in Qt WebEngine the `__runner` object that scripts written for
// ewgl-run use (tools/perf/tour.js), so that the same script measures both.
// The host program (main.cpp) defines __host = {env, args, start} before this
// runs and acts on the console messages that begin with "__".
(function () {
    'use strict';
    const host = window.__host;
    const rows = []; // [start_ms, script_ms, mark]
    let frame = null;
    // The time spent in the animation frame callbacks of one frame, as ewgl-run records it.
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => raf((time) => {
        if (!frame || frame.time !== time) {
            frame = {time, row: [performance.now(), 0, '']};
            rows.push(frame.row);
        }
        const before = performance.now();
        try { callback(time); } finally { frame.row[1] += performance.now() - before; }
    });
    window.__runner = {
        args: host.args.join('\n'),
        env: (name) => host.env[name],
        quit: (code) => console.log(`__quit ${code || 0}`),
        mark: (label) => rows.push([performance.now(), 0, String(label).replace(/,/g, '')]),
        screenshot: (path) => { console.log(`__screenshot ${path}`); return true; },
        // The host measures the whole process tree and prints it; nothing useful can be returned here.
        memory: () => { console.log('__memory'); return '(see the host line that follows)'; },
        uptime: () => Date.now() - host.start,
        input() {}, overlay: () => '{}',
        _csv: () => 'start_ms,script_ms,present_ms,mark\n' + rows.map((r) => (r[2] ? `${r[0].toFixed(3)},,,${r[2]}` : `${r[0].toFixed(3)},${r[1].toFixed(3)},,`)).join('\n') + '\n'
    };
})();
