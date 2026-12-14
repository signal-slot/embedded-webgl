// The nodes that change a signal: BiquadFilterNode, IIRFilterNode,
// DelayNode, ConvolverNode, WaveShaperNode, DynamicsCompressorNode.
// Each is checked against the formula of the standard, computed here in
// double precision.
//
// Tolerances, and why:
//  - Filters: the library computes the coefficients and the recursion in
//    double precision and stores samples as float: 1e-5 on impulse
//    responses with values around 1, which also covers a filter
//    frequency that went through a float.
//  - getFrequencyResponse: results are floats: 1e-5 relative.
//  - ConvolverNode: the convolution is done with a float FFT of 256 points
//    in blocks.  Its rounding error is about 1e-6 of the largest value: 1e-5.
'use strict';

const RATE = 48000, TAU = 2 * Math.PI;

const impulseThrough = async (length, make, channels = 1) => (await renderAudio(channels, length, RATE, (context) => {
    const source = bufferSource(context, [1]);
    source.connect(make(context)).connect(context.destination);
    source.start();
}));
const noise = (length, seed = 1) => {
    // A fixed sequence, the same on every run.
    const data = new Float32Array(length);
    let state = seed;
    for (let n = 0; n < length; n++) {
        state = (state * 1103515245 + 12345) % 2147483648;
        data[n] = state / 1073741824 - 1;
    }
    return data;
};

// --------------------------------------------------------------- biquad

// The coefficients of the standard (https://webaudio.github.io/web-audio-api/#filters-characteristics).
const biquad = (type, frequency, Q, gain, detune = 0) => {
    const f0 = frequency * Math.pow(2, detune / 1200);
    const A = Math.pow(10, gain / 40), w0 = TAU * f0 / RATE, cos = Math.cos(w0), sin = Math.sin(w0);
    const aQ = sin / (2 * Q), aQdB = sin / (2 * Math.pow(10, Q / 20)), aS = sin / 2 * Math.sqrt((A + 1 / A) * (1 / 1 - 1) + 2), rA = Math.sqrt(A);
    switch (type) {
    case 'lowpass': return {b: [(1 - cos) / 2, 1 - cos, (1 - cos) / 2], a: [1 + aQdB, -2 * cos, 1 - aQdB]};
    case 'highpass': return {b: [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2], a: [1 + aQdB, -2 * cos, 1 - aQdB]};
    case 'bandpass': return {b: [aQ, 0, -aQ], a: [1 + aQ, -2 * cos, 1 - aQ]};
    case 'notch': return {b: [1, -2 * cos, 1], a: [1 + aQ, -2 * cos, 1 - aQ]};
    case 'allpass': return {b: [1 - aQ, -2 * cos, 1 + aQ], a: [1 + aQ, -2 * cos, 1 - aQ]};
    case 'peaking': return {b: [1 + aQ * A, -2 * cos, 1 - aQ * A], a: [1 + aQ / A, -2 * cos, 1 - aQ / A]};
    case 'lowshelf': return {
        b: [A * ((A + 1) - (A - 1) * cos + 2 * aS * rA), 2 * A * ((A - 1) - (A + 1) * cos), A * ((A + 1) - (A - 1) * cos - 2 * aS * rA)],
        a: [(A + 1) + (A - 1) * cos + 2 * aS * rA, -2 * ((A - 1) + (A + 1) * cos), (A + 1) + (A - 1) * cos - 2 * aS * rA]};
    case 'highshelf': return {
        b: [A * ((A + 1) + (A - 1) * cos + 2 * aS * rA), -2 * A * ((A - 1) + (A + 1) * cos), A * ((A + 1) + (A - 1) * cos - 2 * aS * rA)],
        a: [(A + 1) - (A - 1) * cos + 2 * aS * rA, 2 * ((A - 1) - (A + 1) * cos), (A + 1) - (A - 1) * cos - 2 * aS * rA]};
    }
    throw new Error(type);
};
// y[n] = (sum of b[k] x[n - k] - sum of a[k] y[n - k], k >= 1) / a[0]
const filter = ({b, a}, input) => {
    const output = new Float64Array(input.length);
    for (let n = 0; n < input.length; n++) {
        let sum = 0;
        for (let k = 0; k < b.length && k <= n; k++) sum += b[k] * input[n - k];
        for (let k = 1; k < a.length && k <= n; k++) sum -= a[k] * output[n - k];
        output[n] = sum / a[0];
    }
    return output;
};
// H(e^jw) of the filter: magnitude and phase at `hertz`.
const response = ({b, a}, hertz) => {
    const w = TAU * hertz / RATE;
    const sum = (list) => list.reduce(([re, im], value, k) => [re + value * Math.cos(k * w), im - value * Math.sin(k * w)], [0, 0]);
    const [nr, ni] = sum(b), [dr, di] = sum(a);
    return {magnitude: Math.hypot(nr, ni) / Math.hypot(dr, di), phase: Math.atan2(ni, nr) - Math.atan2(di, dr)};
};
const assertResponse = (node, coefficients, what) => {
    const hertz = Float32Array.from([10, 100, 440, 1000, 2500, 8000, 15000, 23000]);
    const magnitude = new Float32Array(hertz.length), phase = new Float32Array(hertz.length);
    node.getFrequencyResponse(hertz, magnitude, phase);
    hertz.forEach((frequency, index) => {
        const expected = response(coefficients, frequency);
        assertClose(magnitude[index], expected.magnitude, 1e-5 * Math.max(1, expected.magnitude), `${what}: magnitude at ${frequency} Hz`);
        // The same angle may be given one turn apart.
        const turn = Math.abs(phase[index] - expected.phase) % TAU;
        assert(Math.min(turn, TAU - turn) < 1e-4, `${what}: phase at ${frequency} Hz: ${phase[index]}, expected ${expected.phase}`);
    });
};

