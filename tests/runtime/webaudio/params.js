// AudioParam: every automation method, checked at each sample against the
// formulas of the standard (https://webaudio.github.io/web-audio-api/#AudioParam).
//
// The param is the `offset` of a ConstantSourceNode, so the destination
// receives the value of the param itself.  The times are whole frames at
// 8000 Hz, so that the frame where an event begins is exact.
//
// Tolerance: the param is computed in double precision and stored as float,
// so a sample differs from the formula by a rounding to float (about 6e-8
// of the value).  1e-6 allows for that with values up to 10.
'use strict';

const RATE = 8000, LENGTH = 4096, TOLERANCE = 1e-6;
const seconds = (frame) => frame / RATE;

// Renders the offset of a constant source after schedule(param, context).
const renderParam = async (schedule, length = LENGTH) => (await renderAudio(1, length, RATE, (context) => {
    const source = context.createConstantSource();
    source.connect(context.destination);
    schedule(source.offset, context, source);
    source.start();
}))[0];

test('value without automation', async () => {
    const data = await renderParam((param) => { param.value = 0.25; });
    assertSamples(data, () => 0.25, 0, 'value');
});

test('setValueAtTime changes the value at its frame', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.5, seconds(1000));
        param.setValueAtTime(-2, seconds(1001));
        param.setValueAtTime(3, seconds(2000));
    });
    assertSamples(data, (n) => n < 1000 ? 1 : n < 1001 ? 0.5 : n < 2000 ? -2 : 3, 0, 'setValueAtTime');
});

test('setValueAtTime between two frames counts from the next frame', async () => {
    const data = await renderParam((param) => { param.setValueAtTime(0.5, seconds(1000.5)); });
    assertSamples(data, (n) => n <= 1000 ? 1 : 0.5, 0, 'setValueAtTime');
});

test('linearRampToValueAtTime', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.25, seconds(500));
        param.linearRampToValueAtTime(2, seconds(1500));
        param.linearRampToValueAtTime(-1, seconds(3000));
    });
    assertSamples(data, (n) => n < 500 ? 1 : n < 1500 ? 0.25 + 1.75 * (n - 500) / 1000 : n < 3000 ? 2 - 3 * (n - 1500) / 1500 : -1, TOLERANCE, 'linear ramp');
    assertEqual(data[1500], 2, 'the end of a ramp is exact');
    assertEqual(data[3000], -1, 'the end of a ramp is exact');
});

test('a ramp without an event before it starts from the value of the param at time 0', async () => {
    const data = await renderParam((param) => {
        param.value = 0.5;
        param.linearRampToValueAtTime(1.5, seconds(2000));
    });
    assertSamples(data, (n) => n < 2000 ? 0.5 + n / 2000 : 1.5, TOLERANCE, 'linear ramp from time 0');
});

test('exponentialRampToValueAtTime', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.01, seconds(256));
        param.exponentialRampToValueAtTime(4, seconds(2256));
        param.exponentialRampToValueAtTime(0.5, seconds(3256));
    });
    assertSamples(data, (n) => n < 256 ? 1 : n < 2256 ? 0.01 * Math.pow(400, (n - 256) / 2000) : n < 3256 ? 4 * Math.pow(0.125, (n - 2256) / 1000) : 0.5, 4 * TOLERANCE, 'exponential ramp');
});

test('exponentialRampToValueAtTime from a value of the other sign holds the old value', async () => {
    // "If V0 and V1 have opposite signs or if V0 is zero, then v(t) = V0 for T0 <= t < T1."
    const data = await renderParam((param) => {
        param.setValueAtTime(-1, 0);
        param.exponentialRampToValueAtTime(2, seconds(1000));
    });
    assertSamples(data, (n) => n < 1000 ? -1 : 2, 0, 'exponential ramp across zero');
});

test('setTargetAtTime', async () => {
    const tau = 0.05;
    const data = await renderParam((param) => {
        param.setValueAtTime(2, 0);
        param.setTargetAtTime(-1, seconds(640), tau);
    });
    assertSamples(data, (n) => n < 640 ? 2 : -1 + 3 * Math.exp(-seconds(n - 640) / tau), TOLERANCE, 'setTargetAtTime');
});

test('setTargetAtTime with a time constant of 0 jumps to the target', async () => {
    const data = await renderParam((param) => { param.setTargetAtTime(0.25, seconds(700), 0); });
    assertSamples(data, (n) => n < 700 ? 1 : 0.25, 0, 'setTargetAtTime');
});

