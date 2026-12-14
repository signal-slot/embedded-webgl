// OfflineAudioContext, AudioBuffer, and what the runtime says it has: a
// class or a method that is not implemented must not be there, so that a
// page that asks finds out.
'use strict';

const RATE = 44100;

test('OfflineAudioContext: both forms of the constructor, and the attributes', async () => {
    const context = new OfflineAudioContext(2, 1000, RATE);
    assert(context instanceof BaseAudioContext && context instanceof EventTarget, 'a BaseAudioContext');
    assertEqual([context.length, context.sampleRate, context.state, context.currentTime], [1000, RATE, 'suspended', 0]);
    assertEqual([context.destination.channelCount, context.destination.maxChannelCount], [2, 2]);
    assert(context.destination instanceof AudioDestinationNode && context.destination === context.destination, 'one destination');
    const other = new OfflineAudioContext({length: 10, sampleRate: 8000});
    assertEqual([other.length, other.sampleRate, other.destination.channelCount], [10, 8000, 1]);
    assertEqual(new OfflineAudioContext({numberOfChannels: 6, length: 10, sampleRate: 96000}).destination.channelCount, 6);
});

test('OfflineAudioContext: the rendered buffer, the states and the events', async () => {
    const context = new OfflineAudioContext(2, 1000, RATE);
    const log = [];
    context.onstatechange = () => { log.push(context.state); };
    context.oncomplete = (event) => { log.push(`complete ${event.renderedBuffer.length} ${event instanceof OfflineAudioCompletionEvent}`); };
    const source = context.createConstantSource();
    source.connect(context.destination);
    source.start();
    const promise = context.startRendering();
    assert(promise instanceof Promise, 'a promise');
    const buffer = await promise;
    assertEqual([buffer.numberOfChannels, buffer.length, buffer.sampleRate, buffer.duration], [2, 1000, RATE, 1000 / RATE]);
    // 1000 frames are not a whole number of render quanta: the buffer still has exactly 1000.
    assertSamples(buffer.getChannelData(0), () => 1, 0, 'left');
    assertSamples(buffer.getChannelData(1), () => 1, 0, 'right');
    assertEqual(context.state, 'closed');
    await sleep(10);
    assertEqual(log, ['running', 'complete 1000 true', 'closed']);
    // The time has gone on by whole render quanta.
    assertEqual(context.currentTime, 1024 / RATE);
    await assertRejects('InvalidStateError', context.startRendering(), 'a second startRendering');
});

test('OfflineAudioContext: rendering is not tied to real time', async () => {
    // Ten minutes of a tone through a filter.
    const context = new OfflineAudioContext(1, 600 * 8000, 8000);
    const oscillator = context.createOscillator();
    oscillator.connect(context.createBiquadFilter()).connect(context.destination);
    oscillator.start();
    const before = performance.now();
    const buffer = await context.startRendering();
    assertEqual(buffer.length, 4800000);
    assert(performance.now() - before < 60000, 'faster than real time');
    assert(Math.abs(buffer.getChannelData(0)[4799999]) > 0, 'rendered to the end');
});

test('OfflineAudioContext: suspend stops at a render quantum, resume goes on', async () => {
    const context = new OfflineAudioContext(1, 1024, RATE);
    const source = context.createConstantSource();
    source.connect(context.destination);
    source.start();
    const log = [];
    // A time inside a quantum is moved to the start of the next one.
    context.suspend(300 / RATE).then(() => {
        log.push([context.state, Math.round(context.currentTime * RATE)]);
        source.offset.value = 2;
        return context.resume();
    }).then(() => { log.push(context.state); });
    context.suspend(512 / RATE).then(() => {
        log.push([context.state, Math.round(context.currentTime * RATE)]);
        source.offset.value = 3;
        context.resume();
    });
    await assertRejects('InvalidStateError', context.suspend(512 / RATE), 'two suspends at the same quantum');
    await assertRejects('InvalidStateError', context.suspend(-1), 'a negative time');
    await assertRejects('InvalidStateError', context.suspend(1024 / RATE), 'at the end');
    await assertRejects('InvalidStateError', context.resume(), 'resume before the rendering');
    await assertRejects('TypeError', context.suspend(), 'no time');
    const data = (await context.startRendering()).getChannelData(0);
    assertEqual(log, [['suspended', 384], 'running', ['suspended', 512]]);
    assertSamples(data, (n) => n < 384 ? 1 : n < 512 ? 2 : 3, 0, 'the changes are heard from where the rendering stopped');
    await assertRejects('InvalidStateError', context.suspend(0.01), 'suspend after the end');
    await assertRejects('InvalidStateError', context.resume(), 'resume after the end');
});