const TYPES = ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'];
for (const type of TYPES) {
    test(`BiquadFilterNode ${type}: impulse response and frequency response of the standard's coefficients`, async () => {
        const [frequency, Q, gain] = [1500, 2.5, 6];
        let node;
        const [data] = await impulseThrough(1024, (context) => {
            node = new BiquadFilterNode(context, {type, frequency, Q, gain});
            assertEqual([node.type, node.frequency.value, node.Q.value, node.gain.value, node.detune.value], [type, frequency, Q, gain, 0]);
            return node;
        });
        const coefficients = biquad(type, frequency, Q, gain);
        const impulse = new Float64Array(1024);
        impulse[0] = 1;
        assertSamples(data, filter(coefficients, impulse), 1e-5, 'impulse response');
        assertResponse(node, coefficients, type);
    });
}

test('BiquadFilterNode: the defaults, and detune moves the frequency', async () => {
    let node;
    const [data] = await impulseThrough(512, (context) => {
        node = context.createBiquadFilter();
        assertEqual([node.type, node.frequency.value, node.Q.value, node.gain.value, node.detune.value], ['lowpass', 350, 1, 0, 0]);
        assertEqual([node.numberOfInputs, node.numberOfOutputs, node.channelCount, node.channelCountMode], [1, 1, 2, 'max']);
        node.detune.value = 1200;
        return node;
    });
    const coefficients = biquad('lowpass', 350, 1, 0, 1200);
    const impulse = new Float64Array(512);
    impulse[0] = 1;
    assertSamples(data, filter(coefficients, impulse), 1e-5, 'impulse response');
    assertResponse(node, coefficients, 'detuned');
});

test('BiquadFilterNode: a sine comes out with the gain of the frequency response', async () => {
    // A filter measured the way a listener hears it: 1 kHz through a
    // bandpass at 2 kHz, after the start has died away.
    const [data] = await renderAudio(1, 9600, RATE, (context) => {
        const oscillator = new OscillatorNode(context, {frequency: 1000});
        oscillator.connect(new BiquadFilterNode(context, {type: 'bandpass', frequency: 2000, Q: 4})).connect(context.destination);
        oscillator.start();
    });
    let most = 0;
    for (let n = 4800; n < 9600; n++) most = Math.max(most, Math.abs(data[n]));
    assertClose(most, response(biquad('bandpass', 2000, 4, 0), 1000).magnitude, 1e-3, 'amplitude of the filtered sine');
});

