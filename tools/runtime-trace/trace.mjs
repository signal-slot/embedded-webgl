// Drives a real Chrome through a scripted map session and records which Web
// APIs the unmodified Mapbox GL JS bundle calls, per phase and per thread.
//
// Usage: MAPBOX_ACCESS_TOKEN=pk... node trace.mjs [--style <style url>] [--name <output name>]
//                                                 [--chrome <path>] [--headed] [--out <dir>]
// The token is passed to the page and to Mapbox only; it is never written to
// the output (URLs are recorded without query secrets).

import http from 'node:http';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const argv = process.argv.slice(2);
const option = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
};
const style = option('--style', 'mapbox://styles/mapbox/streets-v12');
const name = option('--name', 'streets-v12');
const chrome = option('--chrome', '/usr/bin/google-chrome-stable');
const outDir = resolve(option('--out', resolve(root, 'docs/research/data')));
const headed = argv.includes('--headed');
const token = process.env.MAPBOX_ACCESS_TOKEN;
if (!token) {
    console.error('MAPBOX_ACCESS_TOKEN is not set');
    process.exit(2);
}

const dist = resolve(root, 'third_party/mapbox-gl-js/npm/dist');
const WIDTH = 800, HEIGHT = 600;

const page = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="/mapbox-gl.css">
<style>html, body { margin: 0; } #map { width: ${WIDTH}px; height: ${HEIGHT}px; }</style>
</head><body>
<div id="map"></div>
<script src="/instrument.js"></script>
<script src="/mapbox-gl.js"></script>
<script>
__trace.setPhase('init');
mapboxgl.accessToken = ${JSON.stringify(token)};
window.mapErrors = [];
window.map = new mapboxgl.Map({
    container: 'map',
    style: ${JSON.stringify(style)},
    center: [139.767, 35.681],
    zoom: 14
});
map.on('error', (e) => mapErrors.push(String(e.error && e.error.message || e.error)));
window.mapLoaded = new Promise((resolve) => map.once('load', resolve));
window.waitIdle = () => new Promise((resolve) => map.once('idle', resolve));
</script>
</body></html>`;

const files = {
    '/': [page, 'text/html'],
    '/instrument.js': [readFileSync(resolve(here, 'instrument.js')), 'text/javascript'],
    '/mapbox-gl.js': [readFileSync(resolve(dist, 'mapbox-gl.js')), 'text/javascript'],
    '/mapbox-gl.css': [readFileSync(resolve(dist, 'mapbox-gl.css')), 'text/css'],
};
const server = http.createServer((request, response) => {
    const file = files[request.url.split('?')[0]];
    if (!file) {
        response.writeHead(404).end();
        return;
    }
    response.writeHead(200, {'content-type': file[1]}).end(file[0]);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
    executablePath: chrome,
    headless: !headed,
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});
const context = await browser.newContext({viewport: {width: WIDTH, height: HEIGHT}, deviceScaleFactor: 1, locale: 'ja-JP'});
const tab = await context.newPage();
const consoleMessages = [];
tab.on('console', (m) => consoleMessages.push(`${m.type()}: ${m.text()}`.slice(0, 300)));
tab.on('pageerror', (e) => consoleMessages.push(`pageerror: ${e.message}`.slice(0, 300)));

// Fail loudly instead of hanging when the map never loads or goes idle.
const fail = async (reason) => {
    console.error(`trace failed: ${reason}`);
    for (const m of consoleMessages.slice(0, 40)) console.error(`  ${m}`);
    await browser.close().catch(() => {});
    server.close();
    process.exit(1);
};
const watchdog = setTimeout(() => fail('watchdog timeout (240 s)'), 240000);
tab.setDefaultTimeout(60000);

const setPhase = (phase) => tab.evaluate((p) => __trace.setPhase(p), phase);
const idle = () => tab.evaluate(() => (map.loaded() && !map.isMoving() ? Promise.resolve() : waitIdle()));
const settle = async () => {
    await tab.evaluate(() => Promise.race([waitIdle(), new Promise((r) => setTimeout(r, 15000))]));
    await tab.waitForTimeout(300);
};

const timeline = [];
const mark = (phase) => timeline.push({phase, at: Date.now()});

mark('init');
await tab.goto(origin + '/');
const loaded = await tab.evaluate(() => Promise.race([
    mapLoaded.then(() => true),
    new Promise((r) => setTimeout(() => r(false), 60000)),
])).catch((e) => fail(`page error before load: ${e.message}`));
if (!loaded) await fail('map did not fire "load" within 60 s');
// 'init' ends at the load event; tiles may still be arriving.
mark('idle');
await setPhase('idle');
await settle();

mark('pan');
await setPhase('pan');
await tab.mouse.move(400, 300);
await tab.mouse.down();
for (let i = 1; i <= 20; i++) await tab.mouse.move(400 - i * 12, 300 - i * 6);
await tab.mouse.up();
await settle();

mark('zoom');
await setPhase('zoom');
for (let i = 0; i < 6; i++) {
    await tab.mouse.wheel(0, -200);
    await tab.waitForTimeout(80);
}
await settle();
await tab.mouse.dblclick(300, 250);
await settle();

mark('rotate');
await setPhase('rotate');
await tab.mouse.move(400, 300);
await tab.mouse.down({button: 'right'});
for (let i = 1; i <= 15; i++) await tab.mouse.move(400 + i * 10, 300 - i * 8);
await tab.mouse.up({button: 'right'});
await settle();

mark('keyboard');
await setPhase('keyboard');
await tab.locator('#map canvas').first().focus();
for (const key of ['ArrowLeft', 'ArrowUp', 'Equal', 'Minus']) {
    await tab.keyboard.press(key);
    await tab.waitForTimeout(150);
}
await settle();

mark('resize');
await setPhase('resize');
await tab.evaluate(() => {
    document.getElementById('map').style.width = '640px';
    document.getElementById('map').style.height = '480px';
    map.resize();
});
await settle();

mark('methods');
await setPhase('methods');
await tab.evaluate(() => {
    map.jumpTo({center: [135.5, 34.7], zoom: 11});
    map.queryRenderedFeatures([320, 240]);
    map.project([135.5, 34.7]);
});
await settle();

const info = await tab.evaluate(() => {
    __trace.pause();
    try {
        return inspect();
    } finally {
        __trace.resume();
    }
    function inspect() {
    const gl = map.painter.context.gl;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return {
        mapboxVersion: mapboxgl.version,
        userAgent: navigator.userAgent,
        glVersion: gl.getParameter(gl.VERSION),
        glRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        contextAttributes: gl.getContextAttributes(),
        errors: mapErrors,
        styleName: map.getStyle().name,
        layers: map.getStyle().layers.length,
        sources: Object.values(map.getStyle().sources).map((s) => s.type),
    };
    }
});

// map.remove() terminates the workers, so gather their counts first; the
// page keeps the last report of each worker for the final collect().
await tab.evaluate(() => __trace.collect());

mark('remove');
await setPhase('remove');
await tab.evaluate(() => map.remove());
await tab.waitForTimeout(500);
mark('end');

const reports = await tab.evaluate(() => __trace.collect());
clearTimeout(watchdog);
await browser.close();
server.close();

// ---------------------------------------------------------------------------

const PHASES = ['script', 'init', 'idle', 'pan', 'zoom', 'rotate', 'keyboard', 'resize', 'methods', 'remove'];
const table = new Map(); // "thread\tapi" -> {phase: count}
const stats = [];
for (const report of reports) {
    const thread = report.id === 'main' ? 'main' : 'worker';
    for (const [key, count] of Object.entries(report.counts)) {
        const [phase, api] = key.split('\t');
        // The tracer's own phase/report channel, not Mapbox GL JS.
        if (/^(new )?BroadcastChannel\b/.test(api)) continue;
        const row = table.get(`${thread}\t${api}`) ?? {};
        row[phase] = (row[phase] ?? 0) + count;
        table.set(`${thread}\t${api}`, row);
    }
    for (const [key, value] of Object.entries(report.stats)) {
        const [phase, stat] = key.split('\t');
        stats.push({thread: report.id, phase, stat, value});
    }
}

const csvCell = (v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const lines = [['thread', 'api', ...PHASES, 'total'].join(',')];
for (const key of [...table.keys()].sort()) {
    const [thread, api] = key.split('\t');
    const row = table.get(key);
    const total = Object.values(row).reduce((a, b) => a + b, 0);
    lines.push([thread, api, ...PHASES.map((p) => row[p] ?? 0), total].map(csvCell).join(','));
}
mkdirSync(outDir, {recursive: true});
writeFileSync(resolve(outDir, `runtime-trace-${name}.csv`), lines.join('\n') + '\n');
writeFileSync(resolve(outDir, `runtime-trace-${name}.json`), JSON.stringify({
    style,
    viewport: {width: WIDTH, height: HEIGHT, deviceScaleFactor: 1},
    info,
    workers: reports.length - 1,
    phaseDurationsMs: Object.fromEntries(timeline.slice(0, -1).map((t, i) => [t.phase, timeline[i + 1].at - t.at])),
    stats,
    console: consoleMessages.slice(0, 50),
}, null, 2) + '\n');

console.log(`${name}: ${table.size} distinct (thread, api) entries from ${reports.length} reports (${reports.length - 1} workers)`);
console.log(`  gl: ${info.glVersion} / ${info.glRenderer}`);
console.log(`  style: ${info.styleName}, ${info.layers} layers; map errors: ${info.errors.length}; console messages: ${consoleMessages.length}`);