test('OfflineAudioContext: what the constructor refuses', async () => {
    assertThrows('NotSupportedError', () => new OfflineAudioContext(0, 100, RATE));
    assertThrows('NotSupportedError', () => new OfflineAudioContext(33, 100, RATE));
    assertThrows('NotSupportedError', () => new OfflineAudioContext(1, 0, RATE));
    assertThrows('NotSupportedError', () => new OfflineAudioContext(1, 100, 2999));
    assertThrows('NotSupportedError', () => new OfflineAudioContext(1, 100, 768001));
    assertThrows('NotSupportedError', () => new OfflineAudioContext({length: 0, sampleRate: RATE}));
    assertThrows('TypeError', () => new OfflineAudioContext());
    assertThrows('TypeError', () => new OfflineAudioContext(1, 100));
    assertThrows('TypeError', () => new OfflineAudioContext({length: 100}));
    assertThrows('TypeError', () => new OfflineAudioContext(1, 100, NaN));
    assertThrows('TypeError', () => new BaseAudioContext());
    new OfflineAudioContext(32, 1, 3000);
    new OfflineAudioContext(1, 1, 768000);
});

test('many contexts one after the other, and several at the same time', async () => {
    for (let round = 0; round < 40; round++) {
        const [data] = await renderAudio(1, 128, RATE, (context) => {
            const source = context.createConstantSource();
            source.offset.value = round;
            source.connect(context.destination);
            source.start();
        });
        assertEqual(data[127], round);
    }
    const all = await Promise.all(Array.from({length: 12}, (unused, index) => renderAudio(1, 4096, RATE, (context) => {
        const source = context.createConstantSource();
        source.offset.value = index;
        source.connect(context.destination);
        source.start();
    })));
    assertEqual(all.map(([data]) => data[4095]), Array.from({length: 12}, (unused, index) => index));
});

test('a context that nothing holds still finishes its rendering', async () => {
    let done = null;
    (() => { done = new OfflineAudioContext(1, 44100, RATE).startRendering(); })();
    for (let i = 0; i < 20; i++) new ArrayBuffer(1 << 20);
    assertEqual((await done).length, 44100);
});

// ----------------------------------------------------------- AudioBuffer

test('AudioBuffer: made by the constructor and by createBuffer', async () => {
    const buffer = new AudioBuffer({numberOfChannels: 3, length: 100, sampleRate: 22050});
    assertEqual([buffer.numberOfChannels, buffer.length, buffer.sampleRate, buffer.duration], [3, 100, 22050, 100 / 22050]);
    assertEqual(new AudioBuffer({length: 5, sampleRate: 8000}).numberOfChannels, 1);
    const context = new OfflineAudioContext(1, 128, RATE);
    // The rate of a buffer need not be that of the context.
    const made = context.createBuffer(2, 50, 96000);
    assert(made instanceof AudioBuffer, 'an AudioBuffer');
    assertEqual([made.numberOfChannels, made.length, made.sampleRate], [2, 50, 96000]);
    const data = made.getChannelData(1);
    assert(data instanceof Float32Array && data.length === 50 && data.every((value) => value === 0), 'silence at first');
    // The same array every time, and what is written to it is in the buffer.
    assert(made.getChannelData(1) === data && made.getChannelData(0) !== data, 'one array for each channel');
    data[7] = 0.5;
    assertEqual(made.getChannelData(1)[7], 0.5);
});

