// AudioContext: the context that plays.  The runner is started with
// "--audio null", so each context plays into a sink without a device, which
// asks for frames in real time as a sound card would; nothing is heard.
// "--audio-capture" keeps what the sink got, for __runner.audioCapture().
//
// Times here depend on the load of the machine, so the tests ask only for
// what holds on a slow one: the time goes on, stands while suspended, and
// never runs ahead of the clock by more than the sink may ask in advance.
'use strict';

const TAU = 2 * Math.PI;
const until = async (condition, what, limit = 20000) => {
    const start = performance.now();
    while (!condition()) {
        if (performance.now() - start > limit) throw new Error(`timed out: ${what}`);
        await sleep(5);
    }
};
// What the context made as the `index`th of this test file has played: the channels as arrays.
const captured = (index) => {
    const capture = __runner.audioCapture()[index];
    const samples = new Float32Array(capture.data);
    return {sampleRate: capture.sampleRate, channels: Array.from({length: capture.channels}, (unused, channel) => samples.filter((value, n) => n % capture.channels === channel))};
};
let made = 0; // contexts made so far, for captured()
// The first frame whose time is at or after `time`: where a source started or stopped at `time` begins or ends.
const frameAt = (time, rate = 48000) => {
    let frame = Math.ceil(time * rate);
    while ((frame - 1) / rate >= time) frame--;
    while (frame / rate < time) frame++;
    return frame;
};

test('a new context starts by itself: suspended, then running', async () => {
    const context = new AudioContext();
    const index = made++;
    assert(context instanceof BaseAudioContext, 'a BaseAudioContext');
    // No rule of this runtime holds a context back until the user did something (docs/webaudio.md).
    assertEqual(context.state, 'suspended');
    const states = [];
    context.addEventListener('statechange', (event) => { states.push(`${event.type} ${context.state}`); });
    await until(() => context.state === 'running', 'running');
    assertEqual(states, ['statechange running']);
    assertEqual([context.sampleRate, context.destination.channelCount, context.destination.maxChannelCount, context.destination.channelCountMode], [48000, 2, 2, 'explicit']);
    assertEqual(context.baseLatency, 128 / 48000);
    assert(context.outputLatency >= 0 && context.outputLatency < 1, `outputLatency ${context.outputLatency}`);
    await context.resume(); // running already: resolves
    await context.close();
    assertEqual(captured(index).sampleRate, 48000);
});

test('currentTime follows the clock', async () => {
    const context = new AudioContext();
    made++;
    await until(() => context.state === 'running', 'running');
    const [time0, clock0] = [context.currentTime, performance.now()];
    await until(() => context.currentTime >= time0 + 0.5, 'half a second of audio');
    const [time1, clock1] = [context.currentTime, performance.now()];
    // Half a second of audio took about half a second.  The sink asks for
    // 10 ms at a time and makes up for at most 100 ms it was late.
    const elapsed = (clock1 - clock0) / 1000;
    assert(time1 - time0 <= elapsed + 0.15, `${time1 - time0} s of audio in ${elapsed} s`);
    assert(elapsed >= 0.35, `half a second of audio in only ${elapsed} s`);
    // The time moves in whole render quanta.
    assertEqual(Math.round(time1 * 48000) % 128, 0);
    const stamp = context.getOutputTimestamp();
    assert(stamp.contextTime <= context.currentTime && stamp.contextTime >= 0 && stamp.performanceTime <= performance.now(), 'getOutputTimestamp');
    await context.close();
});

test('suspend holds the time, resume lets it go on, close ends the context', async () => {
    const context = new AudioContext();
    made++;
    const states = [];
    context.onstatechange = () => { states.push(context.state); };
    await until(() => context.state === 'running', 'running');
    await until(() => context.currentTime > 0.05, 'some audio');
    await context.suspend();
    assertEqual(context.state, 'suspended');
    const held = context.currentTime;
    await sleep(200);
    assertEqual(context.currentTime, held, 'the time stands');
    await context.suspend(); // suspended already: resolves
    await context.resume();
    assertEqual(context.state, 'running');
    await until(() => context.currentTime > held + 0.05, 'audio after resume');
    await context.close();
    assertEqual(context.state, 'closed');
    assertEqual(states, ['running', 'suspended', 'running', 'closed']);
    const closedAt = context.currentTime;
    await sleep(100);
    assertEqual(context.currentTime, closedAt, 'the time stands after close');
    await assertRejects('InvalidStateError', context.resume(), 'resume after close');
    await assertRejects('InvalidStateError', context.suspend(), 'suspend after close');
    await assertRejects('InvalidStateError', context.close(), 'close after close');
});

