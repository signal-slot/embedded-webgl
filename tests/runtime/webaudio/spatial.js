// StereoPannerNode, PannerNode and AudioListener against the formulas of
// the standard (https://webaudio.github.io/web-audio-api/#Spatialization).
//
// The inputs are constants, so a result is the gain itself.  Tolerance
// 1e-6: the gains are computed in double precision and applied as floats.
'use strict';

const RATE = 48000, LENGTH = 256, TOLERANCE = 1e-6;
const HALF_PI = Math.PI / 2;

const constants = (context, values) => {
    const source = bufferSource(context, ...values.map((value) => new Array(LENGTH).fill(value)));
    source.start();
    return source;
};
// [left, right] of what make(context) gives for an input of constant channels.
const panned = async (input, make) => {
    const channels = await renderAudio(2, LENGTH, RATE, (context) => {
        constants(context, input).connect(make(context)).connect(context.destination);
    });
    return channels.map((data) => {
        assertSamples(data, () => data[0], 0, 'constant');
        return data[0];
    });
};
const assertPair = (actual, expected, what) => {
    assertClose(actual[0], expected[0], TOLERANCE, `${what}, left`);
    assertClose(actual[1], expected[1], TOLERANCE, `${what}, right`);
};

// ------------------------------------------------------ StereoPannerNode

test('StereoPannerNode: a mono input', async () => {
    // x = (pan + 1) / 2; left = in * cos(x pi / 2); right = in * sin(x pi / 2)
    for (const pan of [-1, -0.5, 0, 0.3, 1]) {
        const x = (pan + 1) / 2;
        assertPair(await panned([0.8], (context) => new StereoPannerNode(context, {pan})), [0.8 * Math.cos(x * HALF_PI), 0.8 * Math.sin(x * HALF_PI)], `pan ${pan}`);
    }
});

test('StereoPannerNode: a stereo input', async () => {
    const [L, R] = [0.6, -0.3];
    for (const pan of [-1, -0.5, 0, 0.3, 1]) {
        // pan <= 0: x = pan + 1, left = L + R cos, right = R sin.  Else x = pan, left = L cos, right = R + L sin.
        const x = pan <= 0 ? pan + 1 : pan, cos = Math.cos(x * HALF_PI), sin = Math.sin(x * HALF_PI);
        const expected = pan <= 0 ? [L + R * cos, R * sin] : [L * cos, R + L * sin];
        assertPair(await panned([L, R], (context) => new StereoPannerNode(context, {pan})), expected, `pan ${pan}`);
    }
});

test('StereoPannerNode: an a-rate pan, and the attributes', async () => {
    const [left, right] = await renderAudio(2, 512, RATE, (context) => {
        const source = bufferSource(context, new Array(512).fill(1));
        const panner = context.createStereoPanner();
        assertEqual([panner.pan.value, panner.channelCount, panner.channelCountMode, panner.numberOfInputs, panner.numberOfOutputs], [0, 2, 'clamped-max', 1, 1]);
        panner.pan.setValueAtTime(-1, 0);
        panner.pan.linearRampToValueAtTime(1, 512 / RATE);
        source.connect(panner).connect(context.destination);
        source.start();
    });
    assertSamples(left, (n) => Math.cos(n / 512 * HALF_PI), 1e-6, 'left');
    assertSamples(right, (n) => Math.sin(n / 512 * HALF_PI), 1e-6, 'right');
    const context = new OfflineAudioContext(2, 128, RATE);
    assertThrows('NotSupportedError', () => { context.createStereoPanner().channelCount = 3; });
    assertThrows('NotSupportedError', () => { context.createStereoPanner().channelCountMode = 'max'; });
    assertThrows('NotSupportedError', () => new StereoPannerNode(context, {channelCountMode: 'max'}));
});

// ------------------------------------------------------------ PannerNode

