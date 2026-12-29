// GPUBuffer: writeBuffer, mapAsync, getMappedRange, mappedAtCreation, unmap.
'use strict';

const bytes = (data) => Array.from(new Uint8Array(data));

test('a buffer says what it was made with', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({label: 'b', size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    assert(buffer instanceof GPUBuffer, 'a GPUBuffer');
    assertEqual([buffer.size, buffer.usage, buffer.mapState, buffer.label], [16, 12, 'unmapped', 'b']);
});

test('writeBuffer() writes, and a copy reads it back', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    await valid(device, async () => {
        device.queue.writeBuffer(buffer, 0, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
        // The data offset and the size count elements of a typed array.
        device.queue.writeBuffer(buffer, 8, new Uint32Array([0xdead, 0x01020304, 0x0a0b0c0d]), 1, 2);
        assertEqual(bytes(await readBuffer(device, buffer)), [1, 2, 3, 4, 5, 6, 7, 8, 4, 3, 2, 1, 13, 12, 11, 10]);
        // An ArrayBuffer counts bytes; so does a DataView.
        const source = new Uint8Array([9, 9, 21, 22, 23, 24, 9, 9]);
        device.queue.writeBuffer(buffer, 4, source.buffer, 2, 4);
        device.queue.writeBuffer(buffer, 0, new DataView(source.buffer, 4, 4), 0);
        assertEqual(bytes(await readBuffer(device, buffer, 0, 8)), [23, 24, 9, 9, 21, 22, 23, 24]);
    });
});

test('writeBuffer() outside the buffer is a validation error, outside the data an OperationError', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({size: 8, usage: GPUBufferUsage.COPY_DST});
    const error = await scoped(device, () => device.queue.writeBuffer(buffer, 4, new Uint8Array(8)));
    assert(error instanceof GPUValidationError, `a GPUValidationError, got ${error}`);
    assert(error.message.length > 0, 'with a message');
    let thrown = null;
    try { device.queue.writeBuffer(buffer, 0, new Uint8Array(8), 4, 8); } catch (e) { thrown = e; }
    assert(thrown instanceof DOMException && thrown.name === 'OperationError', `an OperationError, got ${thrown}`);
});

// Small writes are gathered and sent together (runtime/webgpu/src/writes.rs).
// The page must not see that: the order of the writes is kept.
test('writeBuffer(): many small writes and a large one keep their order', async () => {
    const device = await newDevice();
    const large = 64 * 1024; // more than is gathered
    const buffer = device.createBuffer({size: large, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    const others = Array.from({length: 50}, () => device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST}));
    await valid(device, async () => {
        device.queue.writeBuffer(buffer, 0, new Uint8Array(8).fill(1));
        others.forEach((other, index) => device.queue.writeBuffer(other, 4, new Uint8Array(8).fill(index + 1)));
        device.queue.writeBuffer(buffer, 4, new Uint8Array(8).fill(2));
        device.queue.writeBuffer(buffer, 0, new Uint8Array(large).fill(3)); // sent on its own, after the two before
        device.queue.writeBuffer(buffer, 8, new Uint8Array(4).fill(4));
        assertEqual(bytes(await readBuffer(device, buffer, 0, 16)), [3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 3, 3, 3, 3]);
        assertEqual(bytes(await readBuffer(device, others[0])), [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0]);
        assertEqual(bytes(await readBuffer(device, others[49], 4, 8)), new Array(8).fill(50));
    });
});

test('writeBuffer() before submit() is seen by the commands, also when they were encoded before it', async () => {
    const device = await newDevice();
    const usage = GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const [source, target] = [device.createBuffer({size: 8, usage}), device.createBuffer({size: 8, usage})];
    await valid(device, async () => {
        device.queue.writeBuffer(source, 0, new Uint8Array(8).fill(1));
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(source, 0, target, 0, 8);
        const commands = encoder.finish();
        device.queue.writeBuffer(source, 0, new Uint8Array(4).fill(2));
        device.queue.submit([commands]);
        device.queue.writeBuffer(source, 4, new Uint8Array(4).fill(3)); // after the copy
        assertEqual(bytes(await readBuffer(device, target)), [2, 2, 2, 2, 1, 1, 1, 1]);
        assertEqual(bytes(await readBuffer(device, source)), [2, 2, 2, 2, 3, 3, 3, 3]);
    });
});