test('a source ends and the page hears of it; a stopped one too', async () => {
    const context = new AudioContext();
    made++;
    const log = [];
    const buffer = context.createBuffer(1, 2400, 48000); // 50 ms
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = (event) => { log.push(`buffer ${event.type} at ${context.currentTime >= 0.05}`); };
    source.start();
    const oscillator = context.createOscillator();
    oscillator.connect(context.createGain()); // not connected to the destination: it ends all the same
    oscillator.addEventListener('ended', () => { log.push('oscillator'); });
    oscillator.start();
    oscillator.stop(context.currentTime + 0.1);
    await until(() => log.length === 2, 'two ended events');
    assertEqual(log.sort(), ['buffer ended at true', 'oscillator']);
    await context.close();
});

test('what the destination gets is what the graph makes', async () => {
    const context = new AudioContext();
    const index = made++;
    await until(() => context.state === 'running', 'running');
    // A tone on the left and a constant on the right, from a known time on.
    const merger = context.createChannelMerger(2);
    const oscillator = new OscillatorNode(context, {frequency: 750});
    const constant = new ConstantSourceNode(context, {offset: 0.25});
    oscillator.connect(merger, 0, 0);
    constant.connect(merger, 0, 1);
    merger.connect(context.destination);
    const when = context.currentTime + 0.1;
    oscillator.start(when);
    constant.start(when);
    constant.stop(when + 0.05);
    await until(() => context.currentTime > when + 0.2, 'the tone was played');
    await context.close();
    const {channels: [left, right]} = captured(index);
    const first = frameAt(when), last = frameAt(when + 0.05);
    assert(Math.abs(last - first - 2400) <= 1, '50 ms');
    assert(left.length >= first + 4800, `captured ${left.length} frames`);
    assertSamples(left, (n) => n < first ? 0 : Math.sin(TAU * 750 * (n - first) / 48000), 1e-5, 'left', 0, first + 4800);
    assertSamples(right, (n) => n >= first && n < last ? 0.25 : 0, 0, 'right', 0, first + 4800);
});

test('a suspended context plays nothing, and goes on where it was', async () => {
    const context = new AudioContext();
    const index = made++;
    await until(() => context.state === 'running', 'running');
    // A ramp as the signal, so that each frame has a value of its own.  An
    // event in the past counts from the current time: the ramp is 0 at the
    // frame where the source starts and would reach 100 at 100 s.
    const ramp = context.createConstantSource();
    ramp.offset.setValueAtTime(0, 0);
    ramp.offset.linearRampToValueAtTime(100, 100);
    ramp.connect(context.destination);
    ramp.start();
    const started = context.currentTime;
    await until(() => context.currentTime > started + 0.05, 'some audio');
    await context.suspend();
    await sleep(100);
    await context.resume();
    await until(() => context.currentTime > started + 0.2, 'more audio');
    await context.close();
    // The sink got every frame once and in order: none was lost or played twice over the pause.
    const {channels: [left]} = captured(index);
    const first = left.findIndex((value) => value !== 0) - 1;
    assert(first >= 0 && first === frameAt(started), `the source started at frame ${first}, with the time at ${started * 48000}`);
    assert(left.length >= first + 9600, `captured ${left.length} frames`);
    const slope = 100 / (100 - first / 48000);
    assertSamples(left, (n) => (n - first) / 48000 * slope, 1e-6, 'the ramp', first, first + 9600);
});

test('the sample rate and the latency a page asks for', async () => {
    const context = new AudioContext({sampleRate: 22050, latencyHint: 'playback'});
    const index = made++;
    assertEqual([context.sampleRate, context.baseLatency], [22050, 128 / 22050]);
    await until(() => context.currentTime > 0.05, 'audio at 22050 Hz');
    await context.close();
    assertEqual(captured(index).sampleRate, 22050);
    for (const latencyHint of ['interactive', 'balanced', 0.05]) {
        const other = new AudioContext({latencyHint});
        made++;
        await other.close();
    }
    assertThrows('NotSupportedError', () => new AudioContext({sampleRate: 1000}));
    assertThrows('NotSupportedError', () => new AudioContext({sampleRate: 1e6}));
    assertThrows('TypeError', () => new AudioContext({latencyHint: 'fast'}));
    assertThrows('TypeError', () => new AudioContext({sampleRate: NaN}));
    assertThrows('TypeError', () => new AudioContext(5));
});

test('the channels of the destination can be set up to maxChannelCount', async () => {
    const context = new AudioContext();
    made++;
    context.destination.channelCount = 1;
    assertEqual(context.destination.channelCount, 1);
    assertThrows('IndexSizeError', () => { context.destination.channelCount = 3; });
    assertThrows('IndexSizeError', () => { context.destination.channelCount = 0; });
    await context.close();
});

test('decodeAudioData and an OfflineAudioContext work beside a context that plays', async () => {
    const context = new AudioContext();
    made++;
    const [data] = await renderAudio(1, 128, 44100, (offline) => {
        const source = offline.createConstantSource();
        source.connect(offline.destination);
        source.start();
    });
    assertEqual(data[0], 1);
    await assertRejects('EncodingError', context.decodeAudioData(new ArrayBuffer(8)), 'not audio');
    await context.close();
    // A closed context still makes nodes; they are not heard.
    context.createGain().connect(context.destination);
});