test('BiquadFilterNode: an a-rate frequency changes the coefficients at every sample', async () => {
    const input = noise(512);
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        const source = bufferSource(context, input);
        const node = new BiquadFilterNode(context, {type: 'lowpass', Q: 0});
        node.frequency.setValueAtTime(200, 0);
        node.frequency.linearRampToValueAtTime(8000, 512 / RATE);
        source.connect(node).connect(context.destination);
        source.start();
    });
    // The same recursion with the coefficients of each sample.
    const expected = new Float64Array(512);
    for (let n = 0; n < 512; n++) {
        const {b, a} = biquad('lowpass', Math.fround(200 + 7800 * n / 512), 0, 0);
        let sum = b[0] * input[n];
        if (n >= 1) sum += b[1] * input[n - 1] - a[1] * expected[n - 1];
        if (n >= 2) sum += b[2] * input[n - 2] - a[2] * expected[n - 2];
        expected[n] = sum / a[0];
    }
    assertSamples(data, expected, 1e-4, 'swept lowpass');
});

test('BiquadFilterNode: each channel is filtered on its own', async () => {
    const [left, right] = await renderAudio(2, 256, RATE, (context) => {
        const source = bufferSource(context, [1, 0, 0], [0, 0, -2]);
        source.connect(new BiquadFilterNode(context, {type: 'highpass', frequency: 3000})).connect(context.destination);
        source.start();
    });
    const impulse = new Float64Array(256);
    impulse[0] = 1;
    const expected = filter(biquad('highpass', 3000, 1, 0), impulse);
    assertSamples(left, expected, 1e-5, 'left');
    assertSamples(right, (n) => n < 2 ? 0 : -2 * expected[n - 2], 2e-5, 'right');
});

test('getFrequencyResponse: outside 0 to half the sample rate there is no answer', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    for (const node of [context.createBiquadFilter(), context.createIIRFilter([1], [1, -0.5])]) {
        const magnitude = new Float32Array(4), phase = new Float32Array(4);
        node.getFrequencyResponse(Float32Array.from([-1, RATE / 2 + 1, 100, RATE / 2]), magnitude, phase);
        assert(Number.isNaN(magnitude[0]) && Number.isNaN(phase[0]) && Number.isNaN(magnitude[1]) && Number.isNaN(phase[1]), 'NaN outside');
        assert(Number.isFinite(magnitude[2]) && Number.isFinite(phase[2]) && Number.isFinite(magnitude[3]), 'numbers inside');
        assertThrows('InvalidAccessError', () => node.getFrequencyResponse(new Float32Array(3), new Float32Array(2), new Float32Array(3)));
        assertThrows('InvalidAccessError', () => node.getFrequencyResponse(new Float32Array(3), new Float32Array(3), new Float32Array(4)));
        assertThrows('TypeError', () => node.getFrequencyResponse([1], new Float32Array(1), new Float32Array(1)));
        assertThrows('TypeError', () => node.getFrequencyResponse(new Float32Array(1), new Float32Array(1)));
    }
    const filter = context.createBiquadFilter();
    filter.type = 'nothing'; // not of the enum: ignored
    assertEqual(filter.type, 'lowpass');
    assertThrows('TypeError', () => new BiquadFilterNode(context, {type: 'nothing'}));
});

// ------------------------------------------------------------------ IIR

test('IIRFilterNode: the difference equation of the standard', async () => {
    const feedforward = [0.5, -0.25, 0.125, 0.3], feedback = [2, -0.9, 0.4, -0.1, 0.05];
    const input = noise(1024, 7);
    let node;
    const [data] = await renderAudio(1, 1024, RATE, (context) => {
        const source = bufferSource(context, input);
        node = context.createIIRFilter(feedforward, feedback);
        assertEqual([node.numberOfInputs, node.numberOfOutputs, node.channelCount, node.channelCountMode], [1, 1, 2, 'max']);
        source.connect(node).connect(context.destination);
        source.start();
    });
    assertSamples(data, filter({b: feedforward, a: feedback}, input), 1e-5, 'IIR');
    assertResponse(node, {b: feedforward, a: feedback}, 'IIR');
});