test('writeBuffer() to a mapped or a destroyed buffer is an error, and the writes around it are made', async () => {
    const device = await newDevice();
    const usage = GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    const good = device.createBuffer({size: 8, usage});
    const mapped = device.createBuffer({size: 8, usage, mappedAtCreation: true});
    const destroyed = device.createBuffer({size: 8, usage});
    destroyed.destroy();
    device.queue.writeBuffer(good, 0, new Uint8Array(4).fill(5));
    for (const [buffer, what] of [[mapped, 'mapped'], [destroyed, 'destroyed']]) {
        const error = await scoped(device, () => device.queue.writeBuffer(buffer, 0, new Uint8Array(4)));
        assert(error instanceof GPUValidationError, `a ${what} buffer: a GPUValidationError, got ${error}`);
    }
    device.queue.writeBuffer(good, 4, new Uint8Array(4).fill(6));
    await valid(device, async () => {
        assertEqual(bytes(await readBuffer(device, good)), [5, 5, 5, 5, 6, 6, 6, 6]);
        // After unmap() the buffer takes writes again.
        mapped.unmap();
        device.queue.writeBuffer(mapped, 0, new Uint8Array(8).fill(7));
        assertEqual(bytes(await readBuffer(device, mapped)), new Array(8).fill(7));
    });
});

test('mappedAtCreation: what is written to the mapped range is in the buffer after unmap()', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true});
    assertEqual(buffer.mapState, 'mapped');
    const range = buffer.getMappedRange();
    assert(range instanceof ArrayBuffer, 'an ArrayBuffer');
    assertEqual(range.byteLength, 16);
    assertEqual(bytes(range), new Array(16).fill(0), 'starts with zeros');
    new Uint32Array(range).set([1, 2, 3, 0x04030201]);
    buffer.unmap();
    assertEqual([buffer.mapState, range.byteLength, range.detached], ['unmapped', 0, true], 'unmap() detaches the range');
    await valid(device, async () => {
        assertEqual(bytes(await readBuffer(device, buffer)), [1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 1, 2, 3, 4]);
    });
});

test('mappedAtCreation with two ranges', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({size: 24, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true});
    const first = buffer.getMappedRange(0, 8), second = buffer.getMappedRange(16, 8);
    new Uint8Array(first).fill(7);
    new Uint8Array(second).fill(9);
    let thrown = null;
    try { buffer.getMappedRange(4, 8); } catch (e) { thrown = e; }
    assert(thrown instanceof DOMException && thrown.name === 'OperationError', `an overlapping range is an OperationError, got ${thrown}`);
    thrown = null;
    try { buffer.getMappedRange(9, 4); } catch (e) { thrown = e; }
    assert(thrown?.name === 'OperationError', 'the offset must be a multiple of 8');
    buffer.unmap();
    assertEqual(bytes(await readBuffer(device, buffer)), [...new Array(8).fill(7), ...new Array(8).fill(0), ...new Array(8).fill(9)]);
});

test('mappedAtCreation: the buffer is written by the usage it was made with, and not while it is mapped', async () => {
    const device = await newDevice();
    // No COPY_DST: nothing but the mapping writes the buffer.
    const fixed = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true});
    new Uint8Array(fixed.getMappedRange()).fill(5);
    fixed.unmap();
    const source = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    const writes = [
        () => device.queue.writeBuffer(fixed, 0, new Uint8Array(16).fill(1)),
        () => {
            const encoder = device.createCommandEncoder();
            encoder.copyBufferToBuffer(source, 0, fixed, 0, 16);
            device.queue.submit([encoder.finish()]);
        },
        () => {
            const encoder = device.createCommandEncoder();
            encoder.clearBuffer(fixed);
            device.queue.submit([encoder.finish()]);
        },
    ];
    for (const [index, write] of writes.entries()) {
        const error = await scoped(device, write);
        assert(error instanceof GPUValidationError, `write ${index} to a buffer without COPY_DST is a validation error, got ${error}`);
    }
    assertEqual(bytes(await readBuffer(device, fixed)), new Array(16).fill(5), 'the buffer keeps what the mapping wrote');

    // With COPY_DST: a write while the buffer is mapped is refused, one after unmap() is taken.
    const open = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, mappedAtCreation: true});
    new Uint8Array(open.getMappedRange()).fill(6);
    const mapped = await scoped(device, () => device.queue.writeBuffer(open, 0, new Uint8Array(16).fill(2)));
    assert(mapped instanceof GPUValidationError, `writeBuffer() to a mapped buffer is a validation error, got ${mapped}`);
    open.unmap();
    await valid(device, async () => {
        device.queue.writeBuffer(open, 8, new Uint8Array(8).fill(3));
        assertEqual(bytes(await readBuffer(device, open)), [...new Array(8).fill(6), ...new Array(8).fill(3)]);
    });
});