// The azimuth of the standard, for a listener that looks along -z with +y up, at the origin.
const azimuthOf = ([x, y, z]) => {
    const length = Math.hypot(x, z);
    if (length === 0) return 0;
    let azimuth = Math.acos(x / length) * 180 / Math.PI; // angle to the listener's right
    if (-z < 0) azimuth = 360 - azimuth;                   // behind
    azimuth = azimuth >= 0 && azimuth <= 270 ? 90 - azimuth : 450 - azimuth;
    void y;
    return azimuth;
};
// The gains of "equalpower" for an azimuth in degrees: [left, right] for the input [L, R] or [M].
const equalPower = (azimuth, input) => {
    azimuth = Math.max(-180, Math.min(180, azimuth));
    if (azimuth < -90) azimuth = -180 - azimuth;
    else if (azimuth > 90) azimuth = 180 - azimuth;
    if (input.length === 1) {
        const x = (azimuth + 90) / 180;
        return [input[0] * Math.cos(x * HALF_PI), input[0] * Math.sin(x * HALF_PI)];
    }
    const [L, R] = input;
    const x = azimuth <= 0 ? (azimuth + 90) / 90 : azimuth / 90, cos = Math.cos(x * HALF_PI), sin = Math.sin(x * HALF_PI);
    return azimuth <= 0 ? [L + R * cos, R * sin] : [L * cos, R + L * sin];
};

test('PannerNode: the defaults', async () => {
    const context = new OfflineAudioContext(2, 128, RATE);
    const panner = context.createPanner();
    assertEqual([panner.panningModel, panner.distanceModel, panner.refDistance, panner.maxDistance, panner.rolloffFactor], ['equalpower', 'inverse', 1, 10000, 1]);
    assertEqual([panner.coneInnerAngle, panner.coneOuterAngle, panner.coneOuterGain], [360, 360, 0]);
    assertEqual([panner.positionX.value, panner.positionY.value, panner.positionZ.value], [0, 0, 0]);
    assertEqual([panner.orientationX.value, panner.orientationY.value, panner.orientationZ.value], [1, 0, 0]);
    assertEqual([panner.channelCount, panner.channelCountMode, panner.numberOfInputs, panner.numberOfOutputs, panner.positionX.automationRate], [2, 'clamped-max', 1, 1, 'a-rate']);
    const listener = context.listener;
    assert(listener instanceof AudioListener && context.listener === listener, 'one listener');
    assertEqual([listener.positionX.value, listener.positionY.value, listener.positionZ.value], [0, 0, 0]);
    assertEqual([listener.forwardX.value, listener.forwardY.value, listener.forwardZ.value], [0, 0, -1]);
    assertEqual([listener.upX.value, listener.upY.value, listener.upZ.value], [0, 1, 0]);
});

test('PannerNode equalpower: a mono source around the listener', async () => {
    const positions = [[1, 0, 0], [-1, 0, 0], [0, 0, -1], [0, 0, 1], [1, 0, -1], [-1, 0, -1], [1, 0, 1], [-0.5, 0, 2], [0.2, 5, -1]];
    for (const position of positions) {
        // At a distance of 1 or less the gain of the distance is 1; scale the others to 1.
        const length = Math.hypot(...position), [x, y, z] = position.map((value) => value / length);
        const result = await panned([0.9], (context) => new PannerNode(context, {positionX: x, positionY: y, positionZ: z}));
        assertPair(result, equalPower(azimuthOf([x, y, z]), [0.9]), `mono at ${position}`);
    }
    // Right of the listener: all in the right channel.  In front: the same in both.
    assertPair(await panned([1], (context) => new PannerNode(context, {positionX: 1})), [0, 1], 'right');
    assertPair(await panned([1], (context) => new PannerNode(context, {positionZ: -1})), [Math.SQRT1_2, Math.SQRT1_2], 'front');
});

test('PannerNode equalpower: a stereo source', async () => {
    for (const position of [[1, 0, 0], [-1, 0, 0], [0, 0, -1], [0.6, 0, -0.8], [-0.6, 0, 0.8]]) {
        const [x, y, z] = position;
        const result = await panned([0.5, 0.25], (context) => new PannerNode(context, {positionX: x, positionY: y, positionZ: z}));
        assertPair(result, equalPower(azimuthOf(position), [0.5, 0.25]), `stereo at ${position}`);
    }
});

