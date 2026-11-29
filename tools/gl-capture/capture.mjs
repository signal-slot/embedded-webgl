// Records the WebGL 2 call stream of a short Mapbox GL JS session in Chrome.
//
// Usage: MAPBOX_ACCESS_TOKEN=pk... node capture.mjs [--style <url>] [--name <name>] [--chrome <path>] [--gpu]
// Writes build/gl/<name>/{ops.ndjson, blobs.bin, snapshot-<n>.png, meta.json}.
// The token goes to the page and to Mapbox only; it is not written to any output.
// The stream holds tile-derived data, so it stays under build/ and is not committed.

import http from 'node:http';
import {readFileSync, writeFileSync, mkdirSync, openSync, writeSync, closeSync} from 'node:fs';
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
const token = process.env.MAPBOX_ACCESS_TOKEN;
if (!token) {
    console.error('MAPBOX_ACCESS_TOKEN is not set');
    process.exit(2);
}
const out = resolve(root, 'build/gl', name);
mkdirSync(out, {recursive: true});
const dist = resolve(root, 'third_party/mapbox-gl-js/npm/dist');
const WIDTH = 800, HEIGHT = 600;

const page = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="/mapbox-gl.css">
<style>html, body { margin: 0; } #map { width: ${WIDTH}px; height: ${HEIGHT}px; }</style>
</head><body>
<div id="map"></div>
<script src="/recorder.js"></script>
<script src="/mapbox-gl.js"></script>
<script>
mapboxgl.accessToken = ${JSON.stringify(token)};
window.map = new mapboxgl.Map({container: 'map', style: ${JSON.stringify(style)}, center: [139.767, 35.681], zoom: 14});
window.mapLoaded = new Promise((resolve) => map.once('load', resolve));
window.waitIdle = () => new Promise((resolve) => map.once('idle', resolve));
// Reads the drawing buffer right after a frame was painted, before the browser clears it.
window.snapshot = (index) => new Promise((resolve) => {
    map.once('render', () => {
        const url = map.getCanvas().toDataURL('image/png');
        __gl.mark('snapshot', index);
        resolve(url);
    });
    map.triggerRepaint();
});
</script>
</body></html>`;

const opsFile = openSync(resolve(out, 'ops.ndjson'), 'w');
const blobFile = openSync(resolve(out, 'blobs.bin'), 'w');
const files = {
    '/': [page, 'text/html'],
    '/recorder.js': [readFileSync(resolve(here, 'recorder.js')), 'text/javascript'],
    '/mapbox-gl.js': [readFileSync(resolve(dist, 'mapbox-gl.js')), 'text/javascript'],
    '/mapbox-gl.css': [readFileSync(resolve(dist, 'mapbox-gl.css')), 'text/css'],
};
let expected = 0;
const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'POST' && url.pathname === '/stream') {
        const parts = [];
        request.on('data', (c) => parts.push(c));
        request.on('end', () => {
            if (Number(url.searchParams.get('n')) !== expected++) throw new Error('stream chunk out of order');
            const body = Buffer.concat(parts);
            const jsonLength = body.readUInt32LE(0);
            writeSync(opsFile, body.subarray(8, 8 + jsonLength));
            writeSync(blobFile, body.subarray(8 + jsonLength));
            response.writeHead(200).end();
        });
        return;
    }
    const file = files[url.pathname];
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, {'content-type': file[1]}).end(file[0]);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const gpu = argv.includes('--gpu');
const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: gpu ? ['--ignore-gpu-blocklist', '--use-angle=gl-egl', '--enable-gpu'] : ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'],
});
const context = await browser.newContext({viewport: {width: WIDTH, height: HEIGHT}, deviceScaleFactor: 1, locale: 'ja-JP'});
const tab = await context.newPage();
const messages = [];
tab.on('console', (m) => messages.push(`${m.type()}: ${m.text()}`.slice(0, 300)));
tab.on('pageerror', (e) => messages.push(`pageerror: ${e.message}`.slice(0, 300)));
tab.setDefaultTimeout(120000);
const watchdog = setTimeout(() => {
    console.error('capture failed: watchdog timeout');
    for (const m of messages.slice(0, 30)) console.error('  ' + m);
    process.exit(1);
}, 240000);

const save = async (index) => {
    const url = await tab.evaluate((i) => snapshot(i), index);
    writeFileSync(resolve(out, `snapshot-${index}.png`), Buffer.from(url.split(',')[1], 'base64'));
};
const settle = () => tab.evaluate(() => Promise.race([waitIdle(), new Promise((r) => setTimeout(r, 20000))]));

await tab.goto(`http://127.0.0.1:${server.address().port}/`);
await tab.evaluate(() => mapLoaded);
await settle();
await save(0);
await tab.evaluate(() => { __gl.mark('camera', 'pitch'); map.jumpTo({zoom: 15.5, bearing: 30, pitch: 55}); });
await settle();
await save(1);
await tab.evaluate(() => { __gl.mark('resize', null); document.getElementById('map').style.width = '640px'; map.resize(); });
await settle();
await save(2);
await tab.evaluate(() => { __gl.mark('remove', null); map.remove(); });
const stats = await tab.evaluate(() => __gl.stop());
const renderer = await tab.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return {renderer: gl.getParameter(info.UNMASKED_RENDERER_WEBGL), version: gl.getParameter(gl.VERSION), extensions: gl.getSupportedExtensions()};
});
writeFileSync(resolve(out, 'meta.json'), JSON.stringify({style, width: WIDTH, height: HEIGHT, chrome: browser.version(), ...renderer, ...stats}, null, 1));
console.log(`${name}: ${stats.calls} calls, ${(stats.bytes / 1048576).toFixed(1)} MB of data, ${renderer.renderer}`);
for (const m of messages.filter((m) => /error/i.test(m)).slice(0, 10)) console.log('  ' + m);
clearTimeout(watchdog);
await browser.close();
server.close();
closeSync(opsFile);
closeSync(blobFile);