test('mapAsync(READ) reads what the GPU wrote', async () => {
    const device = await newDevice();
    const source = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    const target = device.createBuffer({size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    device.queue.writeBuffer(source, 0, new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]));
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, target, 0, 16);
    device.queue.submit([encoder.finish()]);
    const promise = target.mapAsync(GPUMapMode.READ);
    assertEqual(target.mapState, 'pending');
    assertEqual(await promise, undefined);
    assertEqual(target.mapState, 'mapped');
    assertEqual(bytes(target.getMappedRange(8, 4)), [18, 19, 20, 21]);
    assertEqual(bytes(target.getMappedRange(0, 8)), [10, 11, 12, 13, 14, 15, 16, 17]);
    target.unmap();
    // Again, a part only.
    await target.mapAsync(GPUMapMode.READ, 8, 8);
    assertEqual(bytes(target.getMappedRange(8)), [18, 19, 20, 21, 22, 23, 24, 25]);
    let thrown = null;
    try { target.getMappedRange(0, 8); } catch (e) { thrown = e; }
    assert(thrown?.name === 'OperationError', 'a range outside the mapping is an OperationError');
    target.unmap();
});

test('mapAsync(WRITE) writes, and keeps what was written before', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({size: 16, usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC});
    await valid(device, async () => {
        await buffer.mapAsync(GPUMapMode.WRITE);
        new Uint8Array(buffer.getMappedRange()).set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
        buffer.unmap();
        assertEqual(bytes(await readBuffer(device, buffer)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
        // A second mapping shows the contents, and changes a part.
        await buffer.mapAsync(GPUMapMode.WRITE, 8, 8);
        const range = new Uint8Array(buffer.getMappedRange(8, 4));
        assertEqual(Array.from(range), [9, 10, 11, 12]);
        range[1] = 99;
        buffer.unmap();
        assertEqual(bytes(await readBuffer(device, buffer)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 99, 11, 12, 13, 14, 15, 16]);
    });
});

test('mapAsync() fails as the standard says', async () => {
    const device = await newDevice();
    const failure = async (promise) => { try { await promise; } catch (error) { return error; } return null; };
    // The wrong usage: a validation error and a rejection.
    const plain = device.createBuffer({size: 8, usage: GPUBufferUsage.COPY_DST});
    let rejection;
    const error = await scoped(device, async () => { rejection = await failure(plain.mapAsync(GPUMapMode.READ)); });
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
    assert(rejection?.name === 'OperationError', `rejected with an OperationError, got ${rejection}`);
    assertEqual(plain.mapState, 'unmapped');

    const buffer = device.createBuffer({size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    // A second mapAsync() while one is pending.
    const first = buffer.mapAsync(GPUMapMode.READ);
    assertEqual((await failure(buffer.mapAsync(GPUMapMode.READ)))?.name, 'OperationError');
    await first;
    buffer.unmap();
    // unmap() before the mapping is there.
    const aborted = buffer.mapAsync(GPUMapMode.READ);
    buffer.unmap();
    assertEqual((await failure(aborted))?.name, 'AbortError');
    assertEqual(buffer.mapState, 'unmapped');
    // And the buffer maps again after that.
    await buffer.mapAsync(GPUMapMode.READ);
    assertEqual(buffer.getMappedRange().byteLength, 8);
    buffer.destroy();
    assertEqual(buffer.mapState, 'unmapped');
});

test('getMappedRange() needs a mapping', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({size: 8, usage: GPUBufferUsage.MAP_READ});
    let thrown = null;
    try { buffer.getMappedRange(); } catch (e) { thrown = e; }
    assert(thrown instanceof DOMException && thrown.name === 'OperationError', `an OperationError, got ${thrown}`);
});

test('createBuffer() with a bad descriptor', async () => {
    const device = await newDevice();
    let thrown = null;
    try { device.createBuffer({usage: GPUBufferUsage.COPY_DST}); } catch (e) { thrown = e; }
    assert(thrown instanceof TypeError, `a missing size is a TypeError, got ${thrown}`);
    // MAP_READ goes with COPY_DST only.
    const error = await scoped(device, () => device.createBuffer({size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.VERTEX}));
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
    const unknown = await scoped(device, () => device.createBuffer({size: 8, usage: 0x10000}));
    assert(unknown instanceof GPUValidationError, `unknown usage bits are a validation error, got ${unknown}`);
});
