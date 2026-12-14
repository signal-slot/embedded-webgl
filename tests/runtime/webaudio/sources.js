// The source nodes: OscillatorNode with PeriodicWave, AudioBufferSourceNode,
// ConstantSourceNode, and the `ended` event.
//
// Tolerances, and why:
//  - A sine is computed for each sample, in double precision: it differs
//    from Math.sin() by the rounding to float, 1e-6 here.
//  - Every other waveform is read from a table of 4096 samples for a
//    period, with a straight line between two samples.  For partial k that
//    is wrong by at most (2 pi k / 4096)^2 / 8 of its amplitude: 2e-5 for
//    k = 8.  The table is made by a float FFT (about 1e-6).  1e-4 is used
//    for waves of up to 8 partials.
//  - How the waveform is kept below half the sample rate is left to the
//    implementation by the standard.  Here: the partials above it are left
//    out, and at most a third of an octave below it as well
//    (docs/webaudio.md).  The tests of that check what must hold however it
//    is done.
'use strict';

const RATE = 48000;
const TAU = 2 * Math.PI;

// The amplitude and the phase of the component of `data` with `cycles`
// periods in the frames [from, from + length): one bin of a Fourier transform.
const component = (data, cycles, from, length) => {
    let re = 0, im = 0;
    for (let n = 0; n < length; n++) {
        re += data[from + n] * Math.cos(TAU * cycles * n / length);
        im += data[from + n] * Math.sin(TAU * cycles * n / length);
    }
    return {amplitude: 2 * Math.hypot(re, im) / length, sine: 2 * im / length, cosine: 2 * re / length};
};
const peak = (data, from = 0, to = data.length) => {
    let most = 0;
    for (let n = from; n < to; n++) most = Math.max(most, Math.abs(data[n]));
    return most;
};

const renderOscillator = async (length, setup) => (await renderAudio(1, length, RATE, (context) => {
    const oscillator = context.createOscillator();
    oscillator.connect(context.destination);
    setup(oscillator, context);
}))[0];

test('sine: frequency, amplitude, and a phase of 0 where it starts', async () => {
    const data = await renderOscillator(4800, (oscillator) => {
        assertEqual([oscillator.type, oscillator.frequency.value, oscillator.detune.value], ['sine', 440, 0]);
        oscillator.start();
    });
    assertSamples(data, (n) => Math.sin(TAU * 440 * n / RATE), 1e-6, 'sine of 440 Hz');
    assertEqual(data[0], 0, 'phase at the start');
});

test('an oscillator is silent before start and after stop, and its phase is 0 at the start frame', async () => {
    const data = await renderOscillator(4096, (oscillator) => {
        oscillator.frequency.value = 1000;
        oscillator.start(1000 / RATE);
        oscillator.stop(3000 / RATE);
    });
    assertSamples(data, (n) => n < 1000 || n >= 3000 ? 0 : Math.sin(TAU * 1000 * (n - 1000) / RATE), 1e-6, 'start and stop');
});

test('detune and frequency give the computed frequency', async () => {
    // computedOscFrequency = frequency * pow(2, detune / 1200)
    const data = await renderOscillator(2048, (oscillator) => {
        oscillator.frequency.value = 300;
        oscillator.detune.value = 700;
        oscillator.start();
    });
    const hertz = 300 * Math.pow(2, 700 / 1200);
    assertSamples(data, (n) => Math.sin(TAU * hertz * n / RATE), 2e-5, 'detuned');
});

test('the phase follows the frequency sample by sample', async () => {
    // An a-rate ramp of the frequency: the phase is the sum of the frequencies so far.
    const data = await renderOscillator(4096, (oscillator) => {
        oscillator.frequency.setValueAtTime(200, 0);
        oscillator.frequency.linearRampToValueAtTime(2000, 4096 / RATE);
        oscillator.start();
    });
    let phase = 0;
    const expected = new Float64Array(4096);
    for (let n = 0; n < 4096; n++) {
        expected[n] = Math.sin(TAU * phase);
        phase += Math.fround(200 + 1800 * n / 4096) / RATE;
    }
    assertSamples(data, expected, 1e-5, 'sweep');
});

