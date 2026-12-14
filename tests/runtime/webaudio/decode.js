// decodeAudioData: one small file of each kind the runtime decodes.  The
// files are in data/decode.js as base64; data/make.py made them and says
// what they hold: 2205 frames at 44100 Hz, left a sine of 441 Hz with an
// amplitude of 0.5, right a sine of 882 Hz with an amplitude of 0.25.
//
// Tolerances, and why:
//  - WAV and FLAC keep the samples: the result differs from the sine by
//    the step of the format (16 bit: 1.6e-5, 8 bit: 4e-3).
//  - MP3, Vorbis and AAC do not keep the samples.  The tests ask for the
//    right length, and for the two tones with their amplitudes to within
//    10%, measured over whole periods in the middle of the file.  (ffmpeg
//    decodes these files with the same errors, so they are the encoder's.)
//  - AAC in MP4 begins with the 1024 frames an AAC encoder needs to start
//    ("priming").  The file says so in its edit list, which the decoding
//    library does not read, so they stay in the result (docs/webaudio.md).
//  - Another sample rate: the file is resampled with a sinc filter of 16
//    zero crossings on each side.  Away from the two ends the tone is
//    within 1e-3 of the sine.
'use strict';

const RATE = 44100, FRAMES = 2205, TAU = 2 * Math.PI;
const bytesOf = (name) => Uint8Array.from(atob(audioFiles[name]), (character) => character.charCodeAt(0)).buffer;
const left = (n, rate = RATE) => 0.5 * Math.sin(TAU * 441 * n / rate);
const right = (n, rate = RATE) => 0.25 * Math.sin(TAU * 882 * n / rate);
// The amplitude of the tone of `hertz` in data[from .. from + length).
const amplitude = (data, hertz, rate, from, length) => {
    let re = 0, im = 0;
    for (let n = 0; n < length; n++) {
        re += data[from + n] * Math.cos(TAU * hertz * n / rate);
        im += data[from + n] * Math.sin(TAU * hertz * n / rate);
    }
    return 2 * Math.hypot(re, im) / length;
};
const decode = (name, rate = RATE) => new OfflineAudioContext(1, 128, rate).decodeAudioData(bytesOf(name));

const exact = [
    // The file has round(v * 32767) and is read as / 32768: half a step and v / 32768.
    ['pcm16-stereo.wav', 2, 3.1e-5],
    ['pcm8-mono.wav', 1, 8e-3],
    ['pcm24-mono.wav', 1, 1e-6],
    ['float32-mono.wav', 1, 0],
    ['stereo.flac', 2, 3.1e-5],
];
for (const [name, channels, tolerance] of exact) {
    test(`${name}: every sample`, async () => {
        const buffer = await decode(name);
        assert(buffer instanceof AudioBuffer, 'an AudioBuffer');
        assertEqual([buffer.numberOfChannels, buffer.length, buffer.sampleRate, buffer.duration], [channels, FRAMES, RATE, FRAMES / RATE]);
        assertSamples(buffer.getChannelData(0), (n) => Math.fround(left(n)), tolerance, 'left');
        if (channels === 2) assertSamples(buffer.getChannelData(1), (n) => Math.fround(right(n)), tolerance, 'right');
    });
}

const lossy = [['stereo.mp3', 'MP3', FRAMES], ['stereo.ogg', 'Ogg Vorbis', FRAMES], ['stereo.m4a', 'AAC in MP4', 1024 + FRAMES]];
for (const [name, kind, length] of lossy) {
    test(`${name} (${kind}): the two tones`, async () => {
        const buffer = await decode(name);
        assertEqual([buffer.numberOfChannels, buffer.sampleRate], [2, RATE]);
        // An encoder works in blocks; the frames it adds to fill the last one are cut off.
        assertEqual(buffer.length, length, 'length');
        // 1000 frames are 10 periods of 441 Hz and 20 of 882 Hz.
        const from = Math.floor(buffer.length / 2) - 500;
        assertClose(amplitude(buffer.getChannelData(0), 441, RATE, from, 1000), 0.5, 0.05, 'left, 441 Hz');
        assertClose(amplitude(buffer.getChannelData(1), 882, RATE, from, 1000), 0.25, 0.025, 'right, 882 Hz');
        // The channels are not mixed up: no 882 Hz on the left.
        assert(amplitude(buffer.getChannelData(0), 882, RATE, from, 1000) < 0.03, 'left has no 882 Hz');
    });
}

