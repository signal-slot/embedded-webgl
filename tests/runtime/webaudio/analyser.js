// AnalyserNode against the steps of the standard
// (https://webaudio.github.io/web-audio-api/#fft-windowing-and-smoothing-over-time):
// the newest fftSize frames, mixed to mono, times a Blackman window, a
// Fourier transform, smoothing over time, decibels.
//
// The rendering is stopped with OfflineAudioContext.suspend() to read the
// data at a known frame.
//
// Tolerance: the transform is a float FFT.  For a bin with a level above
// -60 dB the result is within 0.01 dB of the sum computed here in double
// precision.  Bins that should be empty hold the rounding noise of the FFT,
// so the tests only ask that they are far down.
'use strict';

const RATE = 32768, TAU = 2 * Math.PI;

// The spectrum of the standard for the frames `data` (their count is the FFT size): magnitudes, not smoothed.
const spectrum = (data, bins) => {
    const N = data.length;
    return bins.map((k) => {
        let re = 0, im = 0;
        for (let n = 0; n < N; n++) {
            const window = 0.42 - 0.5 * Math.cos(TAU * n / N) + 0.08 * Math.cos(2 * TAU * n / N);
            re += window * data[n] * Math.cos(TAU * k * n / N);
            im -= window * data[n] * Math.sin(TAU * k * n / N);
        }
        return Math.hypot(re, im) / N;
    });
};
const decibels = (magnitude) => 20 * Math.log10(magnitude);

// Renders `frames` of build(context) through an analyser, stops there, and gives the analyser to read(analyser).
const analyse = async (frames, build, read, options) => {
    const context = new OfflineAudioContext(1, frames + 128, RATE);
    const analyser = new AnalyserNode(context, options);
    build(context).connect(analyser).connect(context.destination);
    let result;
    context.suspend(frames / RATE).then(() => { result = read(analyser, context); context.resume(); });
    await context.startRendering();
    return result;
};
const tone = (hertz, amplitude = 1) => (context) => {
    const oscillator = new OscillatorNode(context, {frequency: hertz});
    const gain = new GainNode(context, {gain: amplitude});
    oscillator.connect(gain);
    oscillator.start();
    return gain;
};

test('the defaults and the attributes', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const analyser = context.createAnalyser();
    assertEqual([analyser.fftSize, analyser.frequencyBinCount, analyser.minDecibels, analyser.maxDecibels, analyser.smoothingTimeConstant], [2048, 1024, -100, -30, 0.8]);
    assertEqual([analyser.numberOfInputs, analyser.numberOfOutputs, analyser.channelCount, analyser.channelCountMode, analyser.channelInterpretation], [1, 1, 2, 'max', 'speakers']);
    analyser.fftSize = 32;
    assertEqual(analyser.frequencyBinCount, 16);
    analyser.fftSize = 32768;
    assertEqual(analyser.frequencyBinCount, 16384);
    for (const size of [0, 16, 100, 2047, 65536]) assertThrows('IndexSizeError', () => { analyser.fftSize = size; }, `fftSize ${size}`);
    assertThrows('IndexSizeError', () => { analyser.minDecibels = -30; });
    assertThrows('IndexSizeError', () => { analyser.maxDecibels = -100; });
    assertThrows('IndexSizeError', () => { analyser.smoothingTimeConstant = -0.1; });
    assertThrows('IndexSizeError', () => { analyser.smoothingTimeConstant = 1.1; });
    assertThrows('IndexSizeError', () => new AnalyserNode(context, {fftSize: 1000}));
    assertThrows('IndexSizeError', () => new AnalyserNode(context, {minDecibels: -10, maxDecibels: -20}));
    assertThrows('IndexSizeError', () => new AnalyserNode(context, {smoothingTimeConstant: 2}));
    assertThrows('TypeError', () => analyser.getFloatFrequencyData(new Uint8Array(4)));
    assertThrows('TypeError', () => analyser.getByteFrequencyData(new Float32Array(4)));
    assertThrows('TypeError', () => analyser.getFloatTimeDomainData());
    const made = new AnalyserNode(context, {fftSize: 256, minDecibels: -80, maxDecibels: -10, smoothingTimeConstant: 0.25});
    assertEqual([made.fftSize, made.minDecibels, made.maxDecibels, made.smoothingTimeConstant], [256, -80, -10, 0.25]);
});