// "If the preceding event is a SetTarget event, T0 and V0 are chosen from the
// current time and value of SetTarget automation": the three cases.
test('a ramp after a setTargetAtTime that has not started replaces it', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.5, 0);
        param.setTargetAtTime(1, seconds(1000), 0.1);
        param.linearRampToValueAtTime(3, seconds(2000));
    });
    // T0 is the time of the SetTarget and V0 the value just before it.
    assertSamples(data, (n) => n < 1000 ? 0.5 : n < 2000 ? 0.5 + 2.5 * (n - 1000) / 1000 : 3, TOLERANCE, 'ramp');
});

test('a ramp after a setTargetAtTime that has started continues from where the approach is', async () => {
    const tau = 0.1, context = new OfflineAudioContext(1, LENGTH, RATE);
    const source = context.createConstantSource();
    source.connect(context.destination);
    source.offset.setValueAtTime(0, 0);
    source.offset.setTargetAtTime(1, 0, tau);
    source.start();
    // The ramp is added when the rendering is at frame 1024: T0 is that time.
    context.suspend(seconds(1024)).then(() => {
        source.offset.exponentialRampToValueAtTime(4, seconds(3024));
        context.resume();
    });
    const data = (await context.startRendering()).getChannelData(0);
    const reached = 1 - Math.exp(-seconds(1024) / tau);
    assertSamples(data, (n) => n < 1024 ? 1 - Math.exp(-seconds(n) / tau) : n < 3024 ? reached * Math.pow(4 / reached, (n - 1024) / 2000) : 4, 4 * TOLERANCE, 'ramp');
});

test('a ramp after a setTargetAtTime at the current time starts from the value there', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.25, 0);
        param.setTargetAtTime(1, 0, 0.1);
        param.linearRampToValueAtTime(3, seconds(2000));
        param.linearRampToValueAtTime(0, seconds(3000));
    });
    assertSamples(data, (n) => n < 2000 ? 0.25 + 2.75 * n / 2000 : n < 3000 ? 3 - 3 * (n - 2000) / 1000 : 0, TOLERANCE, 'ramp');
});

test('setValueCurveAtTime', async () => {
    const curve = [0, 1, -0.5, 0.25, 2];
    const start = 512, duration = 2000;
    const data = await renderParam((param) => {
        param.setValueCurveAtTime(curve, seconds(start), seconds(duration));
    });
    assertSamples(data, (n) => {
        if (n < start) return 1;
        if (n >= start + duration) return curve[curve.length - 1];
        // v(t) = V[k] + (V[k+1] - V[k]) * (position - k), with position = (N - 1) / duration * (t - start).
        const position = (curve.length - 1) * (n - start) / duration, k = Math.floor(position);
        return curve[k] + (curve[k + 1] - curve[k]) * (position - k);
    }, TOLERANCE, 'curve');
});

test('an event after a curve continues from its last value', async () => {
    const data = await renderParam((param) => {
        param.setValueCurveAtTime(new Float32Array([0.5, 2]), seconds(100), seconds(400));
        param.linearRampToValueAtTime(0, seconds(1500));
    });
    assertSamples(data, (n) => n < 100 ? 1 : n < 500 ? 0.5 + 1.5 * (n - 100) / 400 : n < 1500 ? 2 - 2 * (n - 500) / 1000 : 0, TOLERANCE, 'curve, then ramp');
});

test('cancelScheduledValues removes the events from its time on', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.5, seconds(500));
        param.setValueAtTime(0.75, seconds(1000));
        param.linearRampToValueAtTime(5, seconds(2000));
        param.cancelScheduledValues(seconds(1000));
    });
    assertSamples(data, (n) => n < 500 ? 1 : 0.5, 0, 'cancelScheduledValues');
});

test('cancelScheduledValues removes a curve that is under way at its time', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0.5, 0);
        param.setValueCurveAtTime([1, 2], seconds(500), seconds(1000));
        param.cancelScheduledValues(seconds(700));
    });
    assertSamples(data, () => 0.5, 0, 'cancelScheduledValues');
});

test('cancelAndHoldAtTime keeps the value a ramp has at that time', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0, 0);
        param.linearRampToValueAtTime(4, seconds(2000));
        param.setValueAtTime(9, seconds(3000));
        param.cancelAndHoldAtTime(seconds(500));
    });
    assertSamples(data, (n) => n < 500 ? 4 * n / 2000 : 1, TOLERANCE, 'cancelAndHoldAtTime, linear');
});