test('IIRFilterNode: what it refuses', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    assertThrows('NotSupportedError', () => context.createIIRFilter([], [1]));
    assertThrows('NotSupportedError', () => context.createIIRFilter([1], []));
    assertThrows('NotSupportedError', () => context.createIIRFilter(new Array(21).fill(1), [1]));
    assertThrows('NotSupportedError', () => context.createIIRFilter([1], new Array(21).fill(1)));
    assertThrows('InvalidStateError', () => context.createIIRFilter([0, 0], [1]), 'feedforward all zero');
    assertThrows('InvalidStateError', () => context.createIIRFilter([1], [0, 1]), 'first feedback zero');
    assertThrows('TypeError', () => context.createIIRFilter([1], [NaN]));
    assertThrows('TypeError', () => new IIRFilterNode(context, {feedforward: [1]}));
    assertThrows('TypeError', () => new IIRFilterNode(context));
    context.createIIRFilter(new Array(20).fill(1), new Array(20).fill(1)); // the most
});

// ---------------------------------------------------------------- delay

test('DelayNode: a delay of whole frames gives the same samples later', async () => {
    const input = noise(600, 3);
    // 0.0625 s are 3000 frames at 48000 Hz, and a float holds 0.0625 exactly.
    const [data] = await renderAudio(1, 4096, RATE, (context) => {
        const source = bufferSource(context, input);
        const delay = context.createDelay();
        assertEqual([delay.delayTime.value, delay.delayTime.maxValue, delay.numberOfInputs, delay.channelCount, delay.channelCountMode], [0, 1, 1, 2, 'max']);
        delay.delayTime.value = 0.0625;
        source.connect(delay).connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => n >= 3000 && n < 3600 ? input[n - 3000] : 0, 0, 'delayed');
});

test('DelayNode: no delay passes the input, and the delay stops at maxDelayTime', async () => {
    const input = noise(256, 5);
    const [direct] = await renderAudio(1, 512, RATE, (context) => {
        const source = bufferSource(context, input);
        source.connect(context.createDelay()).connect(context.destination);
        source.start();
    });
    assertSamples(direct, (n) => n < 256 ? input[n] : 0, 0, 'no delay');
    const [clamped] = await renderAudio(1, 2048, RATE, (context) => {
        const source = bufferSource(context, input);
        const delay = new DelayNode(context, {maxDelayTime: 0.015625, delayTime: 0.015625}); // 750 frames
        delay.delayTime.setValueAtTime(5, 0); // more than the most: as the most
        source.connect(delay).connect(context.destination);
        source.start();
    });
    assertSamples(clamped, (n) => n >= 750 && n < 1006 ? input[n - 750] : 0, 0, 'the most');
});

test('DelayNode: between two frames the value is on the line between them', async () => {
    // The standard leaves the method open; this is what the library does (docs/webaudio.md).
    const [data] = await renderAudio(1, 256, RATE, (context) => {
        const source = bufferSource(context, [1, 3, -2]);
        const delay = context.createDelay();
        delay.delayTime.value = 10.25 / RATE;
        source.connect(delay).connect(context.destination);
        source.start();
    });
    // y[n] = 0.75 x[n - 10] + 0.25 x[n - 11]
    const expected = new Float64Array(256);
    [1, 3, -2].forEach((value, k) => { expected[10 + k] += 0.75 * value; expected[11 + k] += 0.25 * value; });
    assertSamples(data, expected, 1e-4, 'a quarter of a frame');
});

test('DelayNode: an a-rate delayTime is followed sample by sample', async () => {
    // A ramp as input and a delay that grows by half a frame each frame:
    // y[n] = x[n - d(n)] with d(n) = n / 2, so y[n] = n - n / 2.
    const [data] = await renderAudio(1, 1024, RATE, (context) => {
        const source = bufferSource(context, Array.from({length: 1024}, (unused, n) => n));
        const delay = context.createDelay();
        delay.delayTime.setValueAtTime(0, 0);
        delay.delayTime.linearRampToValueAtTime(512 / RATE, 1024 / RATE);
        source.connect(delay).connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => n / 2, 2e-2, 'growing delay');
});

test('DelayNode: what was put in still comes out after the input is gone', async () => {
    const [data] = await renderAudio(1, 4096, RATE, (context) => {
        // Nothing holds the source or the delay, and the source ends long before the echo.
        const source = bufferSource(context, [0.5]);
        const delay = new DelayNode(context, {delayTime: 0.0625});
        source.connect(delay).connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => n === 3000 ? 0.5 : 0, 0, 'the tail');
});

test('DelayNode: what it refuses', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    assertThrows('NotSupportedError', () => context.createDelay(0));
    assertThrows('NotSupportedError', () => context.createDelay(-1));
    assertThrows('NotSupportedError', () => context.createDelay(180));
    assertThrows('NotSupportedError', () => new DelayNode(context, {maxDelayTime: 200}));
    assertThrows('TypeError', () => context.createDelay(NaN));
    assertEqual(context.createDelay(179).delayTime.maxValue, 179);
});

// ------------------------------------------------------------ convolver

const convolve = (input, kernel, length) => {
    const output = new Float64Array(length);
    for (let n = 0; n < input.length; n++) {
        for (let k = 0; k < kernel.length && n + k < length; k++) output[n + k] += input[n] * kernel[k];
    }
    return output;
};
const responseBuffer = (context, ...channels) => {
    const buffer = context.createBuffer(channels.length, channels[0].length, RATE);
    channels.forEach((data, channel) => buffer.copyToChannel(Float32Array.from(data), channel));
    return buffer;
};

test('ConvolverNode: an impulse gives the impulse response', async () => {
    const kernel = noise(1000, 11);
    const [data] = await impulseThrough(2048, (context) => {
        const convolver = context.createConvolver();
        assertEqual([convolver.buffer, convolver.normalize, convolver.channelCount, convolver.channelCountMode, convolver.numberOfInputs], [null, true, 2, 'clamped-max', 1]);
        convolver.normalize = false;
        convolver.buffer = responseBuffer(context, kernel);
        return convolver;
    });
    assertSamples(data, (n) => n < 1000 ? kernel[n] : 0, 1e-5, 'impulse response');
});

test('ConvolverNode: the convolution sum, for a response shorter and longer than a block', async () => {
    const input = noise(700, 13);
    for (const length of [1, 5, 128, 129, 777]) {
        const kernel = noise(length, 17);
        const [data] = await renderAudio(1, 2048, RATE, (context) => {
            const source = bufferSource(context, input);
            const convolver = new ConvolverNode(context, {buffer: responseBuffer(context, kernel), disableNormalization: true});
            assertEqual(convolver.normalize, false);
            source.connect(convolver).connect(context.destination);
            source.start();
        });
        // The sums reach about 10 here.
        assertSamples(data, convolve(input, kernel, 2048), 1e-4, `response of ${length} frames`);
    }
});

test('ConvolverNode: normalize scales by the power of the response', async () => {
    // The algorithm of the standard (https://webaudio.github.io/web-audio-api/#dom-convolvernode-normalize).
    const kernel = noise(500, 19).map((value) => value * 0.3);
    const scaleOf = (channels, rate) => {
        let power = 0, count = 0;
        for (const data of channels) { for (const value of data) { power += value * value; count++; } }
        power = Math.sqrt(power / count);
        if (!Number.isFinite(power) || power < 0.000125) power = 0.000125;
        let scale = 1 / power * 0.00125;
        scale *= 44100 / rate;
        if (channels.length === 4) scale *= 0.5;
        return scale;
    };
    const [data] = await impulseThrough(1024, (context) => {
        const convolver = context.createConvolver();
        convolver.buffer = responseBuffer(context, kernel);
        return convolver;
    });
    const scale = scaleOf([kernel], RATE);
    assertSamples(data, (n) => n < 500 ? kernel[n] * scale : 0, 1e-5, 'normalized');
    // normalize counts as it is when the buffer is set.
    const [later] = await impulseThrough(1024, (context) => {
        const convolver = context.createConvolver();
        convolver.normalize = false;
        convolver.buffer = responseBuffer(context, kernel);
        convolver.normalize = true;
        return convolver;
    });
    assertSamples(later, (n) => n < 500 ? kernel[n] : 0, 1e-5, 'normalize changed after the buffer');
});

test('ConvolverNode: the channels of the input and of the response', async () => {
    const [a, b, c, d] = [[1, 0.5], [0.25, -1], [-0.5, 0.125], [2, 1]];
    const run = (input, kernel, outputs = 2) => renderAudio(outputs, 256, RATE, (context) => {
        const source = bufferSource(context, ...input);
        const convolver = new ConvolverNode(context, {buffer: responseBuffer(context, ...kernel), disableNormalization: true});
        context.destination.channelInterpretation = 'discrete';
        source.connect(convolver).connect(context.destination);
        source.start();
    });
    // The first four frames of both channels, to within the rounding of the FFT.
    const assertHeads = ([actualLeft, actualRight], [expectedLeft, expectedRight], what) => {
        assertSamples(actualLeft, expectedLeft, 1e-6, `${what}, left`, 0, 4);
        assertSamples(actualRight, expectedRight, 1e-6, `${what}, right`, 0, 4);
    };
    // Mono input, mono response: one channel.
    let [left, right] = await run([[1, 2]], [a]);
    assertHeads([left, right], [[1, 2.5, 1, 0], [0, 0, 0, 0]], 'mono, mono');
    // Mono input, stereo response: the input through each channel of the response.
    [left, right] = await run([[1, 2]], [a, b]);
    assertHeads([left, right], [[1, 2.5, 1, 0], [0.25, -0.5, -2, 0]], 'mono, stereo');
    // Stereo input, mono response: each channel through the response.
    [left, right] = await run([[1, 0], [0, 2]], [a]);
    assertHeads([left, right], [[1, 0.5, 0, 0], [0, 2, 1, 0]], 'stereo, mono');
    // Stereo input, stereo response: left through the first, right through the second.
    [left, right] = await run([[1, 0], [0, 2]], [a, b]);
    assertHeads([left, right], [[1, 0.5, 0, 0], [0, 0.5, -2, 0]], 'stereo, stereo');
    // Four channels, "true stereo": left = L * 1 + R * 3, right = L * 2 + R * 4.
    [left, right] = await run([[1, 0], [0, 2]], [a, b, c, d]);
    assertHeads([left, right], [[1, 0.5 - 1, 0.25, 0], [0.25, -1 + 4, 2, 0]], 'stereo, four channels');
    // Mono input, four channels: the input is both L and R.
    [left, right] = await run([[1]], [a, b, c, d]);
    assertHeads([left, right], [[0.5, 0.625, 0, 0], [2.25, 0, 0, 0]], 'mono, four channels');
});

test('ConvolverNode: silent without a buffer, and what it refuses', async () => {
    const [data] = await impulseThrough(256, (context) => context.createConvolver());
    assertSamples(data, () => 0, 0, 'no buffer');
    const context = new OfflineAudioContext(1, 128, RATE);
    const convolver = context.createConvolver();
    assertThrows('NotSupportedError', () => { convolver.buffer = context.createBuffer(3, 10, RATE); }, 'three channels');
    assertThrows('NotSupportedError', () => { convolver.buffer = context.createBuffer(1, 10, RATE / 2); }, 'another sample rate');
    assertThrows('TypeError', () => { convolver.buffer = {}; });
    assertThrows('NotSupportedError', () => { convolver.channelCount = 3; });
    assertThrows('NotSupportedError', () => { convolver.channelCountMode = 'max'; });
    assertThrows('NotSupportedError', () => new ConvolverNode(context, {channelCount: 3}));
    convolver.channelCount = 1;
    convolver.channelCountMode = 'explicit';
    convolver.buffer = context.createBuffer(4, 10, RATE);
    convolver.buffer = context.createBuffer(1, 10, RATE); // a convolver may get another buffer
    convolver.buffer = null;
});

// ----------------------------------------------------------- waveshaper

test('WaveShaperNode: the curve of the standard', async () => {
    const curve = [-1, -0.25, 0.5, 0.75, 1, 0.2];
    const input = Float32Array.from({length: 512}, (unused, n) => -1.5 + 3 * n / 511);
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        const source = bufferSource(context, input);
        const shaper = context.createWaveShaper();
        assertEqual([shaper.curve, shaper.oversample, shaper.channelCount, shaper.channelCountMode], [null, 'none', 2, 'max']);
        shaper.curve = new Float32Array(curve);
        assertEqual(Array.from(shaper.curve), curve.map(Math.fround));
        source.connect(shaper).connect(context.destination);
        source.start();
    });
    // v = (N - 1) / 2 * (x + 1); below 0 the first value, above N - 1 the last, else between k and k + 1.
    assertSamples(data, (n) => {
        const v = (curve.length - 1) / 2 * (input[n] + 1);
        if (v <= 0) return curve[0];
        if (v >= curve.length - 1) return curve[curve.length - 1];
        const k = Math.floor(v), f = v - k;
        return (1 - f) * curve[k] + f * curve[k + 1];
    }, 1e-6, 'shaped');
});