test('the node passes its input unchanged', async () => {
    const input = Float32Array.from({length: 256}, (unused, n) => Math.sin(n * n));
    const [left, right] = await renderAudio(2, 256, RATE, (context) => {
        const source = bufferSource(context, input, input.map((value) => -value));
        source.connect(context.createAnalyser()).connect(context.destination);
        source.start();
    });
    assertSamples(left, input, 0, 'left');
    assertSamples(right, (n) => -input[n], 0, 'right');
});

test('time domain data: the newest fftSize frames, as floats and as bytes', async () => {
    const frames = 4096, hertz = 440;
    const {floats, bytes, short, long} = await analyse(frames, tone(hertz, 0.75), (analyser) => {
        const floats = new Float32Array(1024), bytes = new Uint8Array(1024), short = new Float32Array(10), long = new Float32Array(1030).fill(9);
        analyser.getFloatTimeDomainData(floats);
        analyser.getByteTimeDomainData(bytes);
        analyser.getFloatTimeDomainData(short);
        analyser.getFloatTimeDomainData(long);
        return {floats, bytes, short, long};
    }, {fftSize: 1024});
    const expected = (n) => Math.fround(0.75) * Math.sin(TAU * hertz * (frames - 1024 + n) / RATE);
    assertSamples(floats, expected, 1e-6, 'floats');
    // b[k] = floor(128 (1 + x[k])), kept in 0 to 255.
    for (let n = 0; n < 1024; n++) assertEqual(bytes[n], Math.max(0, Math.min(255, Math.floor(128 * (1 + floats[n])))), `byte ${n}`);
    // A shorter array gets the first values, a longer one keeps its rest.
    assertSamples(short, expected, 1e-6, 'short array');
    assertSamples(long, expected, 1e-6, 'long array', 0, 1024);
    assertEqual(Array.from(long.subarray(1024)), [9, 9, 9, 9, 9, 9], 'the rest of a long array');
});

test('time domain data before fftSize frames were played begins with silence', async () => {
    const floats = await analyse(256, (context) => {
        const source = context.createConstantSource();
        source.start();
        return source;
    }, (analyser) => {
        const floats = new Float32Array(1024);
        analyser.getFloatTimeDomainData(floats);
        return floats;
    }, {fftSize: 1024});
    assertSamples(floats, (n) => n < 768 ? 0 : 1, 0, 'silence, then the signal');
});

test('time domain data is the input mixed down to mono', async () => {
    const floats = await analyse(128, (context) => {
        const source = bufferSource(context, new Array(128).fill(0.5), new Array(128).fill(-0.25));
        source.start();
        return source;
    }, (analyser) => {
        const floats = new Float32Array(32);
        analyser.getFloatTimeDomainData(floats);
        return floats;
    }, {fftSize: 32});
    assertSamples(floats, () => 0.125, 1e-7, 'mean of the two channels');
});

test('frequency data of a sine on a bin: the levels of the Blackman window', async () => {
    // 64 periods in 1024 frames at 32768 Hz: 2048 Hz, bin 64.
    const size = 1024, bin = 64;
    const data = await analyse(4096, tone(bin * RATE / size), (analyser) => {
        const data = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(data);
        return data;
    }, {fftSize: size, smoothingTimeConstant: 0});
    assertEqual(data.length, 512);
    // A sine of amplitude 1 through the window 0.42 - 0.5 cos + 0.08 cos: half of
    // 0.42 on its bin, half of 0.25 on the two beside it, half of 0.04 on the next.
    assertClose(data[bin], decibels(0.21), 0.01, 'the bin');
    assertClose(data[bin - 1], decibels(0.125), 0.01, 'one below');
    assertClose(data[bin + 1], decibels(0.125), 0.01, 'one above');
    assertClose(data[bin - 2], decibels(0.02), 0.01, 'two below');
    assertClose(data[bin + 2], decibels(0.02), 0.01, 'two above');
    for (const k of [0, 10, bin - 4, bin + 4, 300, 511]) assert(data[k] < -100, `bin ${k} is empty: ${data[k]} dB`);
});