test('a negative frequency runs the phase backwards', async () => {
    const data = await renderOscillator(1024, (oscillator) => {
        oscillator.frequency.value = -500;
        oscillator.start();
    });
    assertSamples(data, (n) => -Math.sin(TAU * 500 * n / RATE), 1e-6, 'negative frequency');
});

// The Fourier series of the standard for the types
// (https://webaudio.github.io/web-audio-api/#oscillator-coefficients).
const series = {
    square: (k) => 2 / (k * Math.PI) * (1 - Math.pow(-1, k)),
    sawtooth: (k) => Math.pow(-1, k + 1) * 2 / (k * Math.PI),
    triangle: (k) => 8 * Math.sin(k * Math.PI / 2) / Math.pow(Math.PI * k, 2),
};
for (const type of Object.keys(series)) {
    test(`${type}: the partials of the standard's series, and none above half the sample rate`, async () => {
        // 100 periods of 1500 Hz in 3200 frames.  Half the sample rate is
        // at partial 16; an implementation may leave out the highest ones.
        const length = 3200, cycles = 100, hertz = RATE * cycles / length;
        const data = await renderOscillator(length + 128, (oscillator) => {
            oscillator.type = type;
            oscillator.frequency.value = hertz;
            oscillator.start();
        });
        // The wave is normalized: its largest value is 1.  The scale is that
        // of the wave with all partials; with fewer of them the overshoot at a
        // step falls on other samples, so allow 1%.
        const most = peak(data);
        assert(most <= 1.01 && most > 0.8, `largest value ${most}`);
        // The partials are in the proportions of the series, with the sign of a sine series.
        const first = component(data, cycles, 0, length);
        assert(first.sine > 0.5 && Math.abs(first.cosine) < 1e-4, `the fundamental is a sine: ${first.sine}, ${first.cosine}`);
        const scale = first.sine / series[type](1);
        for (let k = 2; k <= 12; k++) {
            const partial = component(data, cycles * k, 0, length);
            assertClose(partial.sine, scale * series[type](k), 2e-4, `partial ${k}`);
            assertClose(partial.cosine, 0, 2e-4, `partial ${k}, cosine`);
        }
        // What is not a partial would be an alias of one above half the
        // sample rate (partial 17 would come back as 15 * 1500 Hz, on a
        // partial; so measure with a frequency where it would not).
    });
}

test('sawtooth: no alias of a partial above half the sample rate', async () => {
    // 1300 Hz: 13 periods in 480 frames.  Partial 19 (24700 Hz) would
    // come back at 23300 Hz, which is 233 periods and no partial (233 / 13).
    const length = 4800, cycles = 130;
    const data = await renderOscillator(length, (oscillator) => {
        oscillator.type = 'sawtooth';
        oscillator.frequency.value = RATE * cycles / length;
        oscillator.start();
    });
    const fundamental = component(data, cycles, 0, length).amplitude;
    for (const partial of [19, 20, 21, 25, 30]) {
        const alias = length - (cycles * partial) % length;
        const level = component(data, alias, 0, length).amplitude;
        // -80 dB below the fundamental: the error of the table, not a partial (1/19 would be -26 dB).
        assert(level < fundamental * 1e-4, `alias of partial ${partial}: ${level} with a fundamental of ${fundamental}`);
    }
    // And the partials up to a third of an octave below half the sample rate are there.
    const highest = Math.floor(RATE / 2 / Math.pow(2, 1 / 3) / 1300);
    assertClose(component(data, cycles * highest, 0, length).amplitude, fundamental / highest, fundamental * 1e-3, `partial ${highest}`);
});

test('a PeriodicWave without normalization is the Fourier sum of its coefficients', async () => {
    const real = [0, 0.5, 0, -0.25, 0.125, 0, 0, 0.0625, -0.03];
    const imag = [0, 0.25, -0.5, 0, 0.3, 0.1, 0, 0, 0.2];
    const hertz = 441;
    const data = await renderOscillator(4096, (oscillator, context) => {
        oscillator.setPeriodicWave(context.createPeriodicWave(real, imag, {disableNormalization: true}));
        assertEqual(oscillator.type, 'custom');
        oscillator.frequency.value = hertz;
        oscillator.start();
    });
    // x(t) = sum of real[k] cos(2 pi k t) + imag[k] sin(2 pi k t); real[0] and imag[0] are ignored.
    assertSamples(data, (n) => {
        let sum = 0;
        for (let k = 1; k < real.length; k++) sum += real[k] * Math.cos(TAU * k * hertz * n / RATE) + imag[k] * Math.sin(TAU * k * hertz * n / RATE);
        return sum;
    }, 1e-4, 'Fourier sum');
});

