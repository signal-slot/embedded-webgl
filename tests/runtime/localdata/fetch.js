'use strict';
// ewgl-run --local-data with a block of tests/runtime/localdata/files
// (CMakeLists.txt packs it with zephyr/map-quick/tools/mkpack.py).

const base = 'https://local-data.invalid/';

test('a file of the block is answered, with its type', async () => {
    const response = await fetch(`${base}style.json`);
    assertEqual([response.status, response.ok, response.headers.get('content-type')], [200, true, 'application/json']);
    assertEqual(await response.json(), {version: 8, name: 'local'});
});

test('binary bytes come back unchanged, also with a query', async () => {
    const bytes = new Uint8Array(await (await fetch(`${base}tiles/0/0/0.pbf?fresh=1`)).arrayBuffer());
    assertEqual(Array.from(bytes), [0x1a, 0x00, 0xff, 0x01, 0x74, 0x69, 0x6c, 0x65]);
});

test('an escaped path finds the file stored with the plain name', async () => {
    const response = await fetch(`${base}fonts/Noto%20Sans%20Regular/0-255.pbf`);
    assertEqual([response.status, response.headers.get('content-type')], [200, 'application/x-protobuf']);
    assertEqual(await response.text(), 'glyphs');
});

test('a file the block does not have goes to the network and fails there', async () => {
    let error = null;
    try {
        await fetch(`${base}tiles/1/0/0.pbf`);
    } catch (e) {
        error = e;
    }
    assert(error instanceof TypeError, String(error));
});

test('abort before the answer', async () => {
    const controller = new AbortController();
    const pending = fetch(`${base}style.json`, {signal: controller.signal});
    controller.abort();
    let error = null;
    try {
        await pending;
    } catch (e) {
        error = e;
    }
    assertEqual(error && error.name, 'AbortError');
});

test('a worker reads the block too', async () => {
    const source = `(${() => {
        fetch('https://local-data.invalid/style.json').then((r) => r.json()).then((style) => self.postMessage(style.name), (e) => self.postMessage(String(e)));
    }})();`;
    const worker = new Worker(URL.createObjectURL(new Blob([source], {type: 'text/javascript'})));
    const event = await new Promise((resolve) => worker.addEventListener('message', resolve, {once: true}));
    assertEqual(event.data, 'local');
    worker.terminate();
});
