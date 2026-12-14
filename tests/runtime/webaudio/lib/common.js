// What the Web Audio tests share.  Every test renders with an
// OfflineAudioContext, so it makes no sound and its result does not depend
// on the machine: the same graph gives the same samples.
'use strict';

// Renders `length` frames of what build(context) connects to the
// destination.  Returns the channels as Float32Arrays.
globalThis.renderAudio = async (channels, length, sampleRate, build) => {
    const context = new OfflineAudioContext(channels, length, sampleRate);
    await build(context);
    const buffer = await context.startRendering();
    return Array.from({length: channels}, (unused, channel) => buffer.getChannelData(channel));
};

// A source that plays `samples` (one array for each channel) from time 0.
globalThis.bufferSource = (context, ...samples) => {
    const buffer = context.createBuffer(samples.length, samples[0].length, context.sampleRate);
    samples.forEach((data, channel) => buffer.copyToChannel(Float32Array.from(data), channel));
    const source = context.createBufferSource();
    source.buffer = buffer;
    return source;
};

// Fails when a sample of `actual` is further than `tolerance` from what
// expected(frame) gives, for the frames from `from` up to `to`.
globalThis.assertSamples = (actual, expected, tolerance, what, from = 0, to = actual.length) => {
    const value = typeof expected === 'function' ? expected : (frame) => expected[frame];
    let worst = 0, at = -1;
    for (let frame = from; frame < to; frame++) {
        const difference = Math.abs(actual[frame] - value(frame));
        if (!(difference <= worst)) { worst = difference; at = frame; }
    }
    if (!(worst <= tolerance)) throw new Error(`${what}: frame ${at} is ${actual[at]}, expected ${value(at)} (difference ${worst}, allowed ${tolerance})`);
};

globalThis.assertClose = (actual, expected, tolerance, what) => {
    if (!(Math.abs(actual - expected) <= tolerance)) throw new Error(`${what}: ${actual}, expected ${expected} (allowed ${tolerance})`);
};

// Fails unless fn() throws an exception with that name (a DOMException name, "TypeError", "RangeError").
globalThis.assertThrows = (name, fn, what) => {
    let thrown = null;
    try { fn(); } catch (error) { thrown = error; }
    if (!thrown) throw new Error(`${what || fn}: no exception, expected ${name}`);
    if (thrown.name !== name) throw new Error(`${what || fn}: ${thrown.name} (${thrown.message}), expected ${name}`);
    const isDom = !['TypeError', 'RangeError'].includes(name);
    if (isDom !== thrown instanceof DOMException) throw new Error(`${what || fn}: ${name} of the wrong class`);
};
globalThis.assertRejects = async (name, promise, what) => {
    let thrown = null;
    try { await promise; } catch (error) { thrown = error; }
    if (!thrown) throw new Error(`${what}: no rejection, expected ${name}`);
    if (thrown.name !== name) throw new Error(`${what}: ${thrown.name} (${thrown.message}), expected ${name}`);
};