test('WaveShaperNode: without a curve the input passes; the node keeps a copy of the curve', async () => {
    const input = noise(256, 23);
    const [direct] = await renderAudio(1, 256, RATE, (context) => {
        const source = bufferSource(context, input);
        source.connect(context.createWaveShaper()).connect(context.destination);
        source.start();
    });
    assertSamples(direct, input, 0, 'no curve');
    const [data] = await renderAudio(1, 256, RATE, (context) => {
        const source = bufferSource(context, new Array(256).fill(1));
        const curve = new Float32Array([0, 0.5]);
        const shaper = new WaveShaperNode(context, {curve, oversample: 'none'});
        curve[1] = 9; // not heard
        assert(shaper.curve !== curve, 'a copy');
        source.connect(shaper).connect(context.destination);
        source.start();
    });
    assertSamples(data, () => 0.5, 0, 'the curve as it was');
    const context = new OfflineAudioContext(1, 128, RATE);
    const shaper = context.createWaveShaper();
    assertThrows('InvalidStateError', () => { shaper.curve = new Float32Array(1); });
    assertThrows('TypeError', () => { shaper.curve = [0, 1]; });
    assertThrows('TypeError', () => new WaveShaperNode(context, {oversample: '8x'}));
    shaper.curve = new Float32Array(2);
    shaper.curve = null;
});