test('frequency data of a mix of tones matches the transform of the standard', async () => {
    const size = 2048, frames = 8192;
    const {data, time} = await analyse(frames, (context) => {
        const sum = context.createGain();
        tone(1000.5, 0.5)(context).connect(sum);
        tone(3333, 0.25)(context).connect(sum);
        tone(12000, 0.125)(context).connect(sum);
        return sum;
    }, (analyser) => {
        const data = new Float32Array(analyser.frequencyBinCount), time = new Float32Array(size);
        analyser.getFloatFrequencyData(data);
        analyser.getFloatTimeDomainData(time);
        return {data, time};
    }, {fftSize: size, smoothingTimeConstant: 0});
    const bins = [61, 62, 63, 64, 207, 208, 209, 749, 750, 751];
    spectrum(time, bins).forEach((magnitude, index) => {
        assert(decibels(magnitude) > -60, 'a bin with a level');
        assertClose(data[bins[index]], decibels(magnitude), 0.01, `bin ${bins[index]}`);
    });
});

test('byte frequency data: decibels between minDecibels and maxDecibels as 0 to 255', async () => {
    const size = 256, bin = 20;
    const {floats, bytes} = await analyse(1024, tone(bin * RATE / size, 0.1), (analyser) => {
        const floats = new Float32Array(128), bytes = new Uint8Array(128);
        // Both in the same render quantum: the same spectrum.
        analyser.getFloatFrequencyData(floats);
        analyser.getByteFrequencyData(bytes);
        return {floats, bytes};
    }, {fftSize: size, smoothingTimeConstant: 0, minDecibels: -70, maxDecibels: -20});
    assertClose(floats[bin], decibels(0.021), 0.01, 'the bin in dB');
    // b[k] = floor(255 / (max - min) * (dB - min)), kept in 0 to 255.
    for (let k = 0; k < 128; k++) {
        const expected = Math.max(0, Math.min(255, Math.floor(255 / 50 * (floats[k] + 70))));
        // A float that lies on a step may fall to either side.
        assert(Math.abs(bytes[k] - expected) <= 1, `byte ${k}: ${bytes[k]}, expected ${expected}`);
    }
    assertEqual(bytes[bin], Math.floor(255 / 50 * (decibels(0.021) + 70)), 'the bin');
    assertEqual([bytes[0], bytes[100]], [0, 0], 'empty bins');
});

test('silence is minus infinity in dB and 0 in bytes', async () => {
    const {floats, bytes} = await analyse(512, (context) => context.createGain(), (analyser) => {
        const floats = new Float32Array(16), bytes = new Uint8Array(16).fill(7);
        analyser.getFloatFrequencyData(floats);
        analyser.getByteFrequencyData(bytes);
        return {floats, bytes};
    }, {fftSize: 32});
    assert(floats.every((value) => value === -Infinity), `floats: ${floats[0]}`);
    assert(bytes.every((value) => value === 0), 'bytes');
});

test('smoothing over time: each new spectrum is mixed with the one before', async () => {
    // X'[k] = t X'-1[k] + (1 - t) |X[k]|, with X'-1 = 0 at first.
    const size = 256, bin = 16, t = 0.5;
    const context = new OfflineAudioContext(1, 4096, RATE);
    const analyser = new AnalyserNode(context, {fftSize: size, smoothingTimeConstant: t});
    tone(bin * RATE / size)(context).connect(analyser);
    const seen = [];
    const read = () => {
        const data = new Float32Array(128);
        analyser.getFloatFrequencyData(data);
        seen.push(data[bin]);
        // Again in the same render quantum: the same data, not smoothed once more.
        analyser.getFloatFrequencyData(data);
        seen.push(data[bin]);
    };
    for (const frame of [1024, 2048, 3072]) context.suspend(frame / RATE).then(() => { read(); context.resume(); });
    await context.startRendering();
    assertClose(seen[0], decibels(0.5 * 0.21), 0.01, 'first');
    assertClose(seen[1], seen[0], 0, 'first, again');
    assertClose(seen[2], decibels(0.75 * 0.21), 0.01, 'second');
    assertClose(seen[3], seen[2], 0, 'second, again');
    assertClose(seen[4], decibels(0.875 * 0.21), 0.01, 'third');
});

test('fftSize can change while the node plays', async () => {
    const result = await analyse(2048, tone(1024), (analyser) => {
        const first = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(first);
        analyser.fftSize = 512;
        const second = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(second);
        return {first, second};
    }, {fftSize: 128, smoothingTimeConstant: 0});
    // 1024 Hz is bin 4 of 128 and bin 16 of 512.
    assertClose(result.first[4], decibels(0.21), 0.01, 'bin 4 of 128');
    assertEqual(result.second.length, 256);
    assertClose(result.second[16], decibels(0.21), 0.01, 'bin 16 of 512');
});