test('cancelAndHoldAtTime during an exponential ramp, a setTarget and a curve', async () => {
    let data = await renderParam((param) => {
        param.setValueAtTime(1, 0);
        param.exponentialRampToValueAtTime(16, seconds(2000));
        param.cancelAndHoldAtTime(seconds(1000));
    });
    assertSamples(data, (n) => Math.pow(16, Math.min(n, 1000) / 2000), 4 * TOLERANCE, 'exponential');
    data = await renderParam((param) => {
        param.setValueAtTime(1, 0);
        param.setTargetAtTime(0, seconds(100), 0.1);
        param.cancelAndHoldAtTime(seconds(900));
    });
    assertSamples(data, (n) => n < 100 ? 1 : Math.exp(-seconds(Math.min(n, 900) - 100) / 0.1), TOLERANCE, 'setTarget');
    data = await renderParam((param) => {
        param.setValueCurveAtTime([0, 1, 0], seconds(0), seconds(2000));
        param.cancelAndHoldAtTime(seconds(1500));
    });
    assertSamples(data, (n) => n <= 1000 ? n / 1000 : 1 - (Math.min(n, 1500) - 1000) / 1000, TOLERANCE, 'curve');
});

test('events can be added after cancelAndHoldAtTime', async () => {
    const data = await renderParam((param) => {
        param.setValueAtTime(0, 0);
        param.linearRampToValueAtTime(4, seconds(2000));
        param.cancelAndHoldAtTime(seconds(500));
        param.linearRampToValueAtTime(0, seconds(1500));
    });
    assertSamples(data, (n) => n < 500 ? n / 500 : n < 1500 ? 1 - (n - 500) / 1000 : 0, TOLERANCE, 'ramp after hold');
});

test('events given out of order are played in order of time', async () => {
    const data = await renderParam((param) => {
        param.linearRampToValueAtTime(2, seconds(3000));
        param.setValueAtTime(0, seconds(1000));
        param.setValueAtTime(0.5, seconds(500));
    });
    assertSamples(data, (n) => n < 500 ? 1 : n < 1000 ? 0.5 : n < 3000 ? 2 * (n - 1000) / 2000 : 2, TOLERANCE, 'order');
});

test('a k-rate param takes the value at the first frame of each render quantum', async () => {
    const data = await renderParam((param) => {
        param.automationRate = 'k-rate';
        param.setValueAtTime(0, 0);
        param.linearRampToValueAtTime(1, seconds(LENGTH));
    });
    assertSamples(data, (n) => Math.floor(n / 128) * 128 / LENGTH, TOLERANCE, 'k-rate');
});

test('an a-rate param adds what is connected to it, mixed down to one channel', async () => {
    const [data] = await renderAudio(1, 1024, RATE, (context) => {
        const source = context.createConstantSource();
        source.offset.value = 0.5;
        // A stereo input: the param gets the mean of the two channels.
        const input = bufferSource(context, Array.from({length: 1024}, (unused, n) => n / 1024), Array.from({length: 1024}, () => 1));
        input.connect(source.offset);
        source.connect(context.destination);
        source.start();
        input.start();
    });
    assertSamples(data, (n) => 0.5 + (n / 1024 + 1) / 2, TOLERANCE, 'input of a param');
});

test('a k-rate param uses the first frame of what is connected to it', async () => {
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        const source = context.createConstantSource();
        source.offset.value = 0;
        source.offset.automationRate = 'k-rate';
        const input = bufferSource(context, Array.from({length: 512}, (unused, n) => n));
        input.connect(source.offset);
        source.connect(context.destination);
        source.start();
        input.start();
    });
    assertSamples(data, (n) => Math.floor(n / 128) * 128, 0, 'input of a k-rate param');
});

test('the computed value is kept inside the range of the param', async () => {
    // The gain of a DynamicsCompressorNode would do; the pan of a
    // StereoPannerNode is simpler: [-1, 1].
    const [left, right] = await renderAudio(2, 256, RATE, (context) => {
        const source = context.createConstantSource();
        const panner = context.createStereoPanner();
        panner.pan.setValueAtTime(5, 0); // as 1: all to the right
        source.connect(panner).connect(context.destination);
        source.start();
    });
    assertSamples(left, () => 0, 1e-7, 'left');
    assertSamples(right, () => 1, 1e-7, 'right');
});

test('value reads the automation at the current time', async () => {
    const context = new OfflineAudioContext(1, 2048, RATE);
    const source = context.createConstantSource();
    source.offset.setValueAtTime(0, 0);
    source.offset.linearRampToValueAtTime(1, seconds(2048));
    source.connect(context.destination);
    source.start();
    let seen = null;
    context.suspend(seconds(1024)).then(() => { seen = source.offset.value; context.resume(); });
    await context.startRendering();
    assertClose(seen, 0.5, 1e-6, 'value in the middle of a ramp');
    assertClose(source.offset.value, 1, 1e-6, 'value at the end');
});