test('a PeriodicWave is normalized to a largest value of 1 unless told not to', async () => {
    const real = new Float32Array([0, 0.5, 0.25, 0]), imag = new Float32Array([0, 2, 0, -1]);
    const render = (constraints) => renderOscillator(4800, (oscillator, context) => {
        oscillator.setPeriodicWave(new PeriodicWave(context, {real, imag, ...constraints}));
        oscillator.frequency.value = 100;
        oscillator.start();
    });
    const plain = await render({disableNormalization: true}), normalized = await render({});
    // 10 periods of 480 frames: the largest sample is the largest of the wave to within its slope over a frame.
    const scale = 1 / peak(plain);
    assertClose(peak(normalized), 1, 1e-3, 'largest value');
    assertSamples(normalized, (n) => plain[n] * scale, 2e-3, 'the same wave, scaled');
    // The coefficient at index 0 (a constant) is ignored.
    const offset = await renderOscillator(480, (oscillator, context) => {
        oscillator.setPeriodicWave(context.createPeriodicWave([5, 0], [0, 1], {disableNormalization: true}));
        oscillator.frequency.value = 100;
        oscillator.start();
    });
    assertSamples(offset, (n) => Math.sin(TAU * 100 * n / RATE), 1e-4, 'no constant part');
});

test('the type of an oscillator can change while it plays', async () => {
    const data = await renderOscillator(1024, (oscillator, context) => {
        oscillator.type = 'square';
        oscillator.frequency.value = 375; // a period of 128 frames
        oscillator.start();
        context.suspend(512 / RATE).then(() => { oscillator.type = 'sine'; context.resume(); });
    });
    assert(Math.abs(data[32]) > 0.8 && Math.abs(data[20]) > 0.8, 'a square first');
    assertSamples(data, (n) => Math.sin(TAU * 375 * n / RATE), 1e-6, 'then a sine, with the phase kept', 512);
});

// ------------------------------------------------- AudioBufferSourceNode

const ramp = (length) => Array.from({length}, (unused, n) => n + 1);
const renderSource = async (length, samples, setup, rate = RATE, bufferRate = rate) => (await renderAudio(1, length, rate, (context) => {
    const buffer = context.createBuffer(1, samples.length, bufferRate);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    setup(source, context);
}))[0];

test('a buffer plays once, sample for sample, from its start time', async () => {
    const data = await renderSource(1024, ramp(300), (source) => { source.start(200 / RATE); });
    assertSamples(data, (n) => n >= 200 && n < 500 ? n - 199 : 0, 0, 'one-shot');
});

test('start(when, offset, duration)', async () => {
    const data = await renderSource(1024, ramp(600), (source) => { source.start(100 / RATE, 50 / RATE, 200 / RATE); });
    assertSamples(data, (n) => n >= 100 && n < 300 ? n - 100 + 51 : 0, 0, 'offset and duration');
});

test('stop(when) ends the playback', async () => {
    const data = await renderSource(1024, ramp(900), (source) => { source.start(0); source.stop(400 / RATE); });
    assertSamples(data, (n) => n < 400 ? n + 1 : 0, 0, 'stop');
});

test('loop over the whole buffer', async () => {
    const data = await renderSource(1024, ramp(100), (source) => { source.loop = true; source.start(); });
    assertSamples(data, (n) => n % 100 + 1, 0, 'loop');
});

test('loopStart and loopEnd', async () => {
    // The playhead runs to loopEnd, then goes round between loopStart and loopEnd.
    const data = await renderSource(1024, ramp(100), (source) => {
        source.loop = true;
        source.loopStart = 20 / RATE;
        source.loopEnd = 60 / RATE;
        assertEqual([source.loop, source.loopStart, source.loopEnd], [true, 20 / RATE, 60 / RATE]);
        source.start();
    });
    assertSamples(data, (n) => n < 60 ? n + 1 : 20 + (n - 60) % 40 + 1, 0, 'loop points');
});

