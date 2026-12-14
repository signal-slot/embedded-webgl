// The audio classes of the unmodified three.js (AudioListener, Audio,
// PositionalAudio, AudioAnalyser, AudioLoader) on the Web Audio of the
// runtime.  three.js is given an OfflineAudioContext as its context, so the
// test makes no sound, and what the destination got is checked as numbers.
//
//   ewgl-run --wait --audio null --import THREE=third_party/three/npm/build/three.module.js \
//       tests/runtime/lib/harness.js tests/runtime/webaudio/lib/common.js tests/three/audio.js
//
// three.js does not set a volume, a playback rate or a detune at once: it
// calls setTargetAtTime() with a time constant of 0.01 s, so the value comes
// near in an exponential curve.  The tests either compute that curve or look
// at the sound 0.2 s later, when the rest of the way is 2e-9.
//
// Tolerance 1e-5: a few float gains one after the other.
'use strict';

const RATE = 48000, TOLERANCE = 1e-5;

// A scene's audio for three.js: a listener on an OfflineAudioContext of `length` frames.
const stage = (length) => {
    const context = new OfflineAudioContext(2, length, RATE);
    THREE.AudioContext.setContext(context);
    const listener = new THREE.AudioListener();
    return {context, listener};
};
const bufferOf = (context, ...channels) => {
    const buffer = context.createBuffer(channels.length, channels[0].length, RATE);
    channels.forEach((data, channel) => buffer.copyToChannel(Float32Array.from(data), channel));
    return buffer;
};
const render = async (context) => {
    const buffer = await context.startRendering();
    return [buffer.getChannelData(0), buffer.getChannelData(1)];
};

test('THREE.Audio: a buffer through the volume of the sound and of the listener', async () => {
    const {context, listener} = stage(1024);
    assert(listener.context === context && listener.gain instanceof GainNode, 'the listener is on the context');
    listener.setMasterVolume(0.8);
    const sound = new THREE.Audio(listener);
    sound.setBuffer(bufferOf(context, Array.from({length: 600}, (unused, n) => n / 600)));
    sound.setVolume(0.5);
    let ended = 0;
    sound.onEnded = function () { ended++; THREE.Audio.prototype.onEnded.call(this); };
    sound.play();
    assert(sound.isPlaying, 'playing');
    const [left, right] = await render(context);
    // Mono, so the same in both channels: the sample times the two volumes,
    // each on its way from 1 to its value: v + (1 - v) exp(-t / 0.01).
    const expected = (n) => {
        const fade = Math.exp(-n / RATE / 0.01);
        return n < 600 ? n / 600 * (0.5 + 0.5 * fade) * (0.8 + 0.2 * fade) : 0;
    };
    assertSamples(left, expected, TOLERANCE, 'left');
    assertSamples(right, expected, TOLERANCE, 'right');
    await sleep(10);
    assertEqual([ended, sound.isPlaying], [1, false], 'onEnded was called');
});

test('THREE.Audio: loop, loop points and offset', async () => {
    const {context, listener} = stage(1024);
    const sound = new THREE.Audio(listener);
    sound.setBuffer(bufferOf(context, Array.from({length: 200}, (unused, n) => n + 1)));
    sound.setLoop(true);
    sound.setLoopStart(40 / RATE);
    sound.setLoopEnd(80 / RATE);
    sound.offset = 20 / RATE;
    sound.play();
    const [left] = await render(context);
    // From frame 20 to the loop end at 80, then round from 40.
    assertSamples(left, (n) => n < 60 ? 20 + n + 1 : 40 + (n - 60) % 40 + 1, 1e-3, 'looped');
});

test('THREE.Audio: playback rate and detune', async () => {
    // A buffer that counts its frames; the step from one output frame to the next is the rate.
    const rateOf = async (setup) => {
        const {context, listener} = stage(9600);
        const sound = new THREE.Audio(listener);
        sound.setBuffer(bufferOf(context, Array.from({length: 48000}, (unused, n) => n / 1024)));
        setup(sound);
        sound.play();
        const [left] = await render(context);
        return (left[9599] - left[9471]) * 1024 / 128;
    };
    assertClose(await rateOf(() => {}), 1, 1e-3, 'as it is');
    assertClose(await rateOf((sound) => sound.setPlaybackRate(2)), 2, 1e-3, 'playback rate 2');
    assertClose(await rateOf((sound) => sound.setDetune(-1200)), 0.5, 1e-3, 'an octave down');
    assertClose(await rateOf((sound) => { sound.setPlaybackRate(1.5); sound.setDetune(1200); }), 3, 1e-3, 'both');
});

test('THREE.Audio: play with a delay, stop, and filters', async () => {
    const {context, listener} = stage(2048);
    const sound = new THREE.Audio(listener);
    sound.setBuffer(bufferOf(context, new Array(2048).fill(1)));
    // A filter of the page between the source and the volume.
    const halve = context.createGain();
    halve.gain.value = 0.5;
    sound.setFilter(halve);
    sound.play(512 / RATE);
    context.suspend(1024 / RATE).then(() => { sound.stop(); context.resume(); });
    const [left] = await render(context);
    assertSamples(left, (n) => n >= 512 && n < 1024 ? 0.5 : 0, TOLERANCE, 'delayed, halved, stopped');
});

