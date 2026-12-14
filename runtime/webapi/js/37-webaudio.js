// Web Audio (https://webaudio.github.io/web-audio-api/): AudioContext,
// OfflineAudioContext, AudioBuffer, AudioParam and the audio nodes.
//
// The classes here check their arguments as the standard says, keep what a
// page can read back (channelCount, the type of an oscillator, ...) and call
// the library in Rust (runtime/webaudio) for everything else:
// call(context, operation, numbers and arrays).  The audio graph and all
// signal processing are over there, on the audio thread.
//
//  - A node of the page is a number over there.  The library forgets a node
//    when its JavaScript object was collected and it can make no more sound.
//  - What a task tells the library is sent to the audio thread together, in
//    a microtask at the end of the task (`send`).
//  - What happens on other threads (a source ended, a file is decoded, the
//    offline rendering is done) arrives through `events`, in a task.
//  - An AudioBuffer keeps its samples here once the page has asked for them
//    (getChannelData); a buffer that was decoded or rendered keeps them only
//    in the library until then.
//
// Not implemented, and so not there (docs/webaudio.md): AudioWorklet,
// ScriptProcessorNode, and the nodes for media elements and media streams.
(function (native, internal) {
    'use strict';
    const audio = internal.audio;
    if (!audio) return;
    delete internal.audio;
    const {Event, EventTarget, DOMException} = internal;
    const setTimeout = globalThis.setTimeout;
    const names = JSON.parse(audio.names);
    const OP = {}, KIND = {};
    names.ops.forEach((name, number) => { OP[name] = number; });
    names.kinds.forEach((name, number) => { KIND[name] = number; });

    // ------------------------------------------------------------- basics

    // Only the classes of this file can make their objects: `new GainNode()`
    // is for the page, `new AudioParam()` is not.
    const KEY = Symbol('webaudio');
    const illegal = (key) => { if (key !== KEY) throw new TypeError('Illegal constructor'); };

    // object -> what the runtime knows of it.
    const states = new WeakMap();
    const S = (object) => {
        const state = states.get(object);
        if (!state) throw new TypeError('Illegal invocation');
        return state;
    };
    const error = (name, message) => new DOMException(message, name);
    const later = (callback) => { setTimeout(callback, 0); };
    const report = (callback) => { try { callback(); } catch (e) { internal.reportError(e); } };
    const fire = (target, event) => internal.dispatch(target, event, true);

    // The conversions of WebIDL for the types this API uses.
    const toFloat = (value, what) => {
        const number = Number(value);
        if (!Number.isFinite(number) || !Number.isFinite(Math.fround(number))) throw new TypeError(`${what}: The provided float value is non-finite.`);
        return Math.fround(number);
    };
    const toDouble = (value, what) => {
        const number = Number(value);
        if (!Number.isFinite(number)) throw new TypeError(`${what}: The provided double value is non-finite.`);
        return number;
    };
    const toUnsigned = (value) => { const number = Number(value); return Number.isFinite(number) ? Math.trunc(number) >>> 0 : 0; };
    const toEnum = (value, values, what) => {
        const text = String(value);
        if (!values.includes(text)) throw new TypeError(`${what}: The provided value '${text}' is not a valid enum value.`);
        return text;
    };
    const dictionary = (options, what) => {
        if (options === undefined || options === null) return {};
        if (typeof options !== 'object' && typeof options !== 'function') throw new TypeError(`${what}: The provided value is not an object.`);
        return options;
    };
    const required = (count, least, what) => {
        if (count < least) throw new TypeError(`${what}: ${least} argument${least > 1 ? 's' : ''} required, but only ${count} present.`);
    };
    // A sequence<float> or sequence<double> as an array of the right type.
    const sequence = (value, Type, convert, what) => {
        if (value === null || typeof value !== 'object' || typeof value[Symbol.iterator] !== 'function') throw new TypeError(`${what}: The provided value cannot be converted to a sequence.`);
        return Type.from(Array.from(value, (item) => convert(item, what)));
    };
    const typed = (value, Type, what) => {
        if (!(value instanceof Type)) throw new TypeError(`${what}: parameter is not of type '${Type.name}'.`);
        return value;
    };

    // ------------------------------------------------------ the library

    // Every context by its number, so that the events of the library find it.
    const contexts = new Map(); // number -> WeakRef of the state
    // The states of the contexts that work without the page holding them:
    // a context that plays, one that renders.
    const working = new Set();
    let nextContext = 1;

    const call = (cs, op, ...args) => audio.call(cs.native, op, ...args);
    // The same for what the audio thread must hear of: it is told at the end of the task.
    const send = (cs, op, ...args) => {
        const result = audio.call(cs.native, op, ...args);
        if (!cs.flushing) {
            cs.flushing = true;
            queueMicrotask(() => { cs.flushing = false; audio.call(cs.native, OP.Flush); });
        }
        return result;
    };
    // The library forgets a node, a buffer or a wave when its JavaScript object was collected.
    const collected = new FinalizationRegistry((held) => {
        if (held.buffer) { if (held.buffer.id) call(held.buffer.cs, OP.ReleaseBuffer, held.buffer.id); } else send(held.cs, held.op, held.id);
    });

    // An OfflineAudioContext begins to render: it is "running" at once, and
    // the page hears of it in a task.  The rendering may be done, or stop at
    // a suspend(), before that task runs; then the page hears of "running"
    // first all the same (announceRunning before the next change).
    const beginRunning = (cs) => {
        cs.state = 'running';
        cs.unannounced = true;
        later(() => announceRunning(cs));
    };
    const announceRunning = (cs) => {
        if (!cs.unannounced) return;
        cs.unannounced = false;
        report(() => fire(cs.object, new Event('statechange')));
    };

    const takeEvents = (cs) => {
        for (const [kind, a, b] of JSON.parse(call(cs, OP.TakeEvents))) {
            if (kind === 1) {
                // A source ended.  It was held until now so that the page hears of it.
                const node = cs.sources.get(a);
                cs.sources.delete(a);
                if (node) report(() => fire(node, new Event('ended')));
            } else if (kind === 3 || kind === 4) {
                const request = cs.decodes.get(a);
                cs.decodes.delete(a);
                if (request) report(() => request(kind === 3 ? b : 0));
            } else if (kind === 5) {
                if (cs.rendered) report(() => cs.rendered(a));
            } else if (kind === 6) {
                const resolve = cs.suspends.get(a);
                cs.suspends.delete(a);
                announceRunning(cs);
                cs.state = 'suspended';
                if (resolve) report(resolve);
                report(() => fire(cs.object, new Event('statechange')));
            }
        }
    };
    audio.hooks(
        (name, message) => {
            if (name === 'TypeError') throw new TypeError(message);
            if (name === 'RangeError') throw new RangeError(message);
            throw error(name, message);
        },
        (number) => {
            const cs = contexts.get(number)?.deref();
            if (cs) takeEvents(cs);
            else contexts.delete(number);
        });

    // ------------------------------------------------------- AudioBuffer

    // The sample rates createBuffer() and the contexts take.  The standard
    // asks for 8000 to 96000 at least; this is the range of Chromium.
    const MIN_RATE = 3000, MAX_RATE = 768000;
    const MAX_CHANNELS = 32;

    const makeBuffer = (channels, length, sampleRate, nativeCopy) => {
        const buffer = new AudioBuffer(KEY);
        // `native`: the copy the library has ({cs, id}; id 0: none), and
        // whether it still is what the arrays hold.
        const bs = {channels, length, sampleRate, arrays: null, native: nativeCopy || {cs: null, id: 0}, exposed: false, changed: false, memory: null};
        if (nativeCopy) bs.memory = audio.memory(channels * length * 4);
        else bs.arrays = Array.from({length: channels}, () => new Float32Array(length));
        states.set(buffer, bs);
        collected.register(buffer, {buffer: bs.native});
        return buffer;
    };
    // The samples as arrays of the page: read from the library when they are only there.
    const arraysOf = (bs) => {
        if (!bs.arrays) {
            bs.arrays = Array.from({length: bs.channels}, (unused, channel) => {
                const data = new Float32Array(bs.length);
                call(bs.native.cs, OP.ReadBuffer, bs.native.id, channel, 0, data);
                return data;
            });
            bs.memory = null;
        }
        return bs.arrays;
    };
    // "Acquire the content" of the standard: the samples as they are now, for
    // a node of the context `cs`.  Returns the number of the copy in the library.
    const acquire = (bs, cs) => {
        const copy = bs.native;
        // The page holds the arrays (getChannelData) and may have written to
        // them since the last time: nothing tells, so they are copied again.
        if (copy.id && copy.cs === cs && !bs.exposed && !bs.changed) return copy.id;
        const arrays = arraysOf(bs);
        if (copy.id) call(copy.cs, OP.ReleaseBuffer, copy.id);
        copy.cs = cs;
        copy.id = call(cs, OP.CreateBuffer, bs.sampleRate, bs.length, ...arrays);
        bs.changed = false;
        return copy.id;
    };

    class AudioBuffer {
        constructor(options) {
            if (options === KEY) return;
            required(arguments.length, 1, "Failed to construct 'AudioBuffer'");
            const what = "Failed to construct 'AudioBuffer'";
            options = dictionary(options, what);
            if (options.length === undefined || options.sampleRate === undefined) throw new TypeError(`${what}: required member ${options.length === undefined ? 'length' : 'sampleRate'} is undefined.`);
            const channels = options.numberOfChannels === undefined ? 1 : toUnsigned(options.numberOfChannels);
            const length = toUnsigned(options.length);
            const sampleRate = toFloat(options.sampleRate, what);
            if (channels < 1 || channels > MAX_CHANNELS) throw error('NotSupportedError', `${what}: The number of channels provided (${channels}) is outside the range [1, ${MAX_CHANNELS}].`);
            if (length < 1) throw error('NotSupportedError', `${what}: The number of frames provided (${length}) is less than or equal to the minimum bound (0).`);
            if (sampleRate < MIN_RATE || sampleRate > MAX_RATE) throw error('NotSupportedError', `${what}: The sample rate provided (${sampleRate}) is outside the range [${MIN_RATE}, ${MAX_RATE}].`);
            return makeBuffer(channels, length, sampleRate);
        }
        get sampleRate() { return S(this).sampleRate; }
        get length() { return S(this).length; }
        get duration() { const bs = S(this); return bs.length / bs.sampleRate; }
        get numberOfChannels() { return S(this).channels; }
        getChannelData(channel) {
            const bs = S(this);
            required(arguments.length, 1, "Failed to execute 'getChannelData' on 'AudioBuffer'");
            channel = toUnsigned(channel);
            if (channel >= bs.channels) throw error('IndexSizeError', `Failed to execute 'getChannelData' on 'AudioBuffer': channel index (${channel}) exceeds number of channels (${bs.channels}).`);
            bs.exposed = true;
            return arraysOf(bs)[channel];
        }
        copyFromChannel(destination, channelNumber, bufferOffset = 0) {
            const bs = S(this), what = "Failed to execute 'copyFromChannel' on 'AudioBuffer'";
            required(arguments.length, 2, what);
            typed(destination, Float32Array, what);
            channelNumber = toUnsigned(channelNumber);
            bufferOffset = toUnsigned(bufferOffset);
            if (channelNumber >= bs.channels) throw error('IndexSizeError', `${what}: The channelNumber provided (${channelNumber}) is outside the range [0, ${bs.channels - 1}].`);
            const count = Math.max(0, Math.min(bs.length - bufferOffset, destination.length));
            if (!count) return;
            if (bs.arrays) destination.set(bs.arrays[channelNumber].subarray(bufferOffset, bufferOffset + count));
            else call(bs.native.cs, OP.ReadBuffer, bs.native.id, channelNumber, bufferOffset, destination.subarray(0, count));
        }
        copyToChannel(source, channelNumber, bufferOffset = 0) {
            const bs = S(this), what = "Failed to execute 'copyToChannel' on 'AudioBuffer'";
            required(arguments.length, 2, what);
            typed(source, Float32Array, what);
            channelNumber = toUnsigned(channelNumber);
            bufferOffset = toUnsigned(bufferOffset);
            if (channelNumber >= bs.channels) throw error('IndexSizeError', `${what}: The channelNumber provided (${channelNumber}) is outside the range [0, ${bs.channels - 1}].`);
            const count = Math.max(0, Math.min(bs.length - bufferOffset, source.length));
            if (!count) return;
            arraysOf(bs)[channelNumber].set(source.subarray(0, count), bufferOffset);
            bs.changed = true;
        }
    }

    // -------------------------------------------------------- AudioParam

    const RATES = ['a-rate', 'k-rate'];
    const EVENT = {setValue: 0, linear: 1, exponential: 2, target: 3, curve: 4};

    // `info`: [default, min, max] from the library.  `fixed`: the rate cannot be changed.
    const makeParam = (ns, index, info, rate = 'a-rate', fixed = false) => {
        const param = new AudioParam(KEY);
        states.set(param, {ns, index, defaultValue: info[0], minValue: info[1], maxValue: info[2], rate, fixed, value: info[0], automated: false});
        return param;
    };
    // The time of an automation method: a double that is not negative.
    const time = (value, what) => {
        const seconds = toDouble(value, what);
        if (seconds < 0) throw new RangeError(`${what}: The time provided (${seconds}) is less than the minimum bound (0).`);
        return seconds;
    };
    const automate = (param, kind, value, when, extra, curve) => {
        const ps = S(param);
        send(ps.ns.cs, OP.ParamEvent, ps.ns.id, ps.index, kind, value, when, extra, curve);
        ps.automated = true;
        return param;
    };

    class AudioParam {
        constructor(key) { illegal(key); }
        get value() {
            const ps = S(this);
            // Without automation the value is the one that was set.
            return ps.automated ? call(ps.ns.cs, OP.ParamValue, ps.ns.id, ps.index) : ps.value;
        }
        set value(value) {
            const ps = S(this);
            value = toFloat(value, "Failed to set the 'value' property on 'AudioParam'");
            send(ps.ns.cs, OP.ParamSet, ps.ns.id, ps.index, value);
            ps.value = value;
        }
        get automationRate() { return S(this).rate; }
        set automationRate(rate) {
            const ps = S(this);
            rate = String(rate);
            if (!RATES.includes(rate) || rate === ps.rate) return;
            if (ps.fixed) throw error('InvalidStateError', `Failed to set the 'automationRate' property on 'AudioParam': the rate of this AudioParam cannot be changed.`);
            ps.rate = rate;
            send(ps.ns.cs, OP.ParamRate, ps.ns.id, ps.index, rate === 'a-rate');
        }
        get defaultValue() { return S(this).defaultValue; }
        get minValue() { return S(this).minValue; }
        get maxValue() { return S(this).maxValue; }
        setValueAtTime(value, startTime) {
            const what = "Failed to execute 'setValueAtTime' on 'AudioParam'";
            required(arguments.length, 2, what);
            return automate(this, EVENT.setValue, toFloat(value, what), time(startTime, what), 0);
        }
        linearRampToValueAtTime(value, endTime) {
            const what = "Failed to execute 'linearRampToValueAtTime' on 'AudioParam'";
            required(arguments.length, 2, what);
            return automate(this, EVENT.linear, toFloat(value, what), time(endTime, what), 0);
        }
        exponentialRampToValueAtTime(value, endTime) {
            const what = "Failed to execute 'exponentialRampToValueAtTime' on 'AudioParam'";
            required(arguments.length, 2, what);
            value = toFloat(value, what);
            if (value === 0) throw new RangeError(`${what}: The float target value provided (0) should not be in the range (-1.40130e-45, 1.40130e-45).`);
            return automate(this, EVENT.exponential, value, time(endTime, what), 0);
        }
        setTargetAtTime(target, startTime, timeConstant) {
            const what = "Failed to execute 'setTargetAtTime' on 'AudioParam'";
            required(arguments.length, 3, what);
            target = toFloat(target, what);
            startTime = time(startTime, what);
            timeConstant = toFloat(timeConstant, what);
            if (timeConstant < 0) throw new RangeError(`${what}: Time constant must be a finite non-negative number: ${timeConstant}`);
            return automate(this, EVENT.target, target, startTime, timeConstant);
        }
        setValueCurveAtTime(values, startTime, duration) {
            const what = "Failed to execute 'setValueCurveAtTime' on 'AudioParam'";
            required(arguments.length, 3, what);
            values = sequence(values, Float32Array, toFloat, what);
            startTime = time(startTime, what);
            duration = toDouble(duration, what);
            if (values.length < 2) throw error('InvalidStateError', `${what}: The curve length provided (${values.length}) is less than the minimum bound (2).`);
            if (duration <= 0) throw new RangeError(`${what}: The duration provided (${duration}) is less than or equal to the minimum bound (0).`);
            return automate(this, EVENT.curve, 0, startTime, duration, values);
        }
        cancelScheduledValues(cancelTime) {
            const ps = S(this), what = "Failed to execute 'cancelScheduledValues' on 'AudioParam'";
            required(arguments.length, 1, what);
            send(ps.ns.cs, OP.ParamCancel, ps.ns.id, ps.index, time(cancelTime, what), false);
            return this;
        }
        cancelAndHoldAtTime(cancelTime) {
            const ps = S(this), what = "Failed to execute 'cancelAndHoldAtTime' on 'AudioParam'";
            required(arguments.length, 1, what);
            send(ps.ns.cs, OP.ParamCancel, ps.ns.id, ps.index, time(cancelTime, what), true);
            ps.automated = true;
            return this;
        }
    }

    // --------------------------------------------------------- AudioNode

    const MODES = ['max', 'clamped-max', 'explicit'];
    const INTERPRETATIONS = ['speakers', 'discrete'];

    // What a kind of node allows for its channels.  `most`: the largest
    // channelCount; `noMax`: channelCountMode cannot be "max"; `fixed`:
    // nothing can be changed.  The errors are those of the standard.
    const limited = {most: 2, noMax: true};
    const channelRules = {Convolver: limited, Panner: limited, StereoPanner: limited, DynamicsCompressor: limited, ChannelSplitter: {fixed: true}, ChannelMerger: {fixedCount: true}};
    const checkChannels = (ns, count, mode, interpretation, what) => {
        const rules = channelRules[ns.kind] || {};
        if (ns.kind === 'Destination') {
            if (ns.cs.offline && (count !== ns.channelCount || mode !== ns.mode)) throw error('InvalidStateError', `${what}: the channels of the destination of an OfflineAudioContext cannot be changed.`);
            if (count < 1 || count > ns.maxChannelCount) throw error('IndexSizeError', `${what}: The channel count provided (${count}) is outside the range [1, ${ns.maxChannelCount}].`);
            return;
        }
        if (count < 1 || count > MAX_CHANNELS) throw error('NotSupportedError', `${what}: The channel count provided (${count}) is outside the range [1, ${MAX_CHANNELS}].`);
        if (rules.fixed && (count !== ns.channelCount || mode !== 'explicit' || interpretation !== 'discrete')) throw error('InvalidStateError', `${what}: the channels of a ChannelSplitterNode cannot be changed.`);
        if (rules.fixedCount && (count !== 1 || mode !== 'explicit')) throw error('InvalidStateError', `${what}: the channels of a ChannelMergerNode cannot be changed.`);
        if (rules.most && count > rules.most) throw error('NotSupportedError', `${what}: The channel count provided (${count}) is outside the range [1, ${rules.most}].`);
        if (rules.noMax && mode === 'max') throw error('NotSupportedError', `${what}: 'max' is not allowed.`);
    };
    const setChannels = (node, count, mode, interpretation, what) => {
        const ns = S(node);
        checkChannels(ns, count, mode, interpretation, what);
        ns.channelCount = count;
        ns.mode = mode;
        ns.interpretation = interpretation;
        send(ns.cs, OP.SetChannels, ns.id, count, MODES.indexOf(mode), interpretation === 'speakers');
    };

    const contextState = (context, what) => {
        const cs = states.get(context);
        if (!(context instanceof BaseAudioContext) || !cs) throw new TypeError(`${what}: parameter 1 is not of type 'BaseAudioContext'.`);
        return cs;
    };

    // Makes the node of `kind` in the library for the object `node`.
    // `shape`: {inputs, outputs, count, mode, interpretation} of the kind;
    // `extra`: what the library needs to make it (lib.rs, CreateNode).
    // Returns the state; `info` in it has the AudioParams of the library.
    const initNode = (node, context, kind, options, shape, ...extra) => {
        const what = `Failed to construct '${node.constructor.name}'`;
        const cs = contextState(context, what);
        const ns = {cs, context, kind, id: 0, inputs: shape.inputs, outputs: shape.outputs,
            channelCount: shape.count ?? 2, mode: shape.mode || 'max', interpretation: shape.interpretation || 'speakers'};
        if (options) {
            const count = options.channelCount === undefined ? ns.channelCount : toUnsigned(options.channelCount);
            const mode = options.channelCountMode === undefined ? ns.mode : toEnum(options.channelCountMode, MODES, what);
            const interpretation = options.channelInterpretation === undefined ? ns.interpretation : toEnum(options.channelInterpretation, INTERPRETATIONS, what);
            checkChannels(ns, count, mode, interpretation, what);
            ns.channelCount = count;
            ns.mode = mode;
            ns.interpretation = interpretation;
        }
        const [id, ...info] = JSON.parse(send(cs, OP.CreateNode, KIND[kind], ns.channelCount, MODES.indexOf(ns.mode), ns.interpretation === 'speakers', ...extra));
        ns.id = id;
        ns.info = info;
        states.set(node, ns);
        collected.register(node, {cs, op: OP.Release, id});
        return ns;
    };

    class AudioNode extends EventTarget {
        constructor(key) { illegal(key); super(); }
        get context() { return S(this).context; }
        get numberOfInputs() { return S(this).inputs; }
        get numberOfOutputs() { return S(this).outputs; }
        get channelCount() { return S(this).channelCount; }
        set channelCount(count) {
            const ns = S(this);
            setChannels(this, toUnsigned(count), ns.mode, ns.interpretation, "Failed to set the 'channelCount' property on 'AudioNode'");
        }
        get channelCountMode() { return S(this).mode; }
        set channelCountMode(mode) {
            const ns = S(this);
            mode = String(mode);
            // An attribute ignores a value that is not of its enum.
            if (MODES.includes(mode)) setChannels(this, ns.channelCount, mode, ns.interpretation, "Failed to set the 'channelCountMode' property on 'AudioNode'");
        }
        get channelInterpretation() { return S(this).interpretation; }
        set channelInterpretation(interpretation) {
            const ns = S(this);
            interpretation = String(interpretation);
            if (INTERPRETATIONS.includes(interpretation)) setChannels(this, ns.channelCount, ns.mode, interpretation, "Failed to set the 'channelInterpretation' property on 'AudioNode'");
        }
        connect(destination, output = 0, input = 0) {
            const ns = S(this), what = "Failed to execute 'connect' on 'AudioNode'";
            required(arguments.length, 1, what);
            const target = states.get(destination);
            const toParam = destination instanceof AudioParam;
            if (!target || !(toParam || destination instanceof AudioNode)) throw new TypeError(`${what}: parameter 1 is not of type 'AudioNode' or 'AudioParam'.`);
            const to = toParam ? target.ns : target;
            output = toUnsigned(output);
            input = toParam ? 0 : toUnsigned(input);
            if (to.cs !== ns.cs) throw error('InvalidAccessError', `${what}: cannot connect to ${toParam ? 'an AudioParam' : 'a destination'} belonging to a different audio context.`);
            if (output >= ns.outputs) throw error('IndexSizeError', `${what}: output index (${output}) exceeds number of outputs (${ns.outputs}).`);
            if (!toParam && input >= to.inputs) throw error('IndexSizeError', `${what}: input index (${input}) exceeds number of inputs (${to.inputs}).`);
            send(ns.cs, OP.Connect, ns.id, output, to.id, toParam ? target.index : input, toParam);
            return toParam ? undefined : destination;
        }
        disconnect(destination, output, input) {
            const ns = S(this), what = "Failed to execute 'disconnect' on 'AudioNode'";
            const outputIndex = (value) => {
                value = toUnsigned(value);
                if (value >= ns.outputs) throw error('IndexSizeError', `${what}: The output index provided (${value}) is outside the range [0, ${Math.max(0, ns.outputs - 1)}].`);
                return value;
            };
            // The forms of the library (control.rs, disconnect).
            if (arguments.length === 0) return void send(ns.cs, OP.Disconnect, ns.id, 0);
            const target = states.get(destination);
            if (destination instanceof AudioParam && target) {
                if (output === undefined) return void send(ns.cs, OP.Disconnect, ns.id, 5, 0, target.ns.id, target.index);
                return void send(ns.cs, OP.Disconnect, ns.id, 6, outputIndex(output), target.ns.id, target.index);
            }
            if (destination instanceof AudioNode && target) {
                if (output === undefined) return void send(ns.cs, OP.Disconnect, ns.id, 2, 0, target.id, 0);
                if (input === undefined) return void send(ns.cs, OP.Disconnect, ns.id, 3, outputIndex(output), target.id, 0);
                output = outputIndex(output);
                input = toUnsigned(input);
                if (input >= target.inputs) throw error('IndexSizeError', `${what}: The input index provided (${input}) is outside the range [0, ${Math.max(0, target.inputs - 1)}].`);
                return void send(ns.cs, OP.Disconnect, ns.id, 4, output, target.id, input);
            }
            if (typeof destination === 'object' || typeof destination === 'function') throw new TypeError(`${what}: parameter 1 is not of type 'AudioNode' or 'AudioParam'.`);
            send(ns.cs, OP.Disconnect, ns.id, 1, outputIndex(destination));
        }
    }

    class AudioDestinationNode extends AudioNode {
        constructor(key) { super(key); }
        get maxChannelCount() { return S(this).maxChannelCount; }
    }

    // An AudioParam of `options` gets its first value.
    const initial = (param, options, name, what) => {
        if (options[name] === undefined) return;
        const ps = S(param), value = toFloat(options[name], what);
        send(ps.ns.cs, OP.ParamSet, ps.ns.id, ps.index, value);
        ps.value = value;
    };
    // Getters for the AudioParams of a class; `params` in the state holds them by name.
    const paramGetters = (Class, ...paramNames) => {
        for (const name of paramNames) Object.defineProperty(Class.prototype, name, {get() { return S(this).params[name]; }, configurable: true, enumerable: true});
    };
    const construct = (count, Class) => required(count, 1, `Failed to construct '${Class.name}'`);

    // ------------------------------------------------------- the sources

    class AudioScheduledSourceNode extends AudioNode {
        constructor(key) { super(key); }
        start(when = 0) {
            const ns = S(this), what = `Failed to execute 'start' on '${this.constructor.name}'`;
            when = time(when, what);
            if (ns.started) throw error('InvalidStateError', `${what}: cannot call start more than once.`);
            ns.started = true;
            // The node is held until it ends: the page may have let go of it and still gets `ended`.
            ns.cs.sources.set(ns.id, this);
            send(ns.cs, OP.Start, ns.id, when, 0, -1);
        }
        stop(when = 0) {
            const ns = S(this), what = `Failed to execute 'stop' on '${this.constructor.name}'`;
            when = time(when, what);
            if (!ns.started) throw error('InvalidStateError', `${what}: cannot call stop without calling start first.`);
            send(ns.cs, OP.Stop, ns.id, when);
        }
    }
    internal.handlerAttribute(AudioScheduledSourceNode.prototype, 'ended');

    const source = {inputs: 0, outputs: 1};

    class AudioBufferSourceNode extends AudioScheduledSourceNode {
        constructor(context, options) {
            construct(arguments.length, AudioBufferSourceNode);
            super(KEY);
            const what = "Failed to construct 'AudioBufferSourceNode'";
            options = dictionary(options, what);
            const ns = initNode(this, context, 'BufferSource', null, source);
            ns.params = {playbackRate: makeParam(ns, 0, ns.info[0], 'k-rate', true), detune: makeParam(ns, 1, ns.info[1], 'k-rate', true)};
            Object.assign(ns, {buffer: null, bufferWasSet: false, loop: false, loopStart: 0, loopEnd: 0});
            initial(ns.params.playbackRate, options, 'playbackRate', what);
            initial(ns.params.detune, options, 'detune', what);
            if (options.loop !== undefined) this.loop = options.loop;
            if (options.loopStart !== undefined) this.loopStart = options.loopStart;
            if (options.loopEnd !== undefined) this.loopEnd = options.loopEnd;
            if (options.buffer !== undefined && options.buffer !== null) this.buffer = options.buffer;
        }
        get buffer() { return S(this).buffer; }
        set buffer(buffer) {
            const ns = S(this), what = "Failed to set the 'buffer' property on 'AudioBufferSourceNode'";
            if (buffer !== null && !(buffer instanceof AudioBuffer && states.has(buffer))) throw new TypeError(`${what}: The provided value is not of type 'AudioBuffer'.`);
            if (buffer !== null && ns.bufferWasSet) throw error('InvalidStateError', `${what}: Cannot set buffer to non-null after it has been already been set to a non-null buffer.`);
            if (buffer !== null) ns.bufferWasSet = true;
            ns.buffer = buffer;
            // A node that plays takes the samples now; else start() takes them.
            if (ns.started) send(ns.cs, OP.SetBuffer, ns.id, buffer ? acquire(S(buffer), ns.cs) : 0);
        }
        get loop() { return S(this).loop; }
        set loop(value) { const ns = S(this); ns.loop = !!value; send(ns.cs, OP.SetLoop, ns.id, ns.loop, ns.loopStart, ns.loopEnd); }
        get loopStart() { return S(this).loopStart; }
        set loopStart(value) {
            const ns = S(this);
            ns.loopStart = toDouble(value, "Failed to set the 'loopStart' property on 'AudioBufferSourceNode'");
            send(ns.cs, OP.SetLoop, ns.id, ns.loop, ns.loopStart, ns.loopEnd);
        }
        get loopEnd() { return S(this).loopEnd; }
        set loopEnd(value) {
            const ns = S(this);
            ns.loopEnd = toDouble(value, "Failed to set the 'loopEnd' property on 'AudioBufferSourceNode'");
            send(ns.cs, OP.SetLoop, ns.id, ns.loop, ns.loopStart, ns.loopEnd);
        }
        start(when = 0, offset, duration) {
            const ns = S(this), what = "Failed to execute 'start' on 'AudioBufferSourceNode'";
            when = time(when, what);
            if (offset !== undefined) {
                offset = toDouble(offset, what);
                if (offset < 0) throw new RangeError(`${what}: The offset provided (${offset}) is less than the minimum bound (0).`);
            }
            if (duration !== undefined) {
                duration = toDouble(duration, what);
                if (duration < 0) throw new RangeError(`${what}: The duration provided (${duration}) is less than the minimum bound (0).`);
            }
            if (ns.started) throw error('InvalidStateError', `${what}: cannot call start more than once.`);
            ns.started = true;
            ns.cs.sources.set(ns.id, this);
            if (ns.buffer) send(ns.cs, OP.SetBuffer, ns.id, acquire(S(ns.buffer), ns.cs));
            send(ns.cs, OP.Start, ns.id, when, offset ?? 0, duration ?? -1);
        }
    }
    paramGetters(AudioBufferSourceNode, 'playbackRate', 'detune');

    class ConstantSourceNode extends AudioScheduledSourceNode {
        constructor(context, options) {
            construct(arguments.length, ConstantSourceNode);
            super(KEY);
            options = dictionary(options, "Failed to construct 'ConstantSourceNode'");
            const ns = initNode(this, context, 'ConstantSource', null, source);
            ns.params = {offset: makeParam(ns, 0, ns.info[0])};
            initial(ns.params.offset, options, 'offset', "Failed to construct 'ConstantSourceNode'");
        }
    }
    paramGetters(ConstantSourceNode, 'offset');

    // A PeriodicWave is tables in the library, made for the context that first uses it.
    const waveOf = (wave, cs) => {
        const ws = S(wave);
        let id = ws.ids.get(cs);
        if (!id) {
            id = call(cs, OP.CreateWave, ws.disableNormalization, ws.real, ws.imag);
            ws.ids.set(cs, id);
            collected.register(wave, {cs, op: OP.ReleaseWave, id});
        }
        return id;
    };
    class PeriodicWave {
        constructor(context, options) {
            const what = "Failed to construct 'PeriodicWave'";
            construct(arguments.length, PeriodicWave);
            contextState(context, what);
            options = dictionary(options, what);
            let real = options.real === undefined ? null : sequence(options.real, Float32Array, toFloat, what);
            let imag = options.imag === undefined ? null : sequence(options.imag, Float32Array, toFloat, what);
            if (real && imag && real.length !== imag.length) throw error('IndexSizeError', `${what}: length of real array (${real.length}) and length of imaginary array (${imag.length}) must match.`);
            if ((real || imag) && (real || imag).length < 2) throw error('IndexSizeError', `${what}: The length of the arrays provided (${(real || imag).length}) is less than the minimum bound (2).`);
            // Nothing given: a sine.
            if (!real && !imag) { real = new Float32Array(2); imag = new Float32Array([0, 1]); }
            real ||= new Float32Array(imag.length);
            imag ||= new Float32Array(real.length);
            states.set(this, {real, imag, disableNormalization: !!options.disableNormalization, ids: new WeakMap()});
        }
    }

    const OSCILLATORS = ['sine', 'square', 'sawtooth', 'triangle', 'custom'];
    class OscillatorNode extends AudioScheduledSourceNode {
        constructor(context, options) {
            construct(arguments.length, OscillatorNode);
            super(KEY);
            const what = "Failed to construct 'OscillatorNode'";
            options = dictionary(options, what);
            const type = options.type === undefined ? 'sine' : toEnum(options.type, OSCILLATORS, what);
            const wave = options.periodicWave;
            if (wave !== undefined && !(wave instanceof PeriodicWave)) throw new TypeError(`${what}: 'periodicWave' is not of type 'PeriodicWave'.`);
            if (type === 'custom' && !wave) throw error('InvalidStateError', `${what}: A PeriodicWave must be specified if the type is set to "custom"`);
            const ns = initNode(this, context, 'Oscillator', options, source);
            ns.params = {frequency: makeParam(ns, 0, ns.info[0]), detune: makeParam(ns, 1, ns.info[1])};
            ns.type = 'sine';
            initial(ns.params.frequency, options, 'frequency', what);
            initial(ns.params.detune, options, 'detune', what);
            if (wave) this.setPeriodicWave(wave);
            else if (type !== 'sine') this.type = type;
        }
        get type() { return S(this).type; }
        set type(type) {
            const ns = S(this);
            type = String(type);
            if (!OSCILLATORS.includes(type)) return;
            if (type === 'custom') throw error('InvalidStateError', `Failed to set the 'type' property on 'OscillatorNode': 'type' cannot be set directly to 'custom'.  Use setPeriodicWave() to create a custom Oscillator type.`);
            ns.type = type;
            send(ns.cs, OP.SetOscillator, ns.id, OSCILLATORS.indexOf(type), 0);
        }
        setPeriodicWave(periodicWave) {
            const ns = S(this), what = "Failed to execute 'setPeriodicWave' on 'OscillatorNode'";
            required(arguments.length, 1, what);
            if (!(periodicWave instanceof PeriodicWave)) throw new TypeError(`${what}: parameter 1 is not of type 'PeriodicWave'.`);
            ns.type = 'custom';
            send(ns.cs, OP.SetOscillator, ns.id, OSCILLATORS.indexOf('custom'), waveOf(periodicWave, ns.cs));
        }
    }
    paramGetters(OscillatorNode, 'frequency', 'detune');

    // ------------------------------------------------- gain, delay, filters

    const through = {inputs: 1, outputs: 1};

    class GainNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, GainNode);
            super(KEY);
            options = dictionary(options, "Failed to construct 'GainNode'");
            const ns = initNode(this, context, 'Gain', options, through);
            ns.params = {gain: makeParam(ns, 0, ns.info[0])};
            initial(ns.params.gain, options, 'gain', "Failed to construct 'GainNode'");
        }
    }
    paramGetters(GainNode, 'gain');

    class DelayNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, DelayNode);
            super(KEY);
            const what = "Failed to construct 'DelayNode'";
            options = dictionary(options, what);
            const maxDelayTime = options.maxDelayTime === undefined ? 1 : toDouble(options.maxDelayTime, what);
            // Three minutes is the limit of the standard.
            if (maxDelayTime <= 0 || maxDelayTime >= 180) throw error('NotSupportedError', `${what}: The max delay time provided (${maxDelayTime}) is outside the range (0, 180).`);
            const ns = initNode(this, context, 'Delay', options, through, maxDelayTime);
            ns.params = {delayTime: makeParam(ns, 0, ns.info[0])};
            initial(ns.params.delayTime, options, 'delayTime', what);
        }
    }
    paramGetters(DelayNode, 'delayTime');

    // getFrequencyResponse of the two filter nodes.
    const frequencyResponse = (node, count, frequencyHz, magResponse, phaseResponse) => {
        const ns = S(node), what = `Failed to execute 'getFrequencyResponse' on '${node.constructor.name}'`;
        required(count, 3, what);
        typed(frequencyHz, Float32Array, what);
        typed(magResponse, Float32Array, what);
        typed(phaseResponse, Float32Array, what);
        if (magResponse.length !== frequencyHz.length || phaseResponse.length !== frequencyHz.length) throw error('InvalidAccessError', `${what}: the three arrays must have the same length.`);
        if (frequencyHz.length) call(ns.cs, OP.FrequencyResponse, ns.id, frequencyHz, magResponse, phaseResponse);
    };

    // In the order of the library (nodes.rs, BIQUAD_*).
    const BIQUADS = ['lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass'];
    class BiquadFilterNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, BiquadFilterNode);
            super(KEY);
            const what = "Failed to construct 'BiquadFilterNode'";
            options = dictionary(options, what);
            const type = options.type === undefined ? 'lowpass' : toEnum(options.type, BIQUADS, what);
            const ns = initNode(this, context, 'BiquadFilter', options, through);
            ns.params = {frequency: makeParam(ns, 0, ns.info[0]), detune: makeParam(ns, 1, ns.info[1]), Q: makeParam(ns, 2, ns.info[2]), gain: makeParam(ns, 3, ns.info[3])};
            ns.type = 'lowpass';
            for (const name of ['frequency', 'detune', 'Q', 'gain']) initial(ns.params[name], options, name, what);
            this.type = type;
        }
        get type() { return S(this).type; }
        set type(type) {
            const ns = S(this);
            type = String(type);
            if (!BIQUADS.includes(type) || type === ns.type) return;
            ns.type = type;
            send(ns.cs, OP.SetBiquadType, ns.id, BIQUADS.indexOf(type));
        }
        getFrequencyResponse(frequencyHz, magResponse, phaseResponse) { frequencyResponse(this, arguments.length, frequencyHz, magResponse, phaseResponse); }
    }
    paramGetters(BiquadFilterNode, 'frequency', 'detune', 'Q', 'gain');

    class IIRFilterNode extends AudioNode {
        constructor(context, options) {
            const what = "Failed to construct 'IIRFilterNode'";
            required(arguments.length, 2, what);
            super(KEY);
            options = dictionary(options, what);
            if (options.feedforward === undefined || options.feedback === undefined) throw new TypeError(`${what}: required member ${options.feedforward === undefined ? 'feedforward' : 'feedback'} is undefined.`);
            const feedforward = sequence(options.feedforward, Float64Array, toDouble, what);
            const feedback = sequence(options.feedback, Float64Array, toDouble, what);
            for (const [name, list] of [['feedforward', feedforward], ['feedback', feedback]]) {
                if (list.length < 1 || list.length > 20) throw error('NotSupportedError', `${what}: The number of ${name} coefficients provided (${list.length}) is outside the range [1, 20].`);
            }
            if (feedforward.every((value) => value === 0)) throw error('InvalidStateError', `${what}: At least one feedforward coefficient must be non-zero.`);
            if (feedback[0] === 0) throw error('InvalidStateError', `${what}: The first feedback coefficient cannot be zero.`);
            initNode(this, context, 'IirFilter', options, through, 0, feedforward, feedback);
        }
        getFrequencyResponse(frequencyHz, magResponse, phaseResponse) { frequencyResponse(this, arguments.length, frequencyHz, magResponse, phaseResponse); }
    }

    const OVERSAMPLES = ['none', '2x', '4x'];
    class WaveShaperNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, WaveShaperNode);
            super(KEY);
            const what = "Failed to construct 'WaveShaperNode'";
            options = dictionary(options, what);
            const oversample = options.oversample === undefined ? 'none' : toEnum(options.oversample, OVERSAMPLES, what);
            const ns = initNode(this, context, 'WaveShaper', options, through);
            ns.curve = null;
            ns.oversample = oversample;
            if (options.curve !== undefined && options.curve !== null) this.curve = sequence(options.curve, Float32Array, toFloat, what);
        }
        get curve() { return S(this).curve; }
        set curve(curve) {
            const ns = S(this), what = "Failed to set the 'curve' property on 'WaveShaperNode'";
            if (curve !== null) {
                typed(curve, Float32Array, what);
                if (curve.length < 2) throw error('InvalidStateError', `${what}: The curve length provided (${curve.length}) is less than the minimum bound (2).`);
                // The node keeps the values of now.
                curve = new Float32Array(curve);
            }
            ns.curve = curve;
            send(ns.cs, OP.SetCurve, ns.id, curve);
        }
        // The curve is applied at the sample rate of the context whatever this says (docs/webaudio.md).
        get oversample() { return S(this).oversample; }
        set oversample(value) { value = String(value); if (OVERSAMPLES.includes(value)) S(this).oversample = value; }
    }

    class DynamicsCompressorNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, DynamicsCompressorNode);
            super(KEY);
            const what = "Failed to construct 'DynamicsCompressorNode'";
            options = dictionary(options, what);
            const ns = initNode(this, context, 'DynamicsCompressor', options, {...through, mode: 'clamped-max'});
            ns.params = {};
            ['threshold', 'knee', 'ratio', 'attack', 'release'].forEach((name, index) => {
                ns.params[name] = makeParam(ns, index, ns.info[index], 'k-rate', true);
                initial(ns.params[name], options, name, what);
            });
        }
        get reduction() { const ns = S(this); return call(ns.cs, OP.Reduction, ns.id); }
    }
    paramGetters(DynamicsCompressorNode, 'threshold', 'knee', 'ratio', 'attack', 'release');

    class ConvolverNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, ConvolverNode);
            super(KEY);
            const what = "Failed to construct 'ConvolverNode'";
            options = dictionary(options, what);
            const ns = initNode(this, context, 'Convolver', options, {...through, mode: 'clamped-max'});
            ns.buffer = null;
            ns.normalize = !options.disableNormalization;
            if (options.buffer !== undefined && options.buffer !== null) this.buffer = options.buffer;
        }
        get buffer() { return S(this).buffer; }
        set buffer(buffer) {
            const ns = S(this), what = "Failed to set the 'buffer' property on 'ConvolverNode'";
            if (buffer !== null) {
                if (!(buffer instanceof AudioBuffer && states.has(buffer))) throw new TypeError(`${what}: The provided value is not of type 'AudioBuffer'.`);
                const bs = S(buffer);
                if (![1, 2, 4].includes(bs.channels)) throw error('NotSupportedError', `${what}: The buffer must have 1, 2, or 4 channels, not ${bs.channels}.`);
                if (bs.sampleRate !== ns.cs.sampleRate) throw error('NotSupportedError', `${what}: The buffer sample rate of ${bs.sampleRate} does not match the context rate of ${ns.cs.sampleRate} Hz.`);
            }
            ns.buffer = buffer;
            // `normalize` counts as it is when the buffer is set.
            send(ns.cs, OP.SetBuffer, ns.id, buffer ? acquire(S(buffer), ns.cs) : 0, ns.normalize);
        }
        get normalize() { return S(this).normalize; }
        set normalize(value) { S(this).normalize = !!value; }
    }

    // ---------------------------------------------------------- panning

    class StereoPannerNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, StereoPannerNode);
            super(KEY);
            options = dictionary(options, "Failed to construct 'StereoPannerNode'");
            const ns = initNode(this, context, 'StereoPanner', options, {...through, mode: 'clamped-max'});
            ns.params = {pan: makeParam(ns, 0, ns.info[0])};
            initial(ns.params.pan, options, 'pan', "Failed to construct 'StereoPannerNode'");
        }
    }
    paramGetters(StereoPannerNode, 'pan');

    // setPosition() and setOrientation(): the values of the AudioParams, set at once.
    const setParams = (state, paramNames, values, what) => {
        values = values.map((value) => toFloat(value, what));
        paramNames.forEach((name, index) => { state.params[name].value = values[index]; });
    };

    const PANNINGS = ['equalpower', 'HRTF'];
    const DISTANCES = ['linear', 'inverse', 'exponential'];
    const POSITION = ['positionX', 'positionY', 'positionZ'], ORIENTATION = ['orientationX', 'orientationY', 'orientationZ'];
    class PannerNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, PannerNode);
            super(KEY);
            const what = "Failed to construct 'PannerNode'";
            options = dictionary(options, what);
            const ns = initNode(this, context, 'Panner', options, {...through, mode: 'clamped-max'});
            ns.params = {};
            [...POSITION, ...ORIENTATION].forEach((name, index) => {
                ns.params[name] = makeParam(ns, index, ns.info[index]);
                initial(ns.params[name], options, name, what);
            });
            Object.assign(ns, {panningModel: 'equalpower', distanceModel: 'inverse', refDistance: 1, maxDistance: 10000, rolloffFactor: 1, coneInnerAngle: 360, coneOuterAngle: 360, coneOuterGain: 0});
            if (options.panningModel !== undefined) ns.panningModel = toEnum(options.panningModel, PANNINGS, what);
            if (options.distanceModel !== undefined) ns.distanceModel = toEnum(options.distanceModel, DISTANCES, what);
            for (const name of ['refDistance', 'maxDistance', 'rolloffFactor', 'coneInnerAngle', 'coneOuterAngle', 'coneOuterGain']) {
                if (options[name] !== undefined) this[name] = options[name];
            }
            this.#update();
        }
        #update() {
            const ns = S(this);
            send(ns.cs, OP.SetPanner, ns.id, DISTANCES.indexOf(ns.distanceModel), ns.refDistance, ns.maxDistance, ns.rolloffFactor, ns.coneInnerAngle, ns.coneOuterAngle, ns.coneOuterGain);
        }
        // "HRTF" is accepted and played as "equalpower" (docs/webaudio.md).
        get panningModel() { return S(this).panningModel; }
        set panningModel(value) { value = String(value); if (PANNINGS.includes(value)) S(this).panningModel = value; }
        get distanceModel() { return S(this).distanceModel; }
        set distanceModel(value) { value = String(value); if (DISTANCES.includes(value)) { S(this).distanceModel = value; this.#update(); } }
        get refDistance() { return S(this).refDistance; }
        set refDistance(value) {
            value = toDouble(value, "Failed to set the 'refDistance' property on 'PannerNode'");
            if (value < 0) throw new RangeError(`Failed to set the 'refDistance' property on 'PannerNode': The value provided (${value}) is less than the minimum bound (0).`);
            S(this).refDistance = value;
            this.#update();
        }
        get maxDistance() { return S(this).maxDistance; }
        set maxDistance(value) {
            value = toDouble(value, "Failed to set the 'maxDistance' property on 'PannerNode'");
            if (value <= 0) throw new RangeError(`Failed to set the 'maxDistance' property on 'PannerNode': The value provided (${value}) is less than or equal to the minimum bound (0).`);
            S(this).maxDistance = value;
            this.#update();
        }
        get rolloffFactor() { return S(this).rolloffFactor; }
        set rolloffFactor(value) {
            value = toDouble(value, "Failed to set the 'rolloffFactor' property on 'PannerNode'");
            if (value < 0) throw new RangeError(`Failed to set the 'rolloffFactor' property on 'PannerNode': The value provided (${value}) is less than the minimum bound (0).`);
            S(this).rolloffFactor = value;
            this.#update();
        }
        get coneInnerAngle() { return S(this).coneInnerAngle; }
        set coneInnerAngle(value) { S(this).coneInnerAngle = toDouble(value, "Failed to set the 'coneInnerAngle' property on 'PannerNode'"); this.#update(); }
        get coneOuterAngle() { return S(this).coneOuterAngle; }
        set coneOuterAngle(value) { S(this).coneOuterAngle = toDouble(value, "Failed to set the 'coneOuterAngle' property on 'PannerNode'"); this.#update(); }
        get coneOuterGain() { return S(this).coneOuterGain; }
        set coneOuterGain(value) {
            value = toDouble(value, "Failed to set the 'coneOuterGain' property on 'PannerNode'");
            if (value < 0 || value > 1) throw error('InvalidStateError', `Failed to set the 'coneOuterGain' property on 'PannerNode': The value provided (${value}) is outside the range [0, 1].`);
            S(this).coneOuterGain = value;
            this.#update();
        }
        setPosition(x, y, z) {
            required(arguments.length, 3, "Failed to execute 'setPosition' on 'PannerNode'");
            setParams(S(this), POSITION, [x, y, z], "Failed to execute 'setPosition' on 'PannerNode'");
        }
        setOrientation(x, y, z) {
            required(arguments.length, 3, "Failed to execute 'setOrientation' on 'PannerNode'");
            setParams(S(this), ORIENTATION, [x, y, z], "Failed to execute 'setOrientation' on 'PannerNode'");
        }
    }
    paramGetters(PannerNode, ...POSITION, ...ORIENTATION);

    const FORWARD_UP = ['forwardX', 'forwardY', 'forwardZ', 'upX', 'upY', 'upZ'];
    class AudioListener {
        constructor(key) { illegal(key); }
        setPosition(x, y, z) {
            required(arguments.length, 3, "Failed to execute 'setPosition' on 'AudioListener'");
            setParams(S(this), POSITION, [x, y, z], "Failed to execute 'setPosition' on 'AudioListener'");
        }
        setOrientation(x, y, z, xUp, yUp, zUp) {
            required(arguments.length, 6, "Failed to execute 'setOrientation' on 'AudioListener'");
            setParams(S(this), FORWARD_UP, [x, y, z, xUp, yUp, zUp], "Failed to execute 'setOrientation' on 'AudioListener'");
        }
    }
    paramGetters(AudioListener, ...POSITION, ...FORWARD_UP);

    // ------------------------------------------------ channels, analysis

    const channels = (value, fallback, what) => {
        const count = value === undefined ? fallback : toUnsigned(value);
        if (count < 1 || count > MAX_CHANNELS) throw error('IndexSizeError', `${what}: The number of channels provided (${count}) is outside the range [1, ${MAX_CHANNELS}].`);
        return count;
    };
    class ChannelSplitterNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, ChannelSplitterNode);
            super(KEY);
            const what = "Failed to construct 'ChannelSplitterNode'";
            options = dictionary(options, what);
            const count = channels(options.numberOfOutputs, 6, what);
            initNode(this, context, 'ChannelSplitter', options, {inputs: 1, outputs: count, count, mode: 'explicit', interpretation: 'discrete'}, count);
        }
    }
    class ChannelMergerNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, ChannelMergerNode);
            super(KEY);
            const what = "Failed to construct 'ChannelMergerNode'";
            options = dictionary(options, what);
            const count = channels(options.numberOfInputs, 6, what);
            initNode(this, context, 'ChannelMerger', options, {inputs: count, outputs: 1, count: 1, mode: 'explicit'}, count);
        }
    }

    const analyserData = (node, which, array, Type, name) => {
        const ns = S(node), what = `Failed to execute '${name}' on 'AnalyserNode'`;
        required(array === undefined ? 0 : 1, 1, what);
        typed(array, Type, what);
        if (array.length) call(ns.cs, OP.AnalyserData, ns.id, which, array);
    };
    class AnalyserNode extends AudioNode {
        constructor(context, options) {
            construct(arguments.length, AnalyserNode);
            super(KEY);
            const what = "Failed to construct 'AnalyserNode'";
            options = dictionary(options, what);
            const ns = initNode(this, context, 'Analyser', options, through);
            Object.assign(ns, {fftSize: 2048, minDecibels: -100, maxDecibels: -30, smoothing: 0.8});
            const minDecibels = options.minDecibels === undefined ? -100 : toDouble(options.minDecibels, what);
            const maxDecibels = options.maxDecibels === undefined ? -30 : toDouble(options.maxDecibels, what);
            if (minDecibels >= maxDecibels) throw error('IndexSizeError', `${what}: maxDecibels (${maxDecibels}) must be greater than minDecibels (${minDecibels}).`);
            ns.minDecibels = minDecibels;
            ns.maxDecibels = maxDecibels;
            if (options.fftSize !== undefined) this.fftSize = options.fftSize;
            if (options.smoothingTimeConstant !== undefined) this.smoothingTimeConstant = options.smoothingTimeConstant;
            this.#update();
        }
        #update() {
            const ns = S(this);
            call(ns.cs, OP.SetAnalyser, ns.id, ns.fftSize, ns.minDecibels, ns.maxDecibels, ns.smoothing);
        }
        get fftSize() { return S(this).fftSize; }
        set fftSize(value) {
            value = toUnsigned(value);
            if (value < 32 || value > 32768 || (value & (value - 1)) !== 0) throw error('IndexSizeError', `Failed to set the 'fftSize' property on 'AnalyserNode': The FFT size provided (${value}) is not a power of two in the range [32, 32768].`);
            S(this).fftSize = value;
            this.#update();
        }
        get frequencyBinCount() { return S(this).fftSize / 2; }
        get minDecibels() { return S(this).minDecibels; }
        set minDecibels(value) {
            const ns = S(this);
            value = toDouble(value, "Failed to set the 'minDecibels' property on 'AnalyserNode'");
            if (value >= ns.maxDecibels) throw error('IndexSizeError', `Failed to set the 'minDecibels' property on 'AnalyserNode': The minDecibels provided (${value}) is greater than or equal to the maximum bound (${ns.maxDecibels}).`);
            ns.minDecibels = value;
            this.#update();
        }
        get maxDecibels() { return S(this).maxDecibels; }
        set maxDecibels(value) {
            const ns = S(this);
            value = toDouble(value, "Failed to set the 'maxDecibels' property on 'AnalyserNode'");
            if (value <= ns.minDecibels) throw error('IndexSizeError', `Failed to set the 'maxDecibels' property on 'AnalyserNode': The maxDecibels provided (${value}) is less than or equal to the minimum bound (${ns.minDecibels}).`);
            ns.maxDecibels = value;
            this.#update();
        }
        get smoothingTimeConstant() { return S(this).smoothing; }
        set smoothingTimeConstant(value) {
            value = toDouble(value, "Failed to set the 'smoothingTimeConstant' property on 'AnalyserNode'");
            if (value < 0 || value > 1) throw error('IndexSizeError', `Failed to set the 'smoothingTimeConstant' property on 'AnalyserNode': The smoothing value provided (${value}) is outside the range [0, 1].`);
            S(this).smoothing = value;
            this.#update();
        }
        getFloatFrequencyData(array) { analyserData(this, 0, array, Float32Array, 'getFloatFrequencyData'); }
        getByteFrequencyData(array) { analyserData(this, 1, array, Uint8Array, 'getByteFrequencyData'); }
        getFloatTimeDomainData(array) { analyserData(this, 2, array, Float32Array, 'getFloatTimeDomainData'); }
        getByteTimeDomainData(array) { analyserData(this, 3, array, Uint8Array, 'getByteTimeDomainData'); }
    }

    // ------------------------------------------------------ the contexts

    // Makes the state of a context and its part in the library.
    // `length` 0: an AudioContext; `sampleRate` 0 then means the rate of the device.
    const initContext = (context, sampleRate, channelCount, length, latencyHint) => {
        // The events of the library name the context by this number.
        const number = nextContext++;
        const made = audio.create(sampleRate, channelCount, length, latencyHint, number);
        const cs = {object: context, native: made.context, number, sampleRate: made.sampleRate, channels: made.channels, latency: made.latency,
            offline: length > 0, length, state: 'suspended', flushing: false,
            sources: new Map(),  // number of a source that plays -> its node
            decodes: new Map(),  // number of a decodeAudioData() call -> what its end does
            suspends: new Map(), // frame of an OfflineAudioContext.suspend() -> its resolve
            nextDecode: 1, rendered: null, renderingStarted: false, unannounced: false, destination: null, listener: null};
        states.set(context, cs);
        contexts.set(cs.number, new WeakRef(cs));
        // The library made the destination node as number 1 and the listener as number 2.
        const destination = new AudioDestinationNode(KEY);
        states.set(destination, {cs, context, kind: 'Destination', id: 1, inputs: 1, outputs: 0, channelCount: made.channels, mode: 'explicit', interpretation: 'speakers', maxChannelCount: made.channels});
        cs.destination = destination;
        const listener = new AudioListener(KEY);
        const ls = {cs, id: 2, params: {}};
        const defaults = [0, 0, 0, 0, 0, -1, 0, 1, 0];
        [...POSITION, ...FORWARD_UP].forEach((name, index) => { ls.params[name] = makeParam(ls, index, [defaults[index], -3.4028234663852886e38, 3.4028234663852886e38]); });
        states.set(listener, ls);
        cs.listener = listener;
        return cs;
    };
    const setState = (cs, state) => {
        if (cs.state === state) return;
        cs.state = state;
        report(() => fire(cs.object, new Event('statechange')));
    };

    class BaseAudioContext extends EventTarget {
        constructor(key) { illegal(key); super(); }
        get destination() { return S(this).destination; }
        get sampleRate() { return S(this).sampleRate; }
        get currentTime() { const cs = S(this); return call(cs, OP.CurrentFrame) / cs.sampleRate; }
        get listener() { return S(this).listener; }
        get state() { return S(this).state; }

        createAnalyser() { return new AnalyserNode(this); }
        createBiquadFilter() { return new BiquadFilterNode(this); }
        createBuffer(numberOfChannels, length, sampleRate) {
            S(this);
            required(arguments.length, 3, "Failed to execute 'createBuffer' on 'BaseAudioContext'");
            return new AudioBuffer({numberOfChannels, length, sampleRate});
        }
        createBufferSource() { return new AudioBufferSourceNode(this); }
        createChannelMerger(numberOfInputs = 6) { return new ChannelMergerNode(this, {numberOfInputs}); }
        createChannelSplitter(numberOfOutputs = 6) { return new ChannelSplitterNode(this, {numberOfOutputs}); }
        createConstantSource() { return new ConstantSourceNode(this); }
        createConvolver() { return new ConvolverNode(this); }
        createDelay(maxDelayTime = 1) { return new DelayNode(this, {maxDelayTime}); }
        createDynamicsCompressor() { return new DynamicsCompressorNode(this); }
        createGain() { return new GainNode(this); }
        createIIRFilter(feedforward, feedback) {
            required(arguments.length, 2, "Failed to execute 'createIIRFilter' on 'BaseAudioContext'");
            return new IIRFilterNode(this, {feedforward, feedback});
        }
        createOscillator() { return new OscillatorNode(this); }
        createPanner() { return new PannerNode(this); }
        createPeriodicWave(real, imag, constraints) {
            required(arguments.length, 2, "Failed to execute 'createPeriodicWave' on 'BaseAudioContext'");
            return new PeriodicWave(this, {real, imag, disableNormalization: dictionary(constraints, "Failed to execute 'createPeriodicWave' on 'BaseAudioContext'").disableNormalization});
        }
        createStereoPanner() { return new StereoPannerNode(this); }
        createWaveShaper() { return new WaveShaperNode(this); }

        decodeAudioData(audioData, successCallback, errorCallback) {
            const what = "Failed to execute 'decodeAudioData' on 'BaseAudioContext'";
            let cs;
            try {
                cs = S(this);
                required(arguments.length, 1, what);
                if (!(audioData instanceof ArrayBuffer)) throw new TypeError(`${what}: parameter 1 is not of type 'ArrayBuffer'.`);
                if (audioData.detached) throw error('DataCloneError', `${what}: Cannot decode detached ArrayBuffer`);
            } catch (e) {
                return Promise.reject(e);
            }
            return new Promise((resolve, reject) => {
                const request = cs.nextDecode++;
                // The context is held until the file is decoded, whatever the page holds.
                const hold = {cs};
                working.add(hold);
                cs.decodes.set(request, (buffer) => {
                    working.delete(hold);
                    if (buffer) {
                        const [channelCount, length, sampleRate] = JSON.parse(call(cs, OP.BufferInfo, buffer));
                        const result = makeBuffer(channelCount, length, sampleRate, {cs, id: buffer});
                        resolve(result);
                        if (typeof successCallback === 'function') successCallback(result);
                    } else {
                        const failure = error('EncodingError', 'Unable to decode audio data');
                        reject(failure);
                        if (typeof errorCallback === 'function') errorCallback(failure);
                    }
                });
                // The library copies the bytes; the page loses the buffer, as the standard says.
                call(cs, OP.Decode, request, audioData);
                structuredClone(audioData, {transfer: [audioData]});
            });
        }
    }
    internal.handlerAttribute(BaseAudioContext.prototype, 'statechange');

    // latencyHint as the seconds a sink may take (platform/audio.h).
    const LATENCIES = {interactive: 0, balanced: 0.025, playback: 0.1};

    class AudioContext extends BaseAudioContext {
        constructor(contextOptions) {
            super(KEY);
            const what = "Failed to construct 'AudioContext'";
            const options = dictionary(contextOptions, what);
            let latency = 0;
            if (typeof options.latencyHint === 'number') latency = Math.max(0, toDouble(options.latencyHint, what));
            else if (options.latencyHint !== undefined) latency = LATENCIES[toEnum(options.latencyHint, Object.keys(LATENCIES), what)];
            let sampleRate = 0;
            if (options.sampleRate !== undefined) {
                sampleRate = toFloat(options.sampleRate, what);
                if (sampleRate < MIN_RATE || sampleRate > MAX_RATE) throw error('NotSupportedError', `${what}: The sample rate provided (${sampleRate}) is outside the range [${MIN_RATE}, ${MAX_RATE}].`);
            }
            const cs = initContext(this, sampleRate, 2, 0, latency);
            // A context plays from the start: this runtime has no rule that
            // waits for the user (docs/webaudio.md).  It is "suspended" until
            // the device has begun, as the standard has it.
            working.add(cs);
            cs.waiting = []; // what resume() promised while the context was starting
            cs.wanted = 'running';
            audio.start(cs.native);
            this.#settle();
        }
        // In a task of its own: the state becomes what the page asked for last.
        #settle() {
            const cs = S(this);
            later(() => {
                if (cs.state === 'closed' || cs.wanted === 'closed') return;
                setState(cs, cs.wanted);
                if (cs.state === 'running') cs.waiting.splice(0).forEach((promise) => promise.resolve());
            });
        }
        get baseLatency() { return 128 / S(this).sampleRate; }
        get outputLatency() { return S(this).latency; }
        getOutputTimestamp() {
            const cs = S(this);
            return {contextTime: Math.max(0, call(cs, OP.CurrentFrame) / cs.sampleRate - cs.latency), performanceTime: performance.now()};
        }
        resume() {
            const cs = S(this);
            if (cs.state === 'closed' || cs.wanted === 'closed') return Promise.reject(error('InvalidStateError', "Failed to execute 'resume' on 'AudioContext': Cannot resume a closed AudioContext."));
            if (cs.state === 'running' && cs.wanted === 'running') return Promise.resolve();
            return new Promise((resolve, reject) => {
                cs.waiting.push({resolve, reject});
                if (cs.wanted !== 'running') {
                    cs.wanted = 'running';
                    audio.start(cs.native);
                }
                this.#settle();
            });
        }
        suspend() {
            const cs = S(this);
            if (cs.state === 'closed' || cs.wanted === 'closed') return Promise.reject(error('InvalidStateError', "Failed to execute 'suspend' on 'AudioContext': Cannot suspend a closed AudioContext."));
            return new Promise((resolve) => {
                if (cs.wanted !== 'suspended') {
                    cs.wanted = 'suspended';
                    // The device asks for no more frames: the time of the context stands.
                    audio.stop(cs.native);
                }
                later(() => {
                    if (cs.state !== 'closed' && cs.wanted === 'suspended') setState(cs, 'suspended');
                    resolve();
                });
            });
        }
        close() {
            const cs = S(this);
            if (cs.state === 'closed' || cs.wanted === 'closed') return Promise.reject(error('InvalidStateError', "Failed to execute 'close' on 'AudioContext': Cannot close a closed AudioContext."));
            return new Promise((resolve) => {
                cs.wanted = 'closed';
                audio.close(cs.native);
                working.delete(cs);
                later(() => {
                    setState(cs, 'closed');
                    cs.waiting.splice(0).forEach((promise) => promise.reject(error('InvalidStateError', 'The AudioContext was closed.')));
                    resolve();
                });
            });
        }
    }

    class OfflineAudioCompletionEvent extends Event {
        #renderedBuffer;
        constructor(type, eventInitDict) {
            required(arguments.length, 2, "Failed to construct 'OfflineAudioCompletionEvent'");
            const init = dictionary(eventInitDict, "Failed to construct 'OfflineAudioCompletionEvent'");
            if (!(init.renderedBuffer instanceof AudioBuffer)) throw new TypeError("Failed to construct 'OfflineAudioCompletionEvent': 'renderedBuffer' is not of type 'AudioBuffer'.");
            super(type, init);
            this.#renderedBuffer = init.renderedBuffer;
        }
        get renderedBuffer() { return this.#renderedBuffer; }
    }

    class OfflineAudioContext extends BaseAudioContext {
        constructor(numberOfChannels, length, sampleRate) {
            const what = "Failed to construct 'OfflineAudioContext'";
            required(arguments.length, 1, what);
            super(KEY);
            // (options) or (numberOfChannels, length, sampleRate).
            if (arguments.length === 1) {
                const options = dictionary(numberOfChannels, what);
                if (numberOfChannels === undefined || numberOfChannels === null || options.length === undefined || options.sampleRate === undefined) throw new TypeError(`${what}: required member ${options.length === undefined ? 'length' : 'sampleRate'} is undefined.`);
                ({numberOfChannels = 1, length, sampleRate} = options);
            } else {
                required(arguments.length, 3, what);
            }
            numberOfChannels = toUnsigned(numberOfChannels);
            length = toUnsigned(length);
            sampleRate = toFloat(sampleRate, what);
            if (numberOfChannels < 1 || numberOfChannels > MAX_CHANNELS) throw error('NotSupportedError', `${what}: The number of channels provided (${numberOfChannels}) is outside the range [1, ${MAX_CHANNELS}].`);
            if (length < 1) throw error('NotSupportedError', `${what}: The number of frames provided (${length}) is less than the minimum bound (1).`);
            if (sampleRate < MIN_RATE || sampleRate > MAX_RATE) throw error('NotSupportedError', `${what}: The sampleRate provided (${sampleRate}) is outside the range [${MIN_RATE}, ${MAX_RATE}].`);
            initContext(this, sampleRate, numberOfChannels, length, 0);
        }
        get length() { return S(this).length; }
        startRendering() {
            const cs = S(this);
            if (cs.renderingStarted) return Promise.reject(error('InvalidStateError', "Failed to execute 'startRendering' on 'OfflineAudioContext': cannot startRendering more than once"));
            cs.renderingStarted = true;
            // The context is held until it is done, whatever the page holds.
            working.add(cs);
            return new Promise((resolve) => {
                cs.rendered = (buffer) => {
                    cs.rendered = null;
                    working.delete(cs);
                    const result = makeBuffer(cs.channels, cs.length, cs.sampleRate, {cs, id: buffer});
                    announceRunning(cs);
                    cs.state = 'closed';
                    resolve(result);
                    report(() => fire(this, new OfflineAudioCompletionEvent('complete', {renderedBuffer: result})));
                    report(() => fire(this, new Event('statechange')));
                };
                call(cs, OP.StartRendering);
                beginRunning(cs);
            });
        }
        suspend(suspendTime) {
            const what = "Failed to execute 'suspend' on 'OfflineAudioContext'";
            let cs, frame;
            try {
                cs = S(this);
                required(arguments.length, 1, what);
                suspendTime = toDouble(suspendTime, what);
                // The rendering stops between two render quanta.
                frame = Math.ceil(suspendTime * cs.sampleRate / 128) * 128;
                if (suspendTime < 0) throw error('InvalidStateError', `${what}: negative suspend time (${suspendTime}) is not allowed`);
                if (frame >= cs.length) throw error('InvalidStateError', `${what}: cannot schedule a suspend at frame ${frame} because it is greater than or equal to the total render duration of ${cs.length} frames`);
                if (cs.state === 'closed' || (cs.renderingStarted && frame < call(cs, OP.CurrentFrame))) throw error('InvalidStateError', `${what}: cannot schedule a suspend at frame ${frame}: the rendering is already past it`);
                if (cs.suspends.has(frame)) throw error('InvalidStateError', `${what}: cannot schedule more than one suspend at frame ${frame}`);
            } catch (e) {
                return Promise.reject(e);
            }
            return new Promise((resolve) => {
                cs.suspends.set(frame, resolve);
                call(cs, OP.SuspendAt, frame);
            });
        }
        resume() {
            let cs;
            try { cs = S(this); } catch (e) { return Promise.reject(e); }
            if (!cs.renderingStarted || cs.state === 'closed') return Promise.reject(error('InvalidStateError', "Failed to execute 'resume' on 'OfflineAudioContext': cannot resume a context that is not rendering"));
            if (cs.state === 'suspended') {
                call(cs, OP.Resume);
                beginRunning(cs);
            }
            return Promise.resolve();
        }
    }
    internal.handlerAttribute(OfflineAudioContext.prototype, 'complete');

    Object.assign(globalThis, {BaseAudioContext, AudioContext, OfflineAudioContext, OfflineAudioCompletionEvent, AudioBuffer, AudioParam, AudioNode,
        AudioDestinationNode, AudioListener, AudioScheduledSourceNode, AudioBufferSourceNode, ConstantSourceNode, OscillatorNode, PeriodicWave, GainNode,
        DelayNode, BiquadFilterNode, IIRFilterNode, WaveShaperNode, DynamicsCompressorNode, ConvolverNode, StereoPannerNode, PannerNode,
        ChannelSplitterNode, ChannelMergerNode, AnalyserNode});
})
