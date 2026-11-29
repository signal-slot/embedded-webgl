// Measures C++ calls, buffer handling and worker messaging in V8, run in
// Node with the addon built from addon.cc.
//
// Usage: node [--jitless] lab.mjs ADDON.node calls|buffers|messaging

import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';

const require = createRequire(import.meta.url);
const addonPath = isMainThread ? resolve(process.argv[2]) : workerData.addonPath;
const {gl, loc, host} = require(addonPath);
const command = isMainThread ? process.argv[3] : workerData.command;

function calls() {
    const N = 3e6;
    const m = new Float32Array(16); m[0] = 1;
    const jsNop = function () {};
    const cases = [
        ['empty loop (baseline)', () => { for (let i = 0; i < N; i++) {} }],
        ['JS function call', () => { for (let i = 0; i < N; i++) jsNop(); }],
        ['gl.nop()', () => { for (let i = 0; i < N; i++) gl.nop(); }],
        ['gl.ints(i, 2, gl.TRIANGLES)', () => { for (let i = 0; i < N; i++) gl.ints(i, 2, gl.TRIANGLES); }],
        ['gl.floats(0.1, 0.2, 0.3, 1)', () => { for (let i = 0; i < N; i++) gl.floats(0.1, 0.2, 0.3, 1); }],
        ['gl.uniform1f(loc, 0.5)', () => { for (let i = 0; i < N; i++) gl.uniform1f(loc, 0.5); }],
        ['gl.uniformMatrix4fv(loc, false, m)', () => { for (let i = 0; i < N; i++) gl.uniformMatrix4fv(loc, false, m); }],
        ['gl.getUniformLocation(p, "u_matrix")', () => { for (let i = 0; i < N; i++) gl.getUniformLocation(loc, 'u_matrix'); }],
    ];
    let baseline = 0;
    for (const [name, run] of cases) {
        let best = Infinity;
        for (let round = 0; round < 5; round++) {
            const t = performance.now();
            run();
            best = Math.min(best, performance.now() - t);
        }
        const ns = best * 1e6 / N;
        if (!baseline) baseline = ns;
        console.log('  ' + name.padEnd(40) + ns.toFixed(1).padStart(7) + ' ns/iteration' +
            (ns === baseline ? '' : '   (' + (ns - baseline).toFixed(1) + ' ns over baseline)'));
    }
}

const check = (what, ok) => console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);

function buffers() {
    console.log('semantics');
    const ext = host.adoptExternal(16);
    check('host memory is exposed without a copy (content written by the host is visible)', new Uint8Array(ext)[5] === 7);
    const own = new Float32Array(8);
    const view = own.subarray(4, 8);
    check('native pointer of a subarray = buffer pointer + 16', host.dataPointer(view) === host.dataPointer(own.buffer) + 16);

    for (const [label, make] of [['host-allocated', () => host.adoptExternal(4096)], ['JS-allocated', () => new ArrayBuffer(4096)]]) {
        const buffer = make();
        new Uint8Array(buffer)[100] = 42;
        const before = host.dataPointer(buffer);
        const sent = host.send(buffer);
        const got = host.receive();
        check(`${label} buffer: detached on send (byteLength ${buffer.byteLength}, detached ${buffer.detached})`,
            sent && buffer.byteLength === 0 && buffer.detached === true);
        check(`${label} buffer: received at the same address, content intact (0 copies)`,
            host.dataPointer(got) === before && new Uint8Array(got)[100] === 42);
    }

    console.log('moving 12,419 buffers / 112.5 MB out of an isolate and back in (best of 5)');
    const COUNT = 12419;
    const sizes = Array.from({length: COUNT}, (_, i) => { const r = i % 20; return r < 16 ? 1024 : r < 19 ? 16 * 1024 : 119 * 1024; });
    const strategies = [
        ['clone: structuredClone (1 copy)', (n) => { const b = new ArrayBuffer(n); new Uint8Array(b).fill(7); return b; }, (b) => structuredClone(b)],
        ['move a JS-allocated buffer (0 copies)', (n) => { const b = new ArrayBuffer(n); new Uint8Array(b).fill(7); return b; }, (b) => (host.send(b), host.receive())],
        ['move a host-allocated buffer (0 copies)', (n) => host.adoptExternal(n), (b) => (host.send(b), host.receive())],
    ];
    for (const [name, make, move] of strategies) {
        let best = Infinity, valid = true;
        for (let round = 0; round < 5; round++) {
            const made = sizes.map(make);
            const t = performance.now();
            for (let i = 0; i < COUNT; i++) {
                const received = move(made[i]);
                valid = valid && new Uint8Array(received)[received.byteLength - 1] === 7;
            }
            best = Math.min(best, performance.now() - t);
        }
        console.log(`  ${name.padEnd(50)} ${best.toFixed(1).padStart(7)} ms  (${(best * 1000 / COUNT).toFixed(2)} us/buffer)${valid ? '' : '  CONTENT MISMATCH'}`);
    }
}

function messagingMain() {
    const worker = new Worker(new URL(import.meta.url), {workerData: {addonPath, command: 'messaging'}});
    const order = [];
    setTimeout(() => order.push('timeout 0'), 0);
    Promise.resolve().then(() => order.push('microtask'));
    order.push('sync');
    const PINGS = 20000, TILES = 1380;
    let n = 0, t0 = 0, pingMs = 0, bytes = 0, ok = true;
    worker.on('message', (data) => {
        if (data.kind === 'ready') {
            t0 = performance.now();
            worker.postMessage({kind: 'ping', n: 0});
        } else if (data.kind === 'ping') {
            if (++n < PINGS) return worker.postMessage({kind: 'ping', n});
            pingMs = performance.now() - t0;
            n = 0; t0 = performance.now();
            for (let i = 0; i < TILES; i++) worker.postMessage({kind: 'tile', id: i});
        } else {
            for (const b of data.buffers) { bytes += b.byteLength; ok = ok && new Uint8Array(b)[0] < 9; }
            if (++n === TILES) {
                const tileMs = performance.now() - t0;
                console.log(`  event order: ${order.join(' -> ')}`);
                console.log(`  ${PINGS} round trips: ${pingMs.toFixed(0)} ms (${(pingMs * 1000 / PINGS).toFixed(1)} us each)`);
                console.log(`  ${TILES} replies carrying ${TILES * 9} buffers / ${(bytes / 1048576).toFixed(1)} MB: ${tileMs.toFixed(0)} ms ` +
                    `(${(tileMs * 1000 / TILES).toFixed(1)} us per reply), content ${ok ? 'intact' : 'CORRUPT'}`);
                worker.terminate();
            }
        }
    });
}

function messagingWorker() {
    parentPort.on('message', (data) => {
        if (data.kind === 'ping') return parentPort.postMessage(data);
        const out = [];
        for (let i = 0; i < 9; i++) { const a = new Uint8Array(9 * 1024); a[0] = i; out.push(a.buffer); }
        parentPort.postMessage({kind: 'tile', id: data.id, layers: {road: {count: 3}, label: [1, 2, 3]}, buffers: out}, out);
    });
    parentPort.postMessage({kind: 'ready'});
}

if (command === 'calls') calls();
else if (command === 'buffers') buffers();
else if (command === 'messaging') isMainThread ? messagingMain() : messagingWorker();
else console.error('usage: node lab.mjs ADDON.node calls|buffers|messaging');
