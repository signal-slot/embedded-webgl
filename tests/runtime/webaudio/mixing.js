// AudioNode: connect and disconnect in all their forms, fan-in and fan-out,
// the rules for mixing channels up and down
// (https://webaudio.github.io/web-audio-api/#channel-up-mixing-and-down-mixing),
// ChannelSplitterNode, ChannelMergerNode, GainNode, and cycles.
//
// The signals are constants, one value for each channel, so that the
// formulas can be read off the result.  Tolerance 1e-6: float sums of a
// few terms.
'use strict';

const RATE = 44100, LENGTH = 256, TOLERANCE = 1e-6;
const S = Math.SQRT1_2;

// A source of constant channels: channel c is values[c].
const constants = (context, values) => {
    const source = bufferSource(context, ...values.map((value) => new Array(LENGTH).fill(value)));
    source.start();
    return source;
};
// What a destination of `outputs` channels gets from build(context), as one value for each channel.
const mixed = async (outputs, build) => {
    const channels = await renderAudio(outputs, LENGTH, RATE, build);
    return channels.map((data, channel) => {
        assertSamples(data, () => data[0], 0, `channel ${channel} is constant`);
        return data[0];
    });
};
const assertValues = (actual, expected, what) => {
    assertEqual(actual.length, expected.length, what);
    expected.forEach((value, channel) => assertClose(actual[channel], value, TOLERANCE, `${what}, channel ${channel}`));
};

// The tables of the standard for "speakers".  Channel order: mono M;
// stereo L R; quad L R SL SR; 5.1 L R C LFE SL SR.
const [M, L, R, SL, SR] = [0.5, 0.1, 0.2, 0.3, 0.4];
const [C, LFE] = [0.6, 0.7];
const speakers = [
    ['mono to stereo', [M], [M, M]],
    ['mono to quad', [M], [M, M, 0, 0]],
    ['mono to 5.1', [M], [0, 0, M, 0, 0, 0]],
    ['stereo to quad', [L, R], [L, R, 0, 0]],
    ['stereo to 5.1', [L, R], [L, R, 0, 0, 0, 0]],
    ['quad to 5.1', [L, R, SL, SR], [L, R, 0, 0, SL, SR]],
    ['stereo to mono', [L, R], [0.5 * (L + R)]],
    ['quad to mono', [L, R, SL, SR], [0.25 * (L + R + SL + SR)]],
    ['5.1 to mono', [L, R, C, LFE, SL, SR], [S * (L + R) + C + 0.5 * (SL + SR)]],
    ['quad to stereo', [L, R, SL, SR], [0.5 * (L + SL), 0.5 * (R + SR)]],
    ['5.1 to stereo', [L, R, C, LFE, SL, SR], [L + S * (C + SL), R + S * (C + SR)]],
    ['5.1 to quad', [L, R, C, LFE, SL, SR], [L + S * C, R + S * C, SL, SR]],
    // No rule for these layouts: as "discrete".
    ['three channels to stereo', [L, R, C], [L, R]],
    ['stereo to three channels', [L, R], [L, R, 0]],
    ['mono to three channels', [M], [M, 0, 0]],
    ['5.1 to five channels', [L, R, C, LFE, SL, SR], [L, R, C, LFE, SL]],
];
for (const [name, input, output] of speakers) {
    test(`speakers: ${name}`, async () => {
        assertValues(await mixed(output.length, (context) => {
            assertEqual([context.destination.channelCount, context.destination.channelCountMode, context.destination.channelInterpretation],
                [output.length, 'explicit', 'speakers']);
            constants(context, input).connect(context.destination);
        }), output, name);
    });
}

test('discrete: channels are filled with silence or dropped', async () => {
    const through = (inputs, outputs) => mixed(outputs, (context) => {
        const gain = new GainNode(context, {channelCount: outputs, channelCountMode: 'explicit', channelInterpretation: 'discrete'});
        constants(context, inputs).connect(gain).connect(context.destination);
    });
    assertValues(await through([M], 2), [M, 0], 'mono to stereo');
    assertValues(await through([L, R, SL, SR], 2), [L, R], 'quad to stereo');
    assertValues(await through([L, R], 6), [L, R, 0, 0, 0, 0], 'stereo to 6');
    assertValues(await through([L, R, C, LFE, SL, SR], 1), [L], '5.1 to mono');
});

