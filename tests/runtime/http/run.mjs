// Starts a local HTTP server, runs mbgl-run against it and exits with its code.
// Usage: node run.mjs MBGL_RUN [mbgl-run arguments...]
// The server's base URL is passed to the scripts as __runner.args and is the page URL.
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {readFileSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [command, ...args] = process.argv.slice(2);
const bytes = Uint8Array.from({length: 256}, (v, i) => i);
let served = 0, unchanged = 0;

const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const chunks = [];
    request.on('data', (c) => chunks.push(c));
    request.on('end', () => {
        const send = (status, headers, body) => { response.writeHead(status, headers); response.end(body); };
        switch (url.pathname) {
        case '/json': return send(200, {'Content-Type': 'application/json', 'X-Test': 'a', 'Cache-Control': 'max-age=60'}, '{"hello":"世界","n":[1,2,3]}');
        case '/text': return send(200, {'Content-Type': 'text/plain; charset=utf-8'}, 'plain テキスト');
        case '/bytes': return send(200, {'Content-Type': 'application/octet-stream'}, bytes);
        case '/large': return send(200, {'Content-Type': 'application/octet-stream'}, Buffer.alloc(3 * 1024 * 1024, 0xAB));
        case '/gzip': return send(200, {'Content-Type': 'text/plain', 'Content-Encoding': 'gzip'}, gzipSync('compressed '.repeat(1000)));
        case '/echo': return send(200, {'Content-Type': 'application/json'}, JSON.stringify({method: request.method, url: request.url, headers: request.headers,
            body: Buffer.concat(chunks).toString('latin1')}));
        case '/status': return send(Number(url.searchParams.get('code')), {'Content-Type': 'text/plain'}, url.searchParams.get('code') === '204' ? undefined : 'status body');
        case '/redirect': return send(302, {Location: '/text'});
        case '/slow': setTimeout(() => send(200, {'Content-Type': 'text/plain'}, 'slow'), 3000); return undefined;
        case '/reset': request.socket.destroy(); return undefined;
        // For the tests of the store: every answer with a body has a new number.
        case '/cached': return send(200, {'Content-Type': 'application/json', 'Cache-Control': 'max-age=600'}, JSON.stringify({n: ++served}));
        // How often /revalidate answered that nothing had changed.
        case '/unchanged': return send(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}, JSON.stringify({n: unchanged}));
        case '/revalidate':
            if (request.headers['if-none-match'] === '"v1"') {
                unchanged++;
                return send(304, {ETag: '"v1"', 'Cache-Control': 'max-age=2'});
            }
            return send(200, {'Content-Type': 'application/json', ETag: '"v1"', 'Cache-Control': 'max-age=1'}, JSON.stringify({n: ++served}));
        default: {
            // Files for the map tests.
            const file = resolve(here, 'files', `.${url.pathname}`);
            if (file.startsWith(resolve(here, 'files')) && existsSync(file)) {
                return send(200, {'Content-Type': file.endsWith('.json') || file.endsWith('.geojson') ? 'application/json' : 'application/octet-stream'}, readFileSync(file));
            }
            return send(404, {'Content-Type': 'text/plain'}, 'not found');
        }
        }
    });
});
server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const child = spawn(command, ['--url', `${base}/page/index.html?q=1#frag`, '--arg', base, ...args], {stdio: 'inherit'});
    child.on('exit', (code, signal) => { server.closeAllConnections(); server.close(); process.exit(signal ? 1 : code); });
});