// ----------------------------------------------------------- compressor

test('DynamicsCompressorNode: with a ratio of 1 the input comes out 6 ms later, unchanged', async () => {
    // The look-ahead of the standard is fixed: 0.006 s, 288 frames here.
    const input = noise(2000, 29);
    const [data] = await renderAudio(1, 4096, RATE, (context) => {
        const source = bufferSource(context, input);
        const compressor = new DynamicsCompressorNode(context, {ratio: 1});
        assertEqual([compressor.ratio.value, compressor.channelCount, compressor.channelCountMode, compressor.reduction], [1, 2, 'clamped-max', 0]);
        source.connect(compressor).connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => n >= 288 && n < 2288 ? input[n - 288] : 0, 1e-6, 'delayed only');
});

test('DynamicsCompressorNode: a loud tone is turned down, a quiet one is not', async () => {
    // How the gain moves is left to the implementation; the tests check
    // what holds for any: below the threshold the gain is the make-up gain
    // alone, above it the level comes out lower than that, and `reduction` tells.
    const run = async (amplitude) => {
        let compressor;
        const [data] = await renderAudio(1, RATE, RATE, (context) => {
            const oscillator = new OscillatorNode(context, {frequency: 1000});
            const gain = new GainNode(context, {gain: amplitude});
            compressor = context.createDynamicsCompressor();
            oscillator.connect(gain).connect(compressor).connect(context.destination);
            oscillator.start();
        });
        let most = 0;
        for (let n = RATE / 2; n < RATE; n++) most = Math.max(most, Math.abs(data[n]));
        return {gain: most / amplitude, reduction: compressor.reduction};
    };
    const quiet = await run(0.01), loud = await run(1);   // -40 dB and 0 dB, with the threshold at -24 dB
    assertClose(quiet.reduction, 0, 1e-3, 'reduction of the quiet tone');
    assert(quiet.gain > 1, `make-up gain ${quiet.gain}`);
    assert(loud.reduction < -3, `reduction of the loud tone: ${loud.reduction} dB`);
    assertClose(loud.gain, quiet.gain * Math.pow(10, loud.reduction / 20), 0.02 * quiet.gain, 'the gain is the make-up gain and the reduction');
    const context = new OfflineAudioContext(1, 128, RATE);
    assertThrows('NotSupportedError', () => { context.createDynamicsCompressor().channelCount = 3; });
    assertThrows('NotSupportedError', () => { context.createDynamicsCompressor().channelCountMode = 'max'; });
});