test('channelCountMode: max, clamped-max, explicit', async () => {
    // A gain node between a source of `inputs` channels and a destination
    // of 4 with "discrete", which shows how many channels the node made.
    const through = (inputs, options) => mixed(4, (context) => {
        context.destination.channelInterpretation = 'discrete';
        constants(context, inputs).connect(new GainNode(context, options)).connect(context.destination);
    });
    // max: as many as the input has; channelCount is ignored.
    assertValues(await through([L, R, SL, SR], {channelCountMode: 'max', channelCount: 1}), [L, R, SL, SR], 'max');
    // clamped-max: as many as the input has, at most channelCount.
    assertValues(await through([L, R, SL, SR], {channelCountMode: 'clamped-max', channelCount: 2}), [0.5 * (L + SL), 0.5 * (R + SR), 0, 0], 'clamped-max, clamped');
    assertValues(await through([M], {channelCountMode: 'clamped-max', channelCount: 2}), [M, 0, 0, 0], 'clamped-max, not clamped');
    // explicit: exactly channelCount.
    assertValues(await through([M], {channelCountMode: 'explicit', channelCount: 2}), [M, M, 0, 0], 'explicit, up');
    assertValues(await through([L, R], {channelCountMode: 'explicit', channelCount: 1}), [0.5 * (L + R), 0, 0, 0], 'explicit, down');
});

test('the channels of a node can change while it plays', async () => {
    const [l, r] = await renderAudio(2, 512, RATE, (context) => {
        context.destination.channelInterpretation = 'discrete';
        const gain = context.createGain();
        const source = bufferSource(context, new Array(512).fill(L), new Array(512).fill(R));
        source.connect(gain).connect(context.destination);
        source.start();
        context.suspend(256 / RATE).then(() => {
            gain.channelCount = 1;
            gain.channelCountMode = 'explicit';
            assertEqual([gain.channelCount, gain.channelCountMode, gain.channelInterpretation], [1, 'explicit', 'speakers']);
            context.resume();
        });
    });
    assertSamples(l, (n) => n < 256 ? L : 0.5 * (L + R), TOLERANCE, 'left');
    assertSamples(r, (n) => n < 256 ? R : 0, TOLERANCE, 'right');
});

test('fan-in: the connections to an input are mixed up to the most channels and added', async () => {
    assertValues(await mixed(2, (context) => {
        const gain = context.createGain();
        constants(context, [M]).connect(gain);       // mono: to both
        constants(context, [L, R]).connect(gain);
        constants(context, [L, R]).connect(gain);
        gain.connect(context.destination);
    }), [M + 2 * L, M + 2 * R], 'fan-in');
});

test('fan-out: an output feeds several inputs, and connecting twice counts once', async () => {
    assertValues(await mixed(1, (context) => {
        const source = constants(context, [M]);
        const a = new GainNode(context, {gain: 2}), b = new GainNode(context, {gain: 3});
        source.connect(a).connect(context.destination);
        source.connect(b).connect(context.destination);
        // "Multiple connections with the same termini are ignored."
        source.connect(a);
        a.connect(context.destination);
    }), [5 * M], 'fan-out');
});

test('connect returns the destination node, and nothing for a param', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    const source = context.createConstantSource(), gain = context.createGain();
    assert(source.connect(gain) === gain, 'node');
    assert(source.connect(gain.gain) === undefined, 'param');
    assert(gain.context === context && gain.gain instanceof AudioParam && gain instanceof AudioNode && gain instanceof EventTarget, 'a node');
    assertEqual([gain.numberOfInputs, gain.numberOfOutputs, gain.channelCount, gain.channelCountMode, gain.channelInterpretation], [1, 1, 2, 'max', 'speakers']);
    assertEqual([context.destination.numberOfInputs, context.destination.numberOfOutputs, context.destination.maxChannelCount], [1, 0, 1]);
});