test('a loop started with an offset inside it, and behind it', async () => {
    const inside = await renderSource(512, ramp(100), (source) => {
        source.loop = true;
        source.loopStart = 20 / RATE;
        source.loopEnd = 60 / RATE;
        source.start(0, 40 / RATE);
    });
    assertSamples(inside, (n) => n < 20 ? 40 + n + 1 : 20 + (n - 20) % 40 + 1, 0, 'offset inside the loop');
    // The playback algorithm of the standard: the playhead starts at loopEnd
    // ("if offset >= actualLoopEnd, offset = actualLoopEnd"), and it has not
    // "entered the loop" there, so it runs on to the end of the buffer.
    const behind = await renderSource(512, ramp(100), (source) => {
        source.loop = true;
        source.loopStart = 20 / RATE;
        source.loopEnd = 60 / RATE;
        source.start(0, 80 / RATE);
    });
    assertSamples(behind, (n) => n < 40 ? 60 + n + 1 : 0, 0, 'offset behind the loop');
});

test('loop points that make no loop mean the whole buffer', async () => {
    // "If loopStart >= loopEnd, looping uses the whole buffer"; the default of both is 0.
    const data = await renderSource(512, ramp(100), (source) => {
        source.loop = true;
        source.loopStart = 70 / RATE;
        source.loopEnd = 30 / RATE;
        source.start();
    });
    assertSamples(data, (n) => n % 100 + 1, 0, 'whole buffer');
});

test('a loop with a duration stops after that much of the buffer was played', async () => {
    const data = await renderSource(1024, ramp(100), (source) => { source.loop = true; source.start(0, 0, 250 / RATE); });
    assertSamples(data, (n) => n < 250 ? n % 100 + 1 : 0, 0, 'loop with a duration');
});

test('playbackRate 2 and 0.5', async () => {
    const twice = await renderSource(512, ramp(400), (source) => { source.playbackRate.value = 2; source.start(); });
    assertSamples(twice, (n) => n < 200 ? 2 * n + 1 : 0, 0, 'twice as fast');
    // Between two frames of the buffer: a straight line (the standard leaves the method open).
    const half = await renderSource(512, ramp(200), (source) => { source.playbackRate.value = 0.5; source.start(); });
    assertSamples(half, (n) => n / 2 + 1, 1e-5, 'half as fast', 0, 399);
    assertSamples(half, () => 0, 0, 'after the end', 400);
});

test('detune 1200 doubles the rate, and both multiply', async () => {
    // computedPlaybackRate = playbackRate * pow(2, detune / 1200)
    const data = await renderSource(512, ramp(500), (source) => {
        source.detune.value = 1200;
        source.playbackRate.value = 1.5;
        source.start();
    });
    assertSamples(data, (n) => 3 * n < 500 ? 3 * n + 1 : 0, 1e-4, 'three times as fast', 0, 512);
});

test('a duration is in seconds of the buffer, not of the output', async () => {
    const data = await renderSource(512, ramp(400), (source) => { source.playbackRate.value = 2; source.start(0, 0, 100 / RATE); });
    assertSamples(data, (n) => n < 50 ? 2 * n + 1 : 0, 0, 'duration at twice the speed');
});

test('playbackRate is k-rate: a change counts from the next render quantum', async () => {
    const data = await renderSource(512, ramp(1000), (source) => {
        source.playbackRate.setValueAtTime(1, 0);
        source.playbackRate.setValueAtTime(2, 100 / RATE); // inside the first quantum
        source.start();
    });
    assertSamples(data, (n) => n < 128 ? n + 1 : 128 + 2 * (n - 128) + 1, 0, 'k-rate');
});

test('a negative rate plays backwards', async () => {
    const data = await renderSource(512, ramp(300), (source) => { source.playbackRate.value = -1; source.start(0, 200 / RATE); });
    assertSamples(data, (n) => n <= 200 ? 200 - n + 1 : 0, 0, 'backwards');
    const loop = await renderSource(512, ramp(100), (source) => {
        source.playbackRate.value = -1;
        source.loop = true;
        source.loopStart = 20 / RATE;
        source.loopEnd = 60 / RATE;
        source.start(0, 40 / RATE);
    });
    // Down from frame 40 to 20, then round from just below 60.
    assertSamples(loop, (n) => n <= 20 ? 40 - n + 1 : 60 - (n - 20) % 40 + 1 - (((n - 20) % 40) === 0 ? 40 : 0), 0, 'backwards in a loop');
});