test('THREE.PositionalAudio: panned by where the object is, with the distance model', async () => {
    const scene = async (place, setup = () => {}) => {
        const {context, listener} = stage(9600);
        const sound = new THREE.PositionalAudio(listener);
        // three.js asks for "HRTF"; the runtime plays it as "equalpower" (docs/webaudio.md).
        assertEqual(sound.getOutput().panningModel, 'HRTF');
        sound.setBuffer(bufferOf(context, new Array(9600).fill(1)));
        sound.setRefDistance(2);
        sound.setRolloffFactor(1);
        sound.setDistanceModel('inverse');
        setup(sound, listener);
        const world = new THREE.Scene(), ears = new THREE.Object3D(), source = new THREE.Object3D();
        ears.add(listener);
        source.add(sound);
        world.add(ears, source);
        place(ears, source);
        sound.play();
        // three.js moves the panner and the listener when the matrices are updated, as a renderer does each frame.
        world.updateMatrixWorld(true);
        const [left, right] = await render(context);
        // three.js ramps to the new place over the time since the last frame; look at the end.
        return [left[9599], right[9599]];
    };
    const pair = (actual, expected, what) => {
        assertClose(actual[0], expected[0], TOLERANCE, `${what}, left`);
        assertClose(actual[1], expected[1], TOLERANCE, `${what}, right`);
    };
    // 8 to the right of the listener: all in the right channel, with 2 / (2 + (8 - 2)) of the level.
    pair(await scene((ears, source) => { source.position.set(8, 0, 0); }), [0, 0.25], 'to the right');
    pair(await scene((ears, source) => { source.position.set(-8, 0, 0); }), [0.25, 0], 'to the left');
    // In front (three.js looks along -z): the same in both.
    pair(await scene((ears, source) => { source.position.set(0, 0, -4); }), [0.5 * Math.SQRT1_2, 0.5 * Math.SQRT1_2], 'in front');
    // The listener moved and turned: at (10, 0, 0) looking along +x, the source at (10, 0, 4) is to its right.
    pair(await scene((ears, source) => {
        ears.position.set(10, 0, 0);
        ears.rotation.y = -Math.PI / 2;
        source.position.set(10, 0, 4);
    }), [0, 0.5], 'a listener that moved and turned');
    // Another distance model, and the volume of the sound.
    pair(await scene((ears, source) => { source.position.set(6, 0, 0); }, (sound) => {
        sound.setDistanceModel('linear');
        sound.setMaxDistance(10);
        sound.setVolume(0.5);
    }), [0, 0.5 * (1 - (6 - 2) / (10 - 2))], 'linear');
    // A cone: the source faces +z (as three.js has it) and the listener is behind it.
    pair(await scene((ears, source) => { source.position.set(0, 0, -2); source.rotation.y = Math.PI; }, (sound) => {
        sound.setDirectionalCone(90, 180, 0.2);
    }), [0.2 * Math.SQRT1_2, 0.2 * Math.SQRT1_2], 'outside the cone');
});

test('THREE.AudioAnalyser: the spectrum of a tone', async () => {
    const {context, listener} = stage(8192);
    const sound = new THREE.Audio(listener);
    // 1500 Hz: bin 8 of an FFT of 256 at 48000 Hz.
    const oscillator = context.createOscillator();
    oscillator.frequency.value = 1500;
    oscillator.start();
    sound.setNodeSource(oscillator);
    const analyser = new THREE.AudioAnalyser(sound, 256);
    let data = null, average = 0;
    context.suspend(4096 / RATE).then(() => {
        data = Array.from(analyser.getFrequencyData());
        average = analyser.getAverageFrequency();
        context.resume();
    });
    await render(context);
    assertEqual(data.length, 128);
    const loudest = data.indexOf(Math.max(...data));
    assertEqual(loudest, 8, 'the loudest bin');
    assert(data[8] > 150 && data[40] === 0 && data[100] === 0, `levels: ${data[8]}, ${data[40]}, ${data[100]}`);
    assert(average > 0 && average < data[8], `average ${average}`);
});

test('THREE.AudioLoader: a WAV file by its address, decoded and played', async () => {
    // A WAV file of 16 bit mono made here: 480 frames of a ramp.
    const frames = 480, bytes = new DataView(new ArrayBuffer(44 + 2 * frames));
    const text = (offset, value) => { for (let i = 0; i < value.length; i++) bytes.setUint8(offset + i, value.charCodeAt(i)); };
    text(0, 'RIFF'); bytes.setUint32(4, 36 + 2 * frames, true); text(8, 'WAVEfmt '); bytes.setUint32(16, 16, true);
    bytes.setUint16(20, 1, true); bytes.setUint16(22, 1, true); bytes.setUint32(24, RATE, true); bytes.setUint32(28, 2 * RATE, true);
    bytes.setUint16(32, 2, true); bytes.setUint16(34, 16, true); text(36, 'data'); bytes.setUint32(40, 2 * frames, true);
    for (let n = 0; n < frames; n++) bytes.setInt16(44 + 2 * n, n * 64, true);
    const address = URL.createObjectURL(new Blob([bytes.buffer], {type: 'audio/wav'}));

    const {context, listener} = stage(1024);
    const buffer = await new THREE.AudioLoader().loadAsync(address);
    assert(buffer instanceof AudioBuffer, 'an AudioBuffer');
    assertEqual([buffer.length, buffer.sampleRate, buffer.numberOfChannels], [frames, RATE, 1]);
    const sound = new THREE.Audio(listener);
    sound.setBuffer(buffer);
    sound.play();
    const [left] = await render(context);
    assertSamples(left, (n) => n < frames ? n * 64 / 32768 : 0, TOLERANCE, 'the file');
});