test('the attributes of a param', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const gain = context.createGain().gain;
    assertEqual([gain.defaultValue, gain.value, gain.automationRate], [1, 1, 'a-rate']);
    assert(gain.minValue < -3.4e38 && gain.maxValue > 3.4e38, 'range of a gain');
    const filter = context.createBiquadFilter();
    assertEqual([filter.frequency.defaultValue, filter.frequency.minValue, filter.frequency.maxValue], [350, 0, RATE / 2]);
    assertClose(filter.detune.maxValue, 1200 * Math.log2(3.4028234663852886e38), 1e-2, 'range of detune');
    const delay = context.createDelay(2.5).delayTime;
    assertEqual([delay.defaultValue, delay.minValue, delay.maxValue], [0, 0, 2.5]);
    const pan = context.createStereoPanner().pan;
    assertEqual([pan.minValue, pan.maxValue], [-1, 1]);
    const compressor = context.createDynamicsCompressor();
    assertEqual([compressor.threshold.defaultValue, compressor.knee.defaultValue, compressor.ratio.defaultValue], [-24, 30, 12]);
    assertClose(compressor.attack.defaultValue, 0.003, 1e-9, 'attack');
    assertEqual([compressor.release.defaultValue, compressor.threshold.automationRate], [0.25, 'k-rate']);
    const source = context.createBufferSource();
    assertEqual([source.playbackRate.automationRate, source.detune.automationRate], ['k-rate', 'k-rate']);
    // A method returns the param, so that calls can be chained.
    assert(gain.setValueAtTime(1, 0).linearRampToValueAtTime(0, 1).setTargetAtTime(0, 2, 1).cancelScheduledValues(3) === gain, 'chaining');
});

test('what the automation methods refuse', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const param = context.createGain().gain;
    assertThrows('RangeError', () => param.setValueAtTime(1, -1));
    assertThrows('RangeError', () => param.linearRampToValueAtTime(1, -1));
    assertThrows('RangeError', () => param.exponentialRampToValueAtTime(1, -1));
    assertThrows('RangeError', () => param.exponentialRampToValueAtTime(0, 1));
    assertThrows('RangeError', () => param.setTargetAtTime(1, -1, 1));
    assertThrows('RangeError', () => param.setTargetAtTime(1, 1, -1));
    assertThrows('RangeError', () => param.setValueCurveAtTime([1, 2], -1, 1));
    assertThrows('RangeError', () => param.setValueCurveAtTime([1, 2], 1, 0));
    assertThrows('RangeError', () => param.cancelScheduledValues(-1));
    assertThrows('RangeError', () => param.cancelAndHoldAtTime(-1));
    assertThrows('InvalidStateError', () => param.setValueCurveAtTime([1], 1, 1));
    assertThrows('TypeError', () => param.setValueAtTime(NaN, 1));
    assertThrows('TypeError', () => param.setValueAtTime(1, Infinity));
    assertThrows('TypeError', () => param.setValueAtTime(1));
    assertThrows('TypeError', () => param.setValueCurveAtTime([1, Infinity], 1, 1));
    assertThrows('TypeError', () => { param.value = NaN; });
    // Nothing may begin while a curve plays, and a curve may not cover another event.
    param.setValueCurveAtTime([1, 2, 3], 1, 1);
    assertThrows('NotSupportedError', () => param.setValueAtTime(1, 1.5));
    assertThrows('NotSupportedError', () => param.linearRampToValueAtTime(1, 1.5));
    assertThrows('NotSupportedError', () => param.exponentialRampToValueAtTime(1, 1.5));
    assertThrows('NotSupportedError', () => param.setTargetAtTime(1, 1.5, 1));
    assertThrows('NotSupportedError', () => param.setValueCurveAtTime([1, 2], 1.5, 1));
    assertThrows('NotSupportedError', () => param.setValueCurveAtTime([1, 2], 0.5, 1));
    param.setValueAtTime(1, 2); // at the end of the curve: allowed
    param.setValueAtTime(1, 3);
    assertThrows('NotSupportedError', () => param.setValueCurveAtTime([1, 2], 2.5, 1));
    // The rate of some params is fixed.
    const source = context.createBufferSource();
    assertThrows('InvalidStateError', () => { source.playbackRate.automationRate = 'a-rate'; });
    source.playbackRate.automationRate = 'k-rate'; // no change: allowed
    assertThrows('InvalidStateError', () => { context.createDynamicsCompressor().ratio.automationRate = 'a-rate'; });
    assertThrows('TypeError', () => new AudioParam());
});