test('MP3 and Ogg Vorbis: the tone starts at frame 0', async () => {
    // An MP3 file has the delay of its encoder in its header (as LAME writes
    // it), and the frames before it are cut off.  0.06: the error of the
    // encoder at 64 kbit/s.
    const mp3 = await decode('stereo.mp3');
    assertSamples(mp3.getChannelData(0), (n) => left(n), 0.06, 'MP3, left', 200, 2000);
    const ogg = await decode('stereo.ogg');
    assertSamples(ogg.getChannelData(0), (n) => left(n), 0.03, 'Ogg, left', 200, 2000);
    assertSamples(ogg.getChannelData(1), (n) => right(n), 0.03, 'Ogg, right', 200, 2000);
});

test('a file of another sample rate is resampled to the rate of the context', async () => {
    // 11025 Hz to 44100 Hz: four times the frames.
    const up = await decode('pcm16-mono-11025.wav', 44100);
    assertEqual([up.sampleRate, up.numberOfChannels, up.length], [44100, 1, 2208]);
    assertSamples(up.getChannelData(0), (n) => left(n), 1e-3, 'four times the rate', 100, 2100);
    // 44100 Hz to 48000 Hz and down to 8000 Hz.
    const other = await decode('pcm16-stereo.wav', 48000);
    assertEqual([other.sampleRate, other.numberOfChannels, other.length], [48000, 2, 2400]);
    assertSamples(other.getChannelData(0), (n) => left(n, 48000), 1e-3, 'left at 48000 Hz', 100, 2300);
    assertSamples(other.getChannelData(1), (n) => right(n, 48000), 1e-3, 'right at 48000 Hz', 100, 2300);
    const down = await decode('pcm16-stereo.wav', 8000);
    assertEqual([down.sampleRate, down.length], [8000, 400]);
    assertSamples(down.getChannelData(0), (n) => left(n, 8000), 2e-3, 'left at 8000 Hz', 50, 350);
});

test('the decoded buffer plays', async () => {
    const context = new OfflineAudioContext(2, 4096, RATE);
    const source = context.createBufferSource();
    source.buffer = await context.decodeAudioData(bytesOf('pcm16-stereo.wav'));
    source.connect(context.destination);
    source.start(1000 / RATE);
    const rendered = await context.startRendering();
    assertSamples(rendered.getChannelData(0), (n) => n >= 1000 && n < 1000 + FRAMES ? left(n - 1000) : 0, 3.1e-5, 'left');
    assertSamples(rendered.getChannelData(1), (n) => n >= 1000 && n < 1000 + FRAMES ? right(n - 1000) : 0, 3.1e-5, 'right');
});

test('the callbacks are called as well, and the ArrayBuffer is detached', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const bytes = bytesOf('pcm8-mono.wav');
    let viaCallback = null;
    const promise = context.decodeAudioData(bytes, (buffer) => { viaCallback = buffer; }, () => { viaCallback = 'error'; });
    assertEqual(bytes.byteLength, 0, 'detached');
    const buffer = await promise;
    assert(viaCallback === buffer, 'success callback');
    await assertRejects('DataCloneError', context.decodeAudioData(bytes), 'a detached buffer');
});

test('what is not audio is refused with EncodingError', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    let viaCallback = null;
    await assertRejects('EncodingError', context.decodeAudioData(new TextEncoder().encode('this is not a sound file, not at all').buffer, null, (error) => { viaCallback = error; }), 'text');
    assert(viaCallback instanceof DOMException && viaCallback.name === 'EncodingError', 'error callback');
    await assertRejects('EncodingError', context.decodeAudioData(new ArrayBuffer(0)), 'empty');
    // A WAV header without samples.
    await assertRejects('EncodingError', context.decodeAudioData(bytesOf('pcm16-stereo.wav').slice(0, 44)), 'no samples');
    await assertRejects('TypeError', context.decodeAudioData(new Uint8Array(4)), 'not an ArrayBuffer');
    await assertRejects('TypeError', context.decodeAudioData(), 'no argument');
});

test('several files decode at the same time', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const buffers = await Promise.all(['pcm16-stereo.wav', 'stereo.flac', 'stereo.mp3', 'stereo.ogg', 'pcm8-mono.wav'].map((name) => context.decodeAudioData(bytesOf(name))));
    assertEqual(buffers.map((buffer) => buffer.numberOfChannels), [2, 2, 2, 2, 1]);
});
