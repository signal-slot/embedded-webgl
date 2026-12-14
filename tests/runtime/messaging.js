'use strict';

test('structuredClone copies what the algorithm covers', () => {
    const date = new Date(86400000), buffer = new Uint8Array([1, 2, 3]).buffer;
    const source = {n: 1, s: 'テキスト', b: true, u: undefined, z: null, big: 10n, nan: NaN, neg: -0, date, re: /a+/gi,
        map: new Map([[1, {a: 1}]]), set: new Set(['x']), arr: [1, , 3], f32: new Float32Array([1.5, 2.5]), view: new Uint8Array(buffer, 1, 2),
        err: new RangeError('boom'), nested: {deep: {deeper: [new Uint16Array([65535])]}}};
    source.self = source;
    const copy = structuredClone(source);
    assert(copy !== source && copy.self === copy, 'cycles are kept');
    assertEqual([copy.n, copy.s, copy.b, 'u' in copy, copy.z, copy.big === 10n, Number.isNaN(copy.nan), Object.is(copy.neg, -0)], [1, 'テキスト', true, true, null, true, true, true]);
    assert(copy.date instanceof Date && copy.date.getTime() === 86400000 && copy.date !== date, 'Date');
    assertEqual([copy.re.source, copy.re.flags, copy.map.get(1), [...copy.set], copy.arr.length, 1 in copy.arr], ['a+', 'gi', {a: 1}, ['x'], 3, false]);
    assert(copy.f32 instanceof Float32Array && copy.f32[1] === 2.5 && copy.f32.buffer !== source.f32.buffer, 'typed array');
    assertEqual([copy.view.byteOffset, copy.view.length, copy.view[0], copy.view.buffer.byteLength], [1, 2, 2, 3]);
    assert(copy.err instanceof RangeError && copy.err.message === 'boom', 'Error');
    assertEqual(copy.nested.deep.deeper[0][0], 65535);
});

test('two views of one buffer still share it after cloning', () => {
    const buffer = new ArrayBuffer(8);
    const copy = structuredClone({a: new Uint8Array(buffer, 0, 4), b: new Uint32Array(buffer, 4, 1)});
    assert(copy.a.buffer === copy.b.buffer, 'shared buffer');
    copy.b[0] = 0x01020304;
    assertEqual(new Uint8Array(copy.a.buffer)[4], 4);
});

test('transfer moves an ArrayBuffer and detaches the original', () => {
    const data = new Float32Array([1, 2, 3, 4]), buffer = data.buffer;
    const copy = structuredClone({data}, {transfer: [buffer]});
    assertEqual([buffer.byteLength, data.length, data.byteLength], [0, 0, 0], 'the original is detached');
    assertEqual([Array.from(copy.data), copy.data.buffer.byteLength], [[1, 2, 3, 4], 16]);
    assertEqual(structuredClone(new ArrayBuffer(4), {transfer: []}).byteLength, 4);
});

test('what cannot be cloned or transferred throws DataCloneError', () => {
    const detached = new ArrayBuffer(1);
    structuredClone(detached, {transfer: [detached]});
    const buffer = new ArrayBuffer(1);
    for (const attempt of [() => structuredClone(() => {}), () => structuredClone({f() {}}), () => structuredClone(Symbol('s')),
        () => structuredClone(1, {transfer: [{}]}), () => structuredClone(1, {transfer: [detached]}), () => structuredClone(1, {transfer: [buffer, buffer]})]) {
        let error;
        try { attempt(); } catch (e) { error = e; }
        assert(error instanceof DOMException && error.name === 'DataCloneError', `${attempt}: ${error}`);
    }
    assertEqual(buffer.byteLength, 1, 'a failed call transfers nothing');
});

test('class instances arrive as plain objects, as the algorithm says', () => {
    class Point { constructor() { this.x = 1; } get length() { return 1; } }
    const copy = structuredClone(new Point());
    assertEqual([copy.x, copy instanceof Point, Object.getPrototypeOf(copy) === Object.prototype], [1, false, true]);
});

test('MessageChannel delivers in order, after the current task', async () => {
    const {port1, port2} = new MessageChannel(), seen = [];
    port2.onmessage = (e) => seen.push([e.data, e instanceof MessageEvent, e.target === port2]);
    const payload = {n: 1};
    port1.postMessage(payload);
    payload.n = 2; // the copy was taken when it was posted
    port1.postMessage('second');
    seen.push('sync');
    await sleep(20);
    assertEqual(seen, ['sync', [{n: 1}, true, true], ['second', true, true]]);
});

test('addEventListener needs start(); close() stops delivery', async () => {
    const {port1, port2} = new MessageChannel(), seen = [];
    port2.addEventListener('message', (e) => seen.push(e.data));
    port1.postMessage(1);
    await sleep(20);
    assertEqual(seen, []);
    port2.start();
    await sleep(20);
    assertEqual(seen, [1]);
    port2.close();
    port1.postMessage(2);
    await sleep(20);
    assertEqual(seen, [1]);
});

test('a channel posted to itself keeps pace with zero-delay timers', async () => {
    // src/util/throttled_invoker.ts yields this way between worker tasks.
    const channel = new MessageChannel();
    let count = 0;
    const started = performance.now();
    await new Promise((resolve) => {
        channel.port2.onmessage = () => { if (++count === 200) resolve(); else channel.port1.postMessage(0); };
        channel.port1.postMessage(0);
    });
    const elapsed = performance.now() - started;
    assert(elapsed < 1000, `200 round trips took ${elapsed.toFixed(0)} ms`);
});

test('a Blob is cloned as a Blob, with its bytes and its type', async () => {
    const blob = new Blob(['héllo ', new Uint8Array([1, 2, 3])], {type: 'Text/Plain'});
    const {copy, list} = structuredClone({copy: blob, list: [blob.slice(0, 1)]});
    assert(copy instanceof Blob && copy !== blob, 'a Blob, and another one');
    assertEqual([copy.size, copy.type, [...new Uint8Array(await copy.arrayBuffer())]], [blob.size, 'text/plain', [...new Uint8Array(await blob.arrayBuffer())]]);
    assertEqual([list[0] instanceof Blob, await list[0].text(), list[0].type], [true, 'h', '']);
    // The copy is a full Blob: it can be sliced and put into a new one.
    assertEqual(await new Blob([copy.slice(0, 1), 'i']).text(), 'hi');
    // A class that extends Blob keeps working; its instances arrive as Blobs.
    class Named extends Blob { constructor(parts, name) { super(parts); this.name = name; } }
    const named = new Named(['x'], 'n');
    assertEqual([named instanceof Named, named.name, named.size], [true, 'n', 1]);
    const plain = structuredClone(named);
    assertEqual([plain instanceof Blob, plain instanceof Named, await plain.text()], [true, false, 'x']);
});