test('a buffer of another sample rate plays at its own speed', async () => {
    // A buffer of 24000 Hz in a context of 48000 Hz: each frame lasts two.
    const data = await renderSource(512, ramp(100), (source) => { source.start(); }, RATE, RATE / 2);
    assertSamples(data, (n) => n / 2 + 1, 1e-5, 'half the sample rate', 0, 199);
    assertSamples(data, () => 0, 0, 'after the end', 200);
    // offset, duration and the loop points are in seconds.
    const loop = await renderSource(512, ramp(100), (source) => {
        source.loop = true;
        source.loopStart = 20 / (RATE / 2);
        source.loopEnd = 60 / (RATE / 2);
        source.start(0, 40 / (RATE / 2));
    }, RATE, RATE / 2);
    assertSamples(loop, (n) => 40 + n / 2 + 1, 1e-5, 'offset in seconds', 0, 39);
    assertEqual(loop[40 + 80], 21, 'the second round begins at loopStart');
});

test('a stereo buffer plays both channels, a mono buffer one', async () => {
    const [left, right] = await renderAudio(2, 256, RATE, (context) => {
        const source = bufferSource(context, [1, 2, 3], [-1, -2, -3]);
        assertEqual([source.channelCount, source.channelCountMode, source.numberOfInputs, source.numberOfOutputs], [2, 'max', 0, 1]);
        source.connect(context.destination);
        source.start(1 / RATE);
    });
    assertEqual([Array.from(left.subarray(0, 5)), Array.from(right.subarray(0, 5))], [[0, 1, 2, 3, 0], [0, -1, -2, -3, 0]]);
});

test('the node plays the samples the buffer had when it was started', async () => {
    // "Acquire the content": a later change of the arrays is not heard by a node that plays.
    const data = await renderSource(256, [1, 1, 1, 1], (source, context) => {
        source.start();
        source.buffer.getChannelData(0).fill(7);
        // A node started now hears the change.
        const second = context.createBufferSource();
        second.buffer = source.buffer;
        second.connect(context.destination);
        second.start(8 / RATE);
    });
    assertEqual(Array.from(data.subarray(0, 14)), [1, 1, 1, 1, 0, 0, 0, 0, 7, 7, 7, 7, 0, 0]);
});

test('a source without a buffer is silent and ends', async () => {
    let ended = false;
    const [data] = await renderAudio(1, 256, RATE, (context) => {
        const source = context.createBufferSource();
        assertEqual(source.buffer, null);
        source.onended = () => { ended = true; };
        source.connect(context.destination);
        source.start();
    });
    assertSamples(data, () => 0, 0, 'silence');
    await sleep(0);
    assert(ended, 'ended');
});

test('ConstantSourceNode gives its offset between start and stop', async () => {
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        const source = context.createConstantSource();
        assertEqual([source.offset.value, source.numberOfInputs, source.numberOfOutputs, source.channelCount], [1, 0, 1, 2]);
        source.offset.value = 0.75;
        source.connect(context.destination);
        source.start(100 / RATE);
        source.stop(300 / RATE);
    });
    assertSamples(data, (n) => n >= 100 && n < 300 ? 0.75 : 0, 0, 'constant source');
    const [fromOptions] = await renderAudio(1, 128, RATE, (context) => {
        const source = new ConstantSourceNode(context, {offset: -0.5});
        source.connect(context.destination);
        source.start();
    });
    assertSamples(fromOptions, () => -0.5, 0, 'offset of the options');
});

test('ended is sent once to each source that stopped, played out or was never heard', async () => {
    const log = [];
    await renderAudio(1, 4096, RATE, (context) => {
        const oscillator = context.createOscillator();
        oscillator.connect(context.destination);
        oscillator.addEventListener('ended', (event) => { log.push(`oscillator ${event.type} ${event.target === oscillator}`); });
        oscillator.start();
        oscillator.stop(1000 / RATE);
        const buffer = bufferSource(context, ramp(500));
        buffer.connect(context.destination);
        buffer.onended = () => { log.push('buffer'); };
        buffer.start();
        // Not connected to anything: it still ends.
        const constant = context.createConstantSource();
        constant.onended = () => { log.push('constant'); };
        constant.start(0);
        constant.stop(2000 / RATE);
        // Never stopped: no event.
        const forever = context.createConstantSource();
        forever.onended = () => { log.push('forever'); };
        forever.start();
        // Stopped after the end of the rendering: no event.
        const late = context.createConstantSource();
        late.onended = () => { log.push('late'); };
        late.start();
        late.stop(1);
    });
    await sleep(10);
    assertEqual(log.sort(), ['buffer', 'constant', 'oscillator ended true']);
});