test('PannerNode: a source at the place of the listener is in front', async () => {
    assertPair(await panned([1], (context) => context.createPanner()), [Math.SQRT1_2, Math.SQRT1_2], 'same place');
});

test('PannerNode: the distance models', async () => {
    // A source in front at distance d: both channels get gain / sqrt(2).
    const gainAt = async (distance, options) => (await panned([1], (context) => new PannerNode(context, {positionZ: -distance, ...options})))[0] * Math.SQRT2;
    const [ref, max, rolloff] = [2, 20, 0.5];
    for (const d of [0.5, 2, 5, 20, 50]) {
        // linear: 1 - f (max(min(d, dmax), dref) - dref) / (dmax - dref)
        assertClose(await gainAt(d, {distanceModel: 'linear', refDistance: ref, maxDistance: max, rolloffFactor: rolloff}),
            1 - rolloff * (Math.max(Math.min(d, max), ref) - ref) / (max - ref), TOLERANCE, `linear at ${d}`);
        // inverse: dref / (dref + f (max(d, dref) - dref))
        assertClose(await gainAt(d, {distanceModel: 'inverse', refDistance: ref, maxDistance: max, rolloffFactor: rolloff}),
            ref / (ref + rolloff * (Math.max(d, ref) - ref)), TOLERANCE, `inverse at ${d}`);
        // exponential: (max(d, dref) / dref) ^ -f
        assertClose(await gainAt(d, {distanceModel: 'exponential', refDistance: ref, maxDistance: max, rolloffFactor: rolloff}),
            Math.pow(Math.max(d, ref) / ref, -rolloff), TOLERANCE, `exponential at ${d}`);
    }
    // linear: the rolloff factor is kept in 0 to 1.
    assertClose(await gainAt(11, {distanceModel: 'linear', refDistance: 1, maxDistance: 21, rolloffFactor: 3}), 0.5, TOLERANCE, 'linear with a large rolloff');
    // The default: inverse with a reference of 1.
    assertClose(await gainAt(4, {}), 0.25, TOLERANCE, 'default');
});

test('PannerNode: the cone', async () => {
    // A source in front of the listener (at z = -1) that turns around the
    // y axis; `angle` is between the way it faces and the way to the listener.
    const gainAt = async (angle, options) => {
        const radians = angle * Math.PI / 180;
        const [left] = await panned([1], (context) => new PannerNode(context, {positionZ: -1, orientationX: Math.sin(radians), orientationY: 0, orientationZ: Math.cos(radians), ...options}));
        return left * Math.SQRT2;
    };
    const cone = {coneInnerAngle: 60, coneOuterAngle: 180, coneOuterGain: 0.25};
    assertClose(await gainAt(0, cone), 1, TOLERANCE, 'facing the listener');
    assertClose(await gainAt(29, cone), 1, TOLERANCE, 'inside the inner cone');
    // Between the cones: from 1 to the outer gain, by the angle.
    assertClose(await gainAt(60, cone), 1 + (0.25 - 1) * (60 - 30) / (90 - 30), 1e-5, 'between the cones');
    assertClose(await gainAt(120, cone), 0.25, TOLERANCE, 'outside the outer cone');
    assertClose(await gainAt(180, cone), 0.25, TOLERANCE, 'facing away');
    // Without a cone (both angles 360) the orientation does not count.
    assertClose(await gainAt(180, {}), 1, TOLERANCE, 'no cone');
});