test('GainNode multiplies each sample by its gain', async () => {
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        const source = bufferSource(context, Array.from({length: 512}, (unused, n) => Math.sin(n)));
        const gain = context.createGain();
        gain.gain.setValueAtTime(0, 0);
        gain.gain.linearRampToValueAtTime(2, 512 / RATE);
        source.connect(gain).connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => Math.fround(Math.sin(n)) * 2 * n / 512, TOLERANCE, 'gain');
});

test('ChannelSplitterNode: one mono output for each channel of the input', async () => {
    assertValues(await mixed(4, (context) => {
        const splitter = context.createChannelSplitter(4);
        assertEqual([splitter.numberOfInputs, splitter.numberOfOutputs, splitter.channelCount, splitter.channelCountMode, splitter.channelInterpretation],
            [1, 4, 4, 'explicit', 'discrete']);
        const merger = context.createChannelMerger(4);
        assertEqual([merger.numberOfInputs, merger.numberOfOutputs, merger.channelCount, merger.channelCountMode, merger.channelInterpretation],
            [4, 1, 1, 'explicit', 'speakers']);
        constants(context, [L, R, SL]).connect(splitter);
        // Reversed; the input has no fourth channel, so output 3 is silent.
        for (let channel = 0; channel < 4; channel++) splitter.connect(merger, channel, 3 - channel);
        merger.connect(context.destination);
    }), [0, SL, R, L], 'split and merged in reverse');
});

test('ChannelMergerNode: each input is mixed down to one channel of the output', async () => {
    assertValues(await mixed(6, (context) => {
        const merger = context.createChannelMerger();
        assertEqual(merger.numberOfInputs, 6);
        constants(context, [L, R]).connect(merger, 0, 1);     // stereo into one input: 0.5 (L + R)
        constants(context, [M]).connect(merger, 0, 4);
        constants(context, [M]).connect(merger, 0, 4);        // fan-in on one input
        merger.connect(context.destination);
    }), [0, 0.5 * (L + R), 0, 0, 2 * M, 0], 'merger');
});

test('disconnect(): everything from the node', async () => {
    assertValues(await mixed(2, (context) => {
        const source = constants(context, [M]);
        const splitter = context.createChannelSplitter(2);
        source.connect(context.destination);
        source.connect(splitter);
        splitter.connect(context.destination, 0);
        source.disconnect();
        constants(context, [L]).connect(context.destination);
    }), [L, L], 'disconnect()');
});

test('disconnect(output), disconnect(node), disconnect(node, output), disconnect(node, output, input)', async () => {
    // A splitter with three outputs into a merger with three inputs, all nine ways; then take some away.
    const graph = (context, change) => {
        const splitter = context.createChannelSplitter(3), merger = context.createChannelMerger(3), other = context.createGain();
        constants(context, [1, 10, 100]).connect(splitter);
        for (let output = 0; output < 3; output++) {
            for (let input = 0; input < 3; input++) splitter.connect(merger, output, input);
        }
        splitter.connect(other, 0);
        splitter.connect(other, 1);
        merger.connect(context.destination);
        // `other` adds to channel 0 of the destination, as mono into "discrete".
        other.connect(context.destination);
        context.destination.channelInterpretation = 'discrete';
        change(splitter, merger, other);
    };
    assertValues(await mixed(3, (context) => graph(context, () => {})), [122, 111, 111], 'all');
    assertValues(await mixed(3, (context) => graph(context, (splitter) => splitter.disconnect(1))), [102, 101, 101], 'disconnect(output)');
    assertValues(await mixed(3, (context) => graph(context, (splitter, merger) => splitter.disconnect(merger))), [11, 0, 0], 'disconnect(node)');
    assertValues(await mixed(3, (context) => graph(context, (splitter, merger) => splitter.disconnect(merger, 2))), [22, 11, 11], 'disconnect(node, output)');
    assertValues(await mixed(3, (context) => graph(context, (splitter, merger) => splitter.disconnect(merger, 0, 1))), [122, 110, 111], 'disconnect(node, output, input)');
    assertValues(await mixed(3, (context) => graph(context, (splitter, merger, other) => splitter.disconnect(other, 1))), [112, 111, 111], 'disconnect(other, output)');
});