test('what the sources refuse', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const oscillator = context.createOscillator();
    assertThrows('InvalidStateError', () => oscillator.stop(), 'stop before start');
    assertThrows('RangeError', () => oscillator.start(-1));
    assertThrows('TypeError', () => oscillator.start(NaN));
    oscillator.start();
    assertThrows('InvalidStateError', () => oscillator.start(), 'start twice');
    assertThrows('RangeError', () => oscillator.stop(-1));
    oscillator.stop(1);
    oscillator.stop(2); // again: allowed
    assertThrows('InvalidStateError', () => { oscillator.type = 'custom'; });
    oscillator.type = 'nothing'; // not of the enum: ignored
    assertEqual(oscillator.type, 'sine');
    assertThrows('InvalidStateError', () => new OscillatorNode(context, {type: 'custom'}));
    assertThrows('TypeError', () => new OscillatorNode(context, {type: 'round'}));
    assertThrows('TypeError', () => oscillator.setPeriodicWave({}));
    assertThrows('IndexSizeError', () => context.createPeriodicWave([0, 1], [0, 1, 2]));
    assertThrows('IndexSizeError', () => context.createPeriodicWave([0], [0]));
    assertThrows('TypeError', () => context.createPeriodicWave([0, NaN], [0, 1]));
    assertThrows('TypeError', () => new OscillatorNode());
    assertThrows('TypeError', () => new OscillatorNode({}));

    const source = context.createBufferSource();
    assertThrows('RangeError', () => source.start(0, -1));
    assertThrows('RangeError', () => source.start(0, 0, -1));
    assertThrows('TypeError', () => { source.buffer = {}; });
    source.buffer = context.createBuffer(1, 10, RATE);
    assertThrows('InvalidStateError', () => { source.buffer = context.createBuffer(1, 10, RATE); }, 'a second buffer');
    source.buffer = null; // allowed
    assertThrows('InvalidStateError', () => { source.buffer = context.createBuffer(1, 10, RATE); }, 'a buffer after null');
    assertThrows('TypeError', () => { source.loopStart = NaN; });
    source.start(0, 0, 0);
    assertThrows('InvalidStateError', () => source.start());
    assertThrows('TypeError', () => new AudioScheduledSourceNode());
});

test('the options of the constructors', async () => {
    const [data] = await renderAudio(1, 256, RATE, (context) => {
        const buffer = new AudioBuffer({length: 100, sampleRate: RATE});
        buffer.getChannelData(0).set(ramp(100));
        const source = new AudioBufferSourceNode(context, {buffer, loop: true, loopStart: 10 / RATE, loopEnd: 20 / RATE, playbackRate: 2, detune: 0});
        assertEqual([source.loop, source.playbackRate.value, source.buffer === buffer], [true, 2, true]);
        source.connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => n < 10 ? 2 * n + 1 : 10 + (2 * n - 20) % 10 + 1, 0, 'AudioBufferSourceNode');
    const [tone] = await renderAudio(1, 256, RATE, (context) => {
        const oscillator = new OscillatorNode(context, {frequency: 1000, detune: 1200, type: 'sine'});
        oscillator.connect(context.destination);
        oscillator.start();
    });
    assertSamples(tone, (n) => Math.sin(TAU * 2000 * n / RATE), 1e-5, 'OscillatorNode');
    const [wave] = await renderAudio(1, 256, RATE, (context) => {
        const periodicWave = new PeriodicWave(context, {imag: [0, 0, 1], disableNormalization: true});
        const oscillator = new OscillatorNode(context, {frequency: 500, periodicWave});
        assertEqual(oscillator.type, 'custom');
        oscillator.connect(context.destination);
        oscillator.start();
    });
    assertSamples(wave, (n) => Math.sin(TAU * 1000 * n / RATE), 1e-4, 'periodicWave of the options');
});
