'use strict';

// A worker from source text, the way the Mapbox GL JS bundle makes its own.
const spawn = (source, options) => new Worker(URL.createObjectURL(new Blob([`(${source})();`], {type: 'text/javascript'})), options);
const next = (worker, type = 'message') => new Promise((resolve) => worker.addEventListener(type, resolve, {once: true}));

test('a worker runs on another thread and answers', async () => {
    const worker = spawn(() => {
        self.addEventListener('message', (e) => self.postMessage({echo: e.data, isWorker: self instanceof WorkerGlobalScope, hasWindow: typeof window, name: self.name, href: self.location.href.slice(0, 5)}));
    }, {name: 'echo', type: 'module'});
    worker.postMessage({n: 1, text: 'こんにちは'}); // posted before the script has loaded
    const event = await next(worker);
    assert(event instanceof MessageEvent && event.target === worker, 'MessageEvent');
    assertEqual(event.data, {echo: {n: 1, text: 'こんにちは'}, isWorker: true, hasWindow: 'undefined', name: 'echo', href: 'blob:'});
    worker.terminate();
});

test('messages keep their order in both directions', async () => {
    const worker = spawn(() => { self.onmessage = (e) => self.postMessage(e.data * 2); });
    const received = [];
    const done = new Promise((resolve) => { worker.onmessage = (e) => { received.push(e.data); if (received.length === 100) resolve(); }; });
    for (let i = 0; i < 100; i++) worker.postMessage(i);
    await done;
    assertEqual(received, Array.from({length: 100}, (v, i) => i * 2));
    worker.terminate();
});

test('an ArrayBuffer is transferred there and back without a copy of its contents', async () => {
    const worker = spawn(() => {
        self.onmessage = (e) => {
            const view = new Float32Array(e.data.buffer);
            for (let i = 0; i < view.length; i++) view[i] *= 2;
            self.postMessage({buffer: e.data.buffer, length: view.length}, [e.data.buffer]);
        };
    });
    const data = new Float32Array(1024 * 1024).fill(1.5), buffer = data.buffer;
    worker.postMessage({buffer}, [buffer]);
    assertEqual([buffer.byteLength, data.length], [0, 0], 'detached on the sending side at once');
    const event = await next(worker);
    const back = new Float32Array(event.data.buffer);
    assertEqual([event.data.length, back.length, back[0], back[back.length - 1]], [1024 * 1024, 1024 * 1024, 3, 3]);
    worker.terminate();
});

test('typed arrays, Map, Set, Date and errors cross the boundary', async () => {
    const worker = spawn(() => {
        self.onmessage = (e) => {
            const d = e.data;
            self.postMessage({types: [d.u8 instanceof Uint8Array, d.map instanceof Map, d.set instanceof Set, d.date instanceof Date, d.err instanceof TypeError],
                sum: d.u8.reduce((a, b) => a + b, 0), map: [...d.map], error: new RangeError('from worker')});
        };
    });
    worker.postMessage({u8: new Uint8Array([1, 2, 3]), map: new Map([['k', 1]]), set: new Set([1]), date: new Date(0), err: new TypeError('x')});
    const {data} = await next(worker);
    assertEqual([data.types, data.sum, data.map], [[true, true, true, true, true], 6, [['k', 1]]]);
    assert(data.error instanceof RangeError && data.error.message === 'from worker', 'Error');
    worker.terminate();
});

test('a value that cannot be cloned throws on the sending side', async () => {
    const worker = spawn(() => {});
    let error;
    try { worker.postMessage({f() {}}); } catch (e) { error = e; }
    assert(error instanceof DOMException && error.name === 'DataCloneError', String(error));
    worker.terminate();
});

test('a worker has timers, fetch and WebAssembly of its own', async () => {
    const worker = spawn(() => {
        self.onmessage = async (e) => {
            const started = performance.now();
            await new Promise((resolve) => setTimeout(resolve, 20));
            const text = await (await fetch(e.data.url)).text();
            const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100, 100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11]);
            const {instance} = await WebAssembly.instantiate(wasm);
            self.postMessage({waited: performance.now() - started >= 19, text, sum: instance.exports.add(20, 22), constant: WebGL2RenderingContext.LINEAR});
        };
    });
    worker.postMessage({url: 'data:text/plain,from%20a%20data%20URL'});
    const {data} = await next(worker);
    assertEqual(data, {waited: true, text: 'from a data URL', sum: 42, constant: 9729});
    worker.terminate();
});

test('two workers run at the same time', async () => {
    const busy = () => {
        self.onmessage = () => { const end = performance.now() + 150; while (performance.now() < end); self.postMessage('done'); };
        self.postMessage('loaded');
    };
    const a = spawn(busy), b = spawn(busy);
    await Promise.all([next(a), next(b)]); // both scripts have loaded, however busy the machine is
    const started = performance.now();
    a.postMessage(0);
    b.postMessage(0);
    await Promise.all([next(a), next(b)]);
    const elapsed = performance.now() - started;
    assert(elapsed < 280, `two 150 ms tasks took ${elapsed.toFixed(0)} ms: not parallel`);
    a.terminate();
    b.terminate();
});

test('the main thread stays responsive while a worker is busy', async () => {
    const worker = spawn(() => { self.onmessage = () => { const end = performance.now() + 200; while (performance.now() < end); self.postMessage('done'); }; });
    await sleep(100);
    worker.postMessage(0);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    await next(worker);
    clearInterval(timer);
    assert(ticks >= 10, `only ${ticks} timer ticks in 200 ms`);
    worker.terminate();
});