test('disconnect(param) and disconnect(param, output)', async () => {
    const graph = (context, change) => {
        const splitter = context.createChannelSplitter(2), carrier = context.createConstantSource();
        carrier.offset.value = 0;
        constants(context, [1, 10]).connect(splitter);
        splitter.connect(carrier.offset, 0);
        splitter.connect(carrier.offset, 1);
        carrier.connect(context.destination);
        carrier.start();
        change(splitter, carrier.offset);
    };
    assertValues(await mixed(1, (context) => graph(context, () => {})), [11], 'both');
    assertValues(await mixed(1, (context) => graph(context, (splitter, param) => splitter.disconnect(param, 0))), [10], 'disconnect(param, output)');
    assertValues(await mixed(1, (context) => graph(context, (splitter, param) => splitter.disconnect(param))), [0], 'disconnect(param)');
});

test('a connection can be made and taken away while the graph plays', async () => {
    const [data] = await renderAudio(1, 768, RATE, (context) => {
        const source = context.createConstantSource();
        source.start();
        context.suspend(256 / RATE).then(() => { source.connect(context.destination); context.resume(); });
        context.suspend(512 / RATE).then(() => { source.disconnect(context.destination); context.resume(); });
    });
    assertSamples(data, (n) => n >= 256 && n < 512 ? 1 : 0, 0, 'connected for a while');
});

test('a cycle with a DelayNode: each round is one delay later', async () => {
    // An impulse into a loop of a delay of 200 frames and a gain of 0.5.
    const [data] = await renderAudio(1, 1024, RATE, (context) => {
        const source = bufferSource(context, [1]);
        const delay = context.createDelay(), feedback = new GainNode(context, {gain: 0.5});
        delay.delayTime.value = 200 / RATE;
        source.connect(delay).connect(feedback).connect(delay);
        source.connect(context.destination);
        delay.connect(context.destination);
        source.start();
    });
    // delayTime is a float, so 200 frames are 200 to within 1e-5 of a frame,
    // and the node reads between two frames with a straight line: 1e-4.
    assertSamples(data, (n) => n % 200 === 0 ? (n === 0 ? 1 : Math.pow(0.5, n / 200 - 1)) : 0, 1e-4, 'echoes');
});

test('in a cycle a delay is at least one render quantum', async () => {
    // "the delayTime ... is clamped to a minimum of one render quantum" in a cycle.
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        const source = bufferSource(context, [1]);
        const delay = context.createDelay(), feedback = new GainNode(context, {gain: 0.5});
        delay.delayTime.value = 10 / RATE;
        source.connect(delay).connect(feedback).connect(delay);
        delay.connect(context.destination);
        source.start();
    });
    assertSamples(data, (n) => n > 0 && n % 128 === 0 ? Math.pow(0.5, n / 128 - 1) : 0, TOLERANCE, 'echoes every 128 frames');
});

test('a cycle without a DelayNode is silent, and what is outside it plays', async () => {
    const [data] = await renderAudio(1, 256, RATE, (context) => {
        const a = context.createGain(), b = context.createGain();
        constants(context, [M]).connect(a);
        a.connect(b).connect(a);
        b.connect(context.destination);
        constants(context, [L]).connect(context.destination);
    });
    assertSamples(data, () => L, TOLERANCE, 'the cycle is muted');
});

test('a node that nothing holds keeps playing while it is connected', async () => {
    const [data] = await renderAudio(1, 512, RATE, (context) => {
        // No variable keeps the oscillator, the gain or the buffer.
        (() => {
            const source = bufferSource(context, new Array(512).fill(M));
            source.connect(new GainNode(context, {gain: 2})).connect(context.destination);
            source.start();
        })();
        for (let i = 0; i < 20; i++) new ArrayBuffer(1 << 20);
    });
    assertSamples(data, () => 2 * M, TOLERANCE, 'still there');
});

