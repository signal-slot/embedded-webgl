'use strict';
// FileReader: the four ways to read a Blob, the order of its events, and abort.

const read = (blob, method, ...rest) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader[method](blob, ...rest);
});

test('readAsArrayBuffer gives the bytes, as a copy', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3, 250])]);
    const buffer = await read(blob, 'readAsArrayBuffer');
    assert(buffer instanceof ArrayBuffer, 'an ArrayBuffer');
    assertEqual([...new Uint8Array(buffer)], [1, 2, 3, 250]);
    new Uint8Array(buffer)[0] = 9;
    assertEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3, 250], 'the blob is unchanged');
});

test('readAsText, readAsDataURL and readAsBinaryString', async () => {
    assertEqual(await read(new Blob(['héllo 日本']), 'readAsText'), 'héllo 日本');
    assertEqual(await read(new Blob([new Uint8Array([0xe9, 0x00, 0xe5, 0x65])]), 'readAsText', 'utf-16le'), '\u00e9\u65e5', 'another encoding');
    // An encoding the runtime does not have is read as UTF-8, as the standard says for an unknown label.
    assertEqual(await read(new Blob(['abc']), 'readAsText', 'no-such-encoding'), 'abc');
    assertEqual(await read(new Blob(['abc'], {type: 'text/plain'}), 'readAsDataURL'), 'data:text/plain;base64,YWJj');
    assertEqual(await read(new Blob(['abc']), 'readAsDataURL'), 'data:application/octet-stream;base64,YWJj');
    assertEqual(await read(new Blob([new Uint8Array([0, 255, 65])]), 'readAsBinaryString'), '\u0000ÿA');
    // More bytes than one call of String.fromCharCode takes.
    const big = new Uint8Array(100000).map((_, i) => i & 255);
    const text = await read(new Blob([big]), 'readAsBinaryString');
    assert(text.length === big.length && text.charCodeAt(99999) === (99999 & 255), 'a large blob');
});

test('the events come in order, in a later task, with the amounts', async () => {
    const reader = new FileReader(), seen = [];
    for (const type of ['loadstart', 'progress', 'load', 'loadend']) {
        reader.addEventListener(type, (event) => seen.push(`${type}:${reader.readyState}:${event.loaded}/${event.total}:${event instanceof ProgressEvent}`));
    }
    reader.readAsArrayBuffer(new Blob(['12345']));
    assertEqual([reader.readyState, reader.result, seen.length], [FileReader.LOADING, null, 0], 'nothing yet in the task that asked');
    await new Promise((resolve) => reader.addEventListener('loadend', resolve));
    assertEqual(seen, ['loadstart:1:5/5:true', 'progress:1:5/5:true', 'load:2:5/5:true', 'loadend:2:5/5:true']);
});

test('a reader that is busy refuses, and what is no Blob is refused', () => {
    const reader = new FileReader();
    reader.readAsText(new Blob(['a']));
    let error;
    try { reader.readAsText(new Blob(['b'])); } catch (e) { error = e; }
    assert(error instanceof DOMException && error.name === 'InvalidStateError', String(error));
    reader.abort();
    try { new FileReader().readAsText('text'); error = null; } catch (e) { error = e; }
    assert(error instanceof TypeError, String(error));
});

test('abort ends the read without a result', async () => {
    const reader = new FileReader(), seen = [];
    for (const type of ['load', 'abort', 'loadend']) reader.addEventListener(type, () => seen.push(type));
    reader.readAsText(new Blob(['abc']));
    reader.abort();
    assertEqual([reader.readyState, reader.result], [FileReader.DONE, null]);
    await sleep(20);
    assertEqual(seen, ['abort', 'loadend'], 'no load after the abort');
    // The reader can be used again.
    assertEqual(await new Promise((resolve) => { reader.onload = () => resolve(reader.result); reader.readAsText(new Blob(['again'])); }), 'again');
});