test('AudioBuffer: copyFromChannel and copyToChannel', async () => {
    const buffer = new AudioBuffer({numberOfChannels: 2, length: 8, sampleRate: RATE});
    buffer.copyToChannel(Float32Array.of(1, 2, 3), 1, 4);
    assertEqual(Array.from(buffer.getChannelData(1)), [0, 0, 0, 0, 1, 2, 3, 0]);
    assertEqual(Array.from(buffer.getChannelData(0)), [0, 0, 0, 0, 0, 0, 0, 0]);
    // More than fits: the rest is left out.
    buffer.copyToChannel(Float32Array.of(7, 8, 9), 0, 6);
    assertEqual(Array.from(buffer.getChannelData(0)), [0, 0, 0, 0, 0, 0, 7, 8]);
    buffer.copyToChannel(Float32Array.of(5), 0, 100); // behind the end: nothing
    const out = new Float32Array(4).fill(-1);
    buffer.copyFromChannel(out, 1, 5);
    assertEqual(Array.from(out), [2, 3, 0, -1], 'the rest of the array is kept');
    buffer.copyFromChannel(out, 1);
    assertEqual(Array.from(out), [0, 0, 0, 0]);
    buffer.copyFromChannel(out, 0, 100); // behind the end: nothing
    assertThrows('IndexSizeError', () => buffer.copyFromChannel(out, 2));
    assertThrows('IndexSizeError', () => buffer.copyToChannel(out, 2));
    assertThrows('IndexSizeError', () => buffer.getChannelData(2));
    assertThrows('TypeError', () => buffer.copyFromChannel([0], 0));
    assertThrows('TypeError', () => buffer.copyToChannel(new Float64Array(1), 0));
    assertThrows('TypeError', () => buffer.copyFromChannel(out));
});

test('AudioBuffer: a rendered buffer can be read in parts and written to', async () => {
    const context = new OfflineAudioContext(2, 512, RATE);
    const source = bufferSource(context, Array.from({length: 512}, (unused, n) => n), Array.from({length: 512}, (unused, n) => -n));
    source.connect(context.destination);
    source.start();
    const buffer = await context.startRendering();
    // Before getChannelData: read from where the rendering left it.
    const part = new Float32Array(3);
    buffer.copyFromChannel(part, 1, 100);
    assertEqual(Array.from(part), [-100, -101, -102]);
    buffer.copyToChannel(Float32Array.of(9, 9), 0, 10);
    assertEqual(Array.from(buffer.getChannelData(0).subarray(8, 14)), [8, 9, 9, 9, 12, 13]);
    buffer.copyFromChannel(part, 0, 10);
    assertEqual(Array.from(part), [9, 9, 12]);
    // And it plays, with the change, in another context.
    const [data] = await renderAudio(1, 128, RATE, (second) => {
        const player = second.createBufferSource();
        player.buffer = buffer;
        player.connect(second.destination);
        player.start();
    });
    assertEqual(Array.from(data.subarray(8, 14)), [-0, 0, 0, 0, -0, -0].map((unused, index) => (([8, 9, 9, 9, 12, 13][index]) + (-(8 + index))) / 2), 'both channels mixed to mono');
});

test('AudioBuffer: what the constructor and createBuffer refuse', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    assertThrows('NotSupportedError', () => context.createBuffer(0, 10, RATE));
    assertThrows('NotSupportedError', () => context.createBuffer(33, 10, RATE));
    assertThrows('NotSupportedError', () => context.createBuffer(1, 0, RATE));
    assertThrows('NotSupportedError', () => context.createBuffer(1, 10, 2999));
    assertThrows('NotSupportedError', () => context.createBuffer(1, 10, 768001));
    assertThrows('TypeError', () => context.createBuffer(1, 10));
    assertThrows('TypeError', () => context.createBuffer(1, 10, Infinity));
    assertThrows('NotSupportedError', () => new AudioBuffer({length: 0, sampleRate: RATE}));
    assertThrows('TypeError', () => new AudioBuffer({length: 10}));
    assertThrows('TypeError', () => new AudioBuffer({sampleRate: RATE}));
    assertThrows('TypeError', () => new AudioBuffer());
    context.createBuffer(32, 1, 3000);
});