test('an uncaught error in a worker becomes an error event', async () => {
    const worker = spawn(() => { self.onmessage = () => { throw new TypeError('worker failure'); }; });
    worker.postMessage(0);
    // preventDefault() marks the error as handled, so it is not also printed.
    const event = await new Promise((resolve) => worker.addEventListener('error', (e) => { e.preventDefault(); resolve(e); }, {once: true}));
    assert(event instanceof ErrorEvent && /TypeError: worker failure/.test(event.message), event.message);
    worker.terminate();
});

test('terminate() stops a worker in the middle of a loop, and later messages are dropped', async () => {
    const worker = spawn(() => { self.onmessage = () => { self.postMessage('started'); for (;;); }; });
    worker.postMessage(0);
    await sleep(150);
    const started = performance.now();
    worker.terminate();
    assert(performance.now() - started < 1000, 'terminate() did not return promptly');
    worker.postMessage(1);
    worker.terminate();
    await sleep(50);
});

test('a worker script that does not exist reports an error', async () => {
    const worker = new Worker('blob:http://localhost/does-not-exist');
    const event = await next(worker, 'error');
    assert(/Failed to load worker script/.test(event.message), event.message);
    worker.terminate();
});

test('close() ends the worker from inside', async () => {
    const worker = spawn(() => { self.onmessage = (e) => { if (e.data === 'bye') { self.postMessage('closing'); self.close(); } else self.postMessage('alive'); }; });
    worker.postMessage('bye');
    assertEqual((await next(worker)).data, 'closing');
    await sleep(50);
    let answered = false;
    worker.onmessage = () => { answered = true; };
    worker.postMessage('hello');
    await sleep(100);
    assertEqual(answered, false);
});

test('a buffer made in a worker outlives the worker', async () => {
    const worker = spawn(() => { self.onmessage = () => { const b = new Uint8Array(1 << 20).fill(7).buffer; self.postMessage(b, [b]); }; });
    worker.postMessage(0);
    const buffer = (await next(worker)).data;
    worker.terminate();
    await sleep(50);
    const view = new Uint8Array(buffer);
    assertEqual([view.length, view[0], view[view.length - 1]], [1 << 20, 7, 7]);
    globalThis.keptFromWorker = buffer; // still alive when the runtime shuts down
});

// A blob: URL can be read in every scope of the window, as in a browser: a
// page may hand Mapbox GL JS a GeoJSON source as a blob: URL, and the library
// fetches it in a worker.
test('a worker reads blob: URLs the window made, by fetch and by import()', async () => {
    const text = URL.createObjectURL(new Blob(['from the window'], {type: 'text/plain'}));
    const module = URL.createObjectURL(new Blob(['export default 42;'], {type: 'text/javascript'}));
    for (const type of ['classic', 'module']) {
        const worker = spawn(() => {
            self.onmessage = async (e) => {
                const response = await fetch(e.data.text);
                const imported = await import(e.data.module);
                self.postMessage({text: await response.text(), type: response.headers.get('content-type'), value: imported.default});
            };
        }, {type});
        worker.postMessage({text, module});
        assertEqual((await next(worker)).data, {text: 'from the window', type: 'text/plain', value: 42}, type);
        worker.terminate();
    }
    URL.revokeObjectURL(text);
    URL.revokeObjectURL(module);
});

test('the window reads a blob: URL a worker made, until the worker ends', async () => {
    const worker = spawn(() => { self.onmessage = () => self.postMessage(URL.createObjectURL(new Blob([new Uint8Array([1, 2, 3])]))); });
    worker.postMessage(0);
    const url = (await next(worker)).data;
    assertEqual([...new Uint8Array(await (await fetch(url)).arrayBuffer())], [1, 2, 3]);
    worker.terminate();
    await sleep(100);
    let failed = false;
    await fetch(url).catch(() => { failed = true; });
    assert(failed, 'gone with the worker that made it');
});

test('a blob: URL revoked in the window cannot be read in a worker', async () => {
    const url = URL.createObjectURL(new Blob(['soon gone']));
    URL.revokeObjectURL(url);
    const worker = spawn(() => { self.onmessage = (e) => fetch(e.data).then(() => self.postMessage('read'), () => self.postMessage('failed')); });
    worker.postMessage(url);
    assertEqual((await next(worker)).data, 'failed');
    worker.terminate();
});

test('what is read from a blob: URL is a copy: changing it does not change the blob', async () => {
    const url = URL.createObjectURL(new Blob([new Uint8Array([5, 6])]));
    const first = new Uint8Array(await (await fetch(url)).arrayBuffer());
    first[0] = 9;
    assertEqual([...new Uint8Array(await (await fetch(url)).arrayBuffer())], [5, 6]);
    URL.revokeObjectURL(url);
});

test('a Blob posted to a worker arrives as a Blob, and one comes back', async () => {
    const worker = spawn(() => {
        self.onmessage = async (e) => {
            const blob = e.data.blob;
            self.postMessage({isBlob: blob instanceof Blob, type: blob.type, text: await blob.text(), back: new Blob([`${blob.size} bytes`], {type: 'text/x-size'})});
        };
    });
    worker.postMessage({blob: new Blob(['from the window'], {type: 'text/plain'})});
    const {data} = await next(worker);
    assertEqual([data.isBlob, data.type, data.text], [true, 'text/plain', 'from the window']);
    assertEqual([data.back instanceof Blob, data.back.type, await data.back.text()], [true, 'text/x-size', '15 bytes']);
    worker.terminate();
});
