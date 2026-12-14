// Starts a local HTTP server, runs ewgl-run against it and exits with its code.
// Usage: node run.mjs EWGL_RUN [ewgl-run arguments...]
// The server's base URL is passed to the scripts as __runner.args and is the page URL.
// "{base}" in an argument stands for that address: `--page {base}/pages/order.html`.
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {crc32, deflateSync, gzipSync} from 'node:zlib';
import {readFileSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [command, ...args] = process.argv.slice(2);
const bytes = Uint8Array.from({length: 256}, (v, i) => i);
let served = 0, unchanged = 0;

// Tiles for the maps with a raster source and terrain (tests/runtime/maplibre).
// An RGB PNG from a function of the pixel.
const png = (size, pixel) => {
    const rows = Buffer.alloc(size * (1 + size * 3));
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) rows.set(pixel(x, y), y * (1 + size * 3) + 1 + x * 3);
    }
    const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), out = Buffer.alloc(body.length + 8);
        out.writeUInt32BE(data.length, 0);
        body.copy(out, 4);
        out.writeUInt32BE(crc32(body), body.length + 4);
        return out;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
};
// Elevation as Terrain-RGB: a hill 2000 m high at (0, 0), about 0.1 degrees wide.
const hillHeight = 2000, hillWidth = 0.05;
const demTile = (z, tx, ty) => png(512, (x, y) => {
    const n = 2 ** z, lng = (tx + (x + 0.5) / 512) / n * 360 - 180;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + (y + 0.5) / 512) / n))) * 180 / Math.PI;
    const metres = hillHeight * Math.exp(-(lng * lng + lat * lat) / (2 * hillWidth * hillWidth));
    const value = Math.round((metres + 10000) * 10);
    return [value >> 16 & 255, value >> 8 & 255, value & 255];
});
const photoTile = readFileSync(resolve(here, 'files/tiles/quarters.jpg'));
let tilesServed = {photo: 0, dem: 0};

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
        case '/tiles/served': return send(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}, JSON.stringify(tilesServed));
        default: {
            const tile = /^\/tiles\/(photo|dem)\/(\d+)\/(\d+)\/(\d+)\.(jpg|png)$/.exec(url.pathname);
            if (tile) {
                tilesServed[tile[1]]++;
                if (tile[1] === 'photo') return send(200, {'Content-Type': 'image/jpeg'}, photoTile);
                return send(200, {'Content-Type': 'image/png'}, demTile(Number(tile[2]), Number(tile[3]), Number(tile[4])));
            }
            // The documents of the page tests (tests/page), as a web server sends them.
            // ?delay=MS answers late, ?charset=NAME names an encoding in the Content-Type, ?status=CODE answers with that status.
            if (url.pathname.startsWith('/pages/')) {
                const file = resolve(here, '../../page', `.${url.pathname.slice('/pages'.length)}`);
                if (!file.startsWith(resolve(here, '../../page')) || !existsSync(file)) return send(404, {'Content-Type': 'text/html'}, '<p>not found</p>');
                const types = {html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', png: 'image/png', css: 'text/css'};
                const charset = url.searchParams.get('charset');
                const type = (types[file.split('.').pop()] ?? 'application/octet-stream') + (charset ? `; charset=${charset}` : '');
                const answer = () => send(Number(url.searchParams.get('status') ?? 200), {'Content-Type': type, 'Cache-Control': 'no-store'}, readFileSync(file));
                const delay = Number(url.searchParams.get('delay') ?? 0);
                if (delay) setTimeout(answer, delay);
                else answer();
                return undefined;
            }
            if (url.pathname === '/to-page') return send(302, {Location: `/pages/${url.searchParams.get('name')}`});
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
    const child = spawn(command, ['--url', `${base}/page/index.html?q=1#frag`, '--arg', base, ...args.map((arg) => arg.replaceAll('{base}', base))], {stdio: 'inherit'});
    child.on('exit', (code, signal) => { server.closeAllConnections(); server.close(); process.exit(signal ? 1 : code); });
});