// ------------------------------------------------------ what there is

test('every class of the API that is implemented is there', async () => {
    const classes = ['BaseAudioContext', 'AudioContext', 'OfflineAudioContext', 'OfflineAudioCompletionEvent', 'AudioBuffer', 'AudioParam', 'AudioNode',
        'AudioDestinationNode', 'AudioListener', 'AudioScheduledSourceNode', 'AudioBufferSourceNode', 'ConstantSourceNode', 'OscillatorNode', 'PeriodicWave',
        'GainNode', 'DelayNode', 'BiquadFilterNode', 'IIRFilterNode', 'WaveShaperNode', 'DynamicsCompressorNode', 'ConvolverNode', 'StereoPannerNode',
        'PannerNode', 'ChannelSplitterNode', 'ChannelMergerNode', 'AnalyserNode'];
    for (const name of classes) assertEqual(typeof globalThis[name], 'function', name);
    const context = new OfflineAudioContext(1, 128, RATE);
    const factories = {createAnalyser: AnalyserNode, createBiquadFilter: BiquadFilterNode, createBufferSource: AudioBufferSourceNode, createChannelMerger: ChannelMergerNode,
        createChannelSplitter: ChannelSplitterNode, createConstantSource: ConstantSourceNode, createConvolver: ConvolverNode, createDelay: DelayNode,
        createDynamicsCompressor: DynamicsCompressorNode, createGain: GainNode, createOscillator: OscillatorNode, createPanner: PannerNode,
        createStereoPanner: StereoPannerNode, createWaveShaper: WaveShaperNode};
    for (const [method, Class] of Object.entries(factories)) {
        const node = context[method]();
        assert(node instanceof Class && node instanceof AudioNode && node.context === context, method);
    }
    assert(context.createIIRFilter([1], [1]) instanceof IIRFilterNode, 'createIIRFilter');
    assert(context.createPeriodicWave([0, 1], [0, 0]) instanceof PeriodicWave, 'createPeriodicWave');
    // The inheritance of the standard.
    assert(Object.getPrototypeOf(OscillatorNode) === AudioScheduledSourceNode && Object.getPrototypeOf(AudioScheduledSourceNode) === AudioNode, 'sources');
    assert(Object.getPrototypeOf(AudioNode) === EventTarget && Object.getPrototypeOf(AudioContext) === BaseAudioContext, 'nodes and contexts');
    assert(Object.getPrototypeOf(OfflineAudioCompletionEvent) === Event, 'the event');
    // A node made for one context cannot be made without one.
    assertThrows('TypeError', () => new GainNode());
    assertThrows('TypeError', () => new GainNode({}));
    assertThrows('TypeError', () => GainNode(context), 'without new');
});

test('what is not implemented is not there', async () => {
    const context = new OfflineAudioContext(1, 128, RATE);
    // docs/webaudio.md lists these.  A page that tests for them must get "no".
    for (const name of ['AudioWorklet', 'AudioWorkletNode', 'AudioWorkletProcessor', 'ScriptProcessorNode', 'AudioProcessingEvent', 'MediaElementAudioSourceNode',
        'MediaStreamAudioSourceNode', 'MediaStreamAudioDestinationNode', 'MediaStreamTrackAudioSourceNode', 'webkitAudioContext', 'webkitOfflineAudioContext']) {
        assertEqual(typeof globalThis[name], 'undefined', name);
    }
    for (const name of ['audioWorklet', 'createScriptProcessor', 'createMediaElementSource', 'createMediaStreamSource', 'createMediaStreamDestination',
        'createMediaStreamTrackSource', 'createJavaScriptNode', 'createGainNode', 'createDelayNode']) {
        assert(!(name in context), `${name} of an OfflineAudioContext`);
        assert(!(name in AudioContext.prototype), `${name} of an AudioContext`);
    }
});