test('AudioListener: its position and the way it looks decide where a source is heard', async () => {
    const heard = (setup) => panned([1], (context) => {
        const panner = new PannerNode(context, {positionX: 3, positionZ: -4});
        setup(context.listener);
        return panner;
    });
    // The listener stands 1 to the left of the source and looks along -z: the source is to its right.
    assertPair(await heard((listener) => { listener.positionX.value = 2; listener.positionZ.value = -4; }), [0, 1], 'to the right');
    // Turned around (looking along +z): to its left.
    assertPair(await heard((listener) => {
        listener.positionX.value = 2;
        listener.positionZ.value = -4;
        listener.forwardZ.value = 1;
    }), [1, 0], 'to the left');
    // The old methods set the same params.
    assertPair(await heard((listener) => {
        listener.setPosition(2, 0, -4);
        listener.setOrientation(0, 0, 1, 0, 1, 0);
        assertEqual([listener.positionX.value, listener.positionZ.value, listener.forwardZ.value, listener.upY.value], [2, -4, 1, 1]);
    }), [1, 0], 'setPosition and setOrientation');
    // The distance counts from the listener: 5 away, inverse: 1 / 5.
    const [left, right] = await heard(() => {});
    assertClose(Math.hypot(left, right), 0.2, TOLERANCE, 'distance from the listener');
    // Looking at the source: in the middle.
    assertPair(await heard((listener) => { listener.setOrientation(3, 0, -4, 0, 1, 0); }), [0.2 * Math.SQRT1_2, 0.2 * Math.SQRT1_2], 'in front');
});

test('PannerNode: an a-rate position moves the source sample by sample', async () => {
    // From the left to the right at a distance of 1 in front... along a
    // half circle, so that the distance stays 1: x = sin(a), z = -cos(a).
    const [left, right] = await renderAudio(2, 512, RATE, (context) => {
        const source = bufferSource(context, new Array(512).fill(1));
        const panner = context.createPanner();
        const curve = (fn) => Float32Array.from({length: 513}, (unused, n) => fn((n / 512 - 0.5) * Math.PI));
        panner.positionX.setValueCurveAtTime(curve(Math.sin), 0, 512 / RATE);
        panner.positionZ.setValueCurveAtTime(curve((a) => -Math.cos(a)), 0, 512 / RATE);
        source.connect(panner).connect(context.destination);
        source.start();
    });
    // The azimuth goes from -90 to 90 degrees: x of the formula from 0 to 1.
    assertSamples(left, (n) => Math.cos(n / 512 * HALF_PI), 1e-5, 'left');
    assertSamples(right, (n) => Math.sin(n / 512 * HALF_PI), 1e-5, 'right');
});

test('PannerNode: setPosition, setOrientation and what the node refuses', async () => {
    const context = new OfflineAudioContext(2, 128, RATE);
    const panner = context.createPanner();
    panner.setPosition(1, 2, 3);
    panner.setOrientation(0, 0, 1);
    assertEqual([panner.positionX.value, panner.positionY.value, panner.positionZ.value, panner.orientationX.value, panner.orientationZ.value], [1, 2, 3, 0, 1]);
    assertThrows('TypeError', () => panner.setPosition(1, 2));
    assertThrows('TypeError', () => panner.setPosition(1, 2, NaN));
    assertThrows('TypeError', () => context.listener.setOrientation(0, 0, -1));
    assertThrows('RangeError', () => { panner.refDistance = -1; });
    assertThrows('RangeError', () => { panner.maxDistance = 0; });
    assertThrows('RangeError', () => { panner.maxDistance = -1; });
    assertThrows('RangeError', () => { panner.rolloffFactor = -1; });
    assertThrows('InvalidStateError', () => { panner.coneOuterGain = 1.5; });
    assertThrows('InvalidStateError', () => { panner.coneOuterGain = -0.5; });
    assertThrows('RangeError', () => new PannerNode(context, {refDistance: -1}));
    assertThrows('InvalidStateError', () => new PannerNode(context, {coneOuterGain: 2}));
    assertThrows('TypeError', () => new PannerNode(context, {panningModel: 'best'}));
    assertThrows('TypeError', () => new PannerNode(context, {distanceModel: 'square'}));
    assertThrows('NotSupportedError', () => { panner.channelCount = 3; });
    assertThrows('NotSupportedError', () => { panner.channelCountMode = 'max'; });
    assertThrows('TypeError', () => new AudioListener());
    panner.refDistance = 0;
    panner.distanceModel = 'linear';
    panner.distanceModel = 'nothing'; // not of the enum: ignored
    assertEqual(panner.distanceModel, 'linear');
    // "HRTF" can be chosen; it is played as "equalpower" (docs/webaudio.md).
    panner.panningModel = 'HRTF';
    assertEqual(panner.panningModel, 'HRTF');
});