test('what connect, disconnect and the channel attributes refuse', async () => {
    const context = new OfflineAudioContext(2, 128, RATE), other = new OfflineAudioContext(2, 128, RATE);
    const gain = context.createGain(), splitter = context.createChannelSplitter(2), merger = context.createChannelMerger(2);
    assertThrows('TypeError', () => gain.connect());
    assertThrows('TypeError', () => gain.connect({}));
    assertThrows('TypeError', () => gain.connect(null));
    assertThrows('InvalidAccessError', () => gain.connect(other.destination), 'another context');
    assertThrows('InvalidAccessError', () => gain.connect(other.createGain().gain), 'a param of another context');
    assertThrows('IndexSizeError', () => gain.connect(context.destination, 1), 'output');
    assertThrows('IndexSizeError', () => gain.connect(context.destination, 0, 1), 'input');
    assertThrows('IndexSizeError', () => splitter.connect(merger, 2, 0));
    assertThrows('IndexSizeError', () => splitter.connect(merger, 0, 2));
    assertThrows('IndexSizeError', () => splitter.connect(gain.gain, 2));
    assertThrows('IndexSizeError', () => context.destination.connect(gain), 'the destination has no output');
    // disconnect: what is not connected cannot be disconnected.
    gain.disconnect(); // nothing connected: allowed
    assertThrows('InvalidAccessError', () => gain.disconnect(context.destination));
    assertThrows('InvalidAccessError', () => gain.disconnect(merger.context.createGain().gain));
    assertThrows('IndexSizeError', () => gain.disconnect(1));
    splitter.connect(merger, 0, 0);
    assertThrows('IndexSizeError', () => splitter.disconnect(merger, 2));
    assertThrows('IndexSizeError', () => splitter.disconnect(merger, 0, 2));
    assertThrows('InvalidAccessError', () => splitter.disconnect(merger, 1));
    assertThrows('InvalidAccessError', () => splitter.disconnect(merger, 0, 1));
    assertThrows('TypeError', () => gain.disconnect({}));
    splitter.disconnect(merger, 0, 0);
    // The channel attributes.
    assertThrows('NotSupportedError', () => { gain.channelCount = 0; });
    assertThrows('NotSupportedError', () => { gain.channelCount = 33; });
    gain.channelCount = 32;
    gain.channelCountMode = 'nothing'; // not of the enum: ignored
    gain.channelInterpretation = 'nothing';
    assertEqual([gain.channelCountMode, gain.channelInterpretation], ['max', 'speakers']);
    assertThrows('InvalidStateError', () => { splitter.channelCount = 3; });
    assertThrows('InvalidStateError', () => { splitter.channelCountMode = 'max'; });
    assertThrows('InvalidStateError', () => { splitter.channelInterpretation = 'speakers'; });
    assertThrows('InvalidStateError', () => { merger.channelCount = 2; });
    assertThrows('InvalidStateError', () => { merger.channelCountMode = 'max'; });
    merger.channelInterpretation = 'discrete'; // allowed
    assertThrows('IndexSizeError', () => context.createChannelSplitter(0));
    assertThrows('IndexSizeError', () => context.createChannelSplitter(33));
    assertThrows('IndexSizeError', () => context.createChannelMerger(0));
    assertThrows('IndexSizeError', () => new ChannelMergerNode(context, {numberOfInputs: 33}));
    assertThrows('NotSupportedError', () => new GainNode(context, {channelCount: 0}));
    assertThrows('TypeError', () => new GainNode(context, {channelCountMode: 'most'}));
    assertThrows('TypeError', () => new GainNode(context, {gain: Infinity}));
    assertThrows('TypeError', () => new GainNode(context, 5));
    assertThrows('TypeError', () => new AudioNode());
    assertThrows('TypeError', () => new AudioDestinationNode());
    // The destination of an OfflineAudioContext keeps its channels.
    assertThrows('InvalidStateError', () => { context.destination.channelCount = 1; });
    assertThrows('InvalidStateError', () => { context.destination.channelCountMode = 'max'; });
    context.destination.channelCount = 2; // no change: allowed
});
