// Runs a script written for ewgl-run (tools/perf/features.js) in Chrome, as
// the reference: the page gets the `__runner` the script uses (args, env,
// screenshot, quit).  Playwright comes from tools/gl-capture (npm install
// there); CHROME names the browser (default google-chrome-stable).
//
//   MAPBOX_ACCESS_TOKEN=... node tools/perf/chrome-run.mjs WIDTHxHEIGHT MAPBOX_GL_DIST_DIR SCRIPT.js [ARG...]
//
// The token reaches the page as a value, not in a file or a URL of this tool.
// Console lines are printed with URLs removed.
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const {chromium} = createRequire(resolve(here, '../gl-capture/package.json'))('playwright-core');
const [size, dist, script, ...args] = process.argv.slice(2);
const [width, height] = size.split('x').map(Number);
const files = {'/mapbox-gl.js': resolve(dist, 'mapbox-gl.js'), '/mapbox-gl.css': resolve(dist, 'mapbox-gl.css'), '/script.js': resolve(script)};
const page = '<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/mapbox-gl.css">'
    + '<style>html, body { margin: 0; height: 100%; overflow: hidden; } body > div { width: 100vw; height: 100vh; }</style></head>'
    + '<body><script src="/mapbox-gl.js"></script><script src="/script.js"></script></body></html>';
const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') return response.writeHead(200, {'Content-Type': 'text/html'}).end(page);
    if (files[path]) return response.writeHead(200, {'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript'}).end(readFileSync(files[path]));
    return response.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const browser = await chromium.launch({executablePath: process.env.CHROME || '/usr/bin/google-chrome-stable', headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=gl']});
const context = await browser.newContext({viewport: {width, height}, deviceScaleFactor: 1});
const tab = await context.newPage();
const clean = (text) => text.replace(/access_token=[^&\s"']+/g, 'access_token=...').replace(/https?:\/\/\S+/g, 'URL');
let done;
const finished = new Promise((r) => { done = r; });
await tab.exposeFunction('__quit', (code) => done(code));
await tab.exposeFunction('__shot', async (path) => { await tab.screenshot({path}); });
tab.on('console', (message) => console.log(`[${message.type()}] ${clean(message.text())}`));
tab.on('pageerror', (error) => console.log(`[pageerror] ${clean(error.message)}`));
await tab.addInitScript((host) => {
    window.__runner = {
        args: host.args.join('\n'), env: (name) => host.env[name], quit: (code) => window.__quit(code || 0),
        screenshot: (path) => { window.__shot(path); return true; }, mark() {}, memory: () => '{}', uptime: () => performance.now()
    };
}, {args, env: {MAPBOX_ACCESS_TOKEN: process.env.MAPBOX_ACCESS_TOKEN, MAPBOX_STYLE: process.env.MAPBOX_STYLE}});
await tab.goto(`http://127.0.0.1:${server.address().port}/`);
const code = await Promise.race([finished, new Promise((r) => setTimeout(() => r(124), 120000))]);
await browser.close();
server.close();
process.exit(code);
