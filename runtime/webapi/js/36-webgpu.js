// WebGPU (https://www.w3.org/TR/webgpu/): navigator.gpu and the GPU* classes.
//
// The classes here keep what a page can read back (sizes, formats, labels,
// the mapping state of a buffer, the error scopes) and the rules that need
// no GPU.  Everything else is one call into the library in Rust on wgpu
// (runtime/webgpu): call(operation, numbers, a descriptor as JSON, bytes).
//
//  - An object of the page (a GPUBuffer, ...) is a number over there.
//    `encode` writes a descriptor as JSON with those numbers in it.
//  - A pass records its commands as numbers and hands them over when it ends.
//  - Errors: wgpu validates.  After a call that left errors, `takeErrors`
//    runs and gives each to the error scopes of its device, or to the
//    `uncapturederror` event.
//  - Promises settle in a task of their own on this thread.  What depends on
//    the GPU (mapAsync, onSubmittedWorkDone) is asked for by `pump`, a timer
//    that runs while something is awaited.
//  - A canvas shows the texture of getCurrentTexture() when the frame ends:
//    its pixels are read back and given to the surface (`present`).
//
// Not implemented: see docs/webgpu.md.
// Without an adapter there is no navigator.gpu; the classes are there all the same.
(function (native, internal) {
    'use strict';
    const gpu = internal.gpu;
    if (!gpu) return;
    delete internal.gpu;
    const {Event, EventTarget, DOMException} = internal;
    const setTimeout = globalThis.setTimeout;
    const call = gpu.call;
    const names = JSON.parse(gpu.names);
    const OP = {}, CMD = {};
    names.ops.forEach((name, number) => { OP[name] = number; });
    names.commands.forEach((name, number) => { CMD[name] = number; });

    // ------------------------------------------------------------- basics

    // object -> what the runtime knows of it.  An object the library has
    // carries its number as `id`, and its GPUDevice as `device`: the device
    // must live as long as anything made from it.
    const states = new WeakMap();
    const S = (object) => {
        const state = states.get(object);
        if (!state) throw new TypeError('Illegal invocation');
        return state;
    };
    // The state of an argument that must be of `Class`.
    const arg = (object, Class, what) => {
        if (!(object instanceof Class) || !states.has(object)) throw new TypeError(`${what}: an argument is not a ${Class.name}.`);
        return states.get(object);
    };
    // The library forgets an object when the garbage collector took its JavaScript object.
    const collected = new FinalizationRegistry((id) => call(OP.Release, id));
    let constructing = false;
    const make = (Class, state) => {
        constructing = true;
        let object;
        try { object = new Class(); } finally { constructing = false; }
        states.set(object, state);
        if (state.id) collected.register(object, state.id);
        return object;
    };
    const illegal = () => { if (!constructing) throw new TypeError('Illegal constructor'); };
    const later = (callback) => { setTimeout(callback, 0); };
    // A promise that settles in a task of its own, as the standard's "queue a task" does.
    const resolved = (value) => new Promise((resolve) => later(() => resolve(value)));
    const rejected = (error) => new Promise((resolve, reject) => later(() => reject(error)));
    const operationError = (message) => new DOMException(message, 'OperationError');

    // A descriptor as the library reads it: objects of WebGPU become their
    // numbers, sequences arrays; members that are undefined or null are left out.
    const encode = (value, depth = 0) => {
        if (value === undefined || value === null) return undefined;
        if (typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint' ? undefined : value;
        const state = states.get(value);
        if (state) {
            if (!state.id) throw new TypeError('An object of WebGPU cannot be used here.');
            return state.id;
        }
        if (depth > 16) throw new TypeError('A descriptor is nested too deeply.');
        // In a sequence null stays: it is an empty slot (a color attachment, a vertex buffer).
        if (typeof value[Symbol.iterator] === 'function') return Array.from(value, (item) => encode(item, depth + 1) ?? null);
        const out = {};
        for (const key in value) {
            const member = key === 'label' && value[key] !== undefined ? String(value[key]) : encode(value[key], depth + 1);
            if (member !== undefined) out[key] = member;
        }
        return out;
    };
    const json = (descriptor) => JSON.stringify(encode(descriptor) ?? {});

    // GPUObjectBase.label, for every class that has it.
    const labelled = (...classes) => {
        for (const Class of classes) {
            Object.defineProperty(Class.prototype, 'label', {
                get() { return S(this).label ?? ''; },
                set(value) { S(this).label = String(value); },
                configurable: true, enumerable: true
            });
        }
    };

    // ------------------------------------------------------------- errors

    class GPUError {
        #message;
        constructor(message) {
            if (new.target === GPUError) throw new TypeError('Illegal constructor');
            if (arguments.length < 1) throw new TypeError("Failed to construct 'GPUError': 1 argument required.");
            this.#message = String(message);
        }
        get message() { return this.#message; }
    }
    class GPUValidationError extends GPUError {}
    class GPUOutOfMemoryError extends GPUError {}
    class GPUInternalError extends GPUError {}
    const errorClasses = {'validation': GPUValidationError, 'out-of-memory': GPUOutOfMemoryError, 'internal': GPUInternalError};

    class GPUPipelineError extends DOMException {
        #reason;
        constructor(message = '', options) {
            if (options?.reason !== 'validation' && options?.reason !== 'internal') throw new TypeError("Failed to construct 'GPUPipelineError': the reason must be 'validation' or 'internal'.");
            super(message, 'GPUPipelineError');
            this.#reason = options.reason;
        }
        get reason() { return this.#reason; }
    }

    class GPUUncapturedErrorEvent extends Event {
        #error;
        constructor(type, init) {
            if (!(init?.error instanceof GPUError)) throw new TypeError("Failed to construct 'GPUUncapturedErrorEvent': the error must be a GPUError.");
            super(type, init);
            this.#error = init.error;
        }
        get error() { return this.#error; }
    }

    class GPUDeviceLostInfo {
        constructor() { illegal(); }
        get reason() { return S(this).reason; }
        get message() { return S(this).message; }
    }

    // The number of a device -> its state, for errors and events, which name the device by number.
    const deviceStates = new Map();
    // While set, errors are collected here instead: what create*PipelineAsync() rejects with.
    let captured = null;

    // An error of a device goes to the innermost error scope that wants its
    // kind, or else to the `uncapturederror` event.
    const raise = (deviceState, type, message) => {
        // A lost device reports no errors, as the standard says.
        if (deviceState.lost || deviceState.destroyed) return;
        if (captured) { captured.push({type, message}); return; }
        const error = new errorClasses[type](message);
        for (let i = deviceState.scopes.length - 1; i >= 0; i--) {
            const scope = deviceState.scopes[i];
            if (scope.filter !== type) continue;
            scope.error ??= error; // a scope keeps the first
            return;
        }
        later(() => {
            const device = deviceState.object.deref();
            if (!device) return;
            const event = new GPUUncapturedErrorEvent('uncapturederror', {error, cancelable: true});
            device.dispatchEvent(event);
            if (!event.defaultPrevented) console.warn(`WebGPU: uncaptured ${type} error: ${message}`);
        });
    };
    // Called after every operation that left errors in the library (runtime/webgpu/webgpu.cpp).
    const takeErrors = () => {
        for (const error of JSON.parse(call(OP.TakeErrors))) {
            const deviceState = deviceStates.get(error.device);
            if (deviceState) raise(deviceState, error.type, error.message);
        }
    };
    const fail = (status, message) => { throw status === 3 ? new TypeError(message) : operationError(message); };

    // ---------------------------------------------- what waits for the GPU

    let waiting = 0, pumpTimer = 0;
    const pendingMaps = new Map(); // the number of a buffer -> its state, while mapAsync() is pending
    const pendingDone = new Map(); // serial -> resolve, for onSubmittedWorkDone()
    const loseDevice = (deviceState, reason, message) => {
        if (deviceState.lost) return;
        deviceState.lost = true;
        deviceState.resolveLost(make(GPUDeviceLostInfo, {reason, message}));
    };
    const deliver = (event) => {
        if (event.kind === 'map') {
            waiting--;
            const state = pendingMaps.get(event.buffer);
            // Not the answer to the mapAsync() that is pending now: that one was given up (unmap, destroy).
            if (!state || state.pending.serial !== event.serial) return;
            pendingMaps.delete(event.buffer);
            const pending = state.pending;
            state.pending = null;
            if (event.ok) {
                state.mapping = {mode: pending.mode, offset: pending.offset, size: pending.size, ranges: []};
                pending.resolve(undefined);
            } else {
                pending.reject(operationError("Failed to execute 'mapAsync' on 'GPUBuffer': the buffer could not be mapped."));
            }
        } else if (event.kind === 'done') {
            waiting--;
            pendingDone.get(event.serial)?.(undefined);
            pendingDone.delete(event.serial);
        } else if (event.kind === 'lost') {
            const deviceState = deviceStates.get(event.device);
            if (deviceState) loseDevice(deviceState, event.reason, event.message);
        }
    };
    const poll = () => {
        const events = call(OP.Poll);
        if (events) for (const event of JSON.parse(events)) deliver(event);
    };
    // Asks the library what the GPU has finished, again and again while a promise waits for it.
    const pump = () => {
        pumpTimer = 0;
        poll();
        if (waiting > 0) pumpTimer = setTimeout(pump, 1);
    };
    const wait = () => {
        waiting++;
        if (!pumpTimer) pumpTimer = setTimeout(pump, 0);
    };

    // -------------------------------------------- features, limits, info

    // GPUSupportedFeatures and WGSLLanguageFeatures: sets a page can only read.
    const setlike = (Class) => {
        const set = (object) => S(object).set;
        Object.defineProperties(Class.prototype, {
            size: {get() { return set(this).size; }, configurable: true, enumerable: true},
            has: {value: function has(value) { return set(this).has(value); }, writable: true, configurable: true, enumerable: true},
            keys: {value: function keys() { return set(this).keys(); }, writable: true, configurable: true, enumerable: true},
            values: {value: function values() { return set(this).values(); }, writable: true, configurable: true, enumerable: true},
            entries: {value: function entries() { return set(this).entries(); }, writable: true, configurable: true, enumerable: true},
            forEach: {value: function forEach(callback, thisArg) { set(this).forEach((value) => callback.call(thisArg, value, value, this)); }, writable: true, configurable: true, enumerable: true},
            [Symbol.iterator]: {value: function values() { return set(this).values(); }, writable: true, configurable: true}
        });
    };
    class GPUSupportedFeatures { constructor() { illegal(); } }
    class WGSLLanguageFeatures { constructor() { illegal(); } }
    setlike(GPUSupportedFeatures);
    setlike(WGSLLanguageFeatures);

    // The names of the limits come with the first adapter.
    class GPUSupportedLimits { constructor() { illegal(); } }
    const makeLimits = (values) => {
        for (const name of Object.keys(values)) {
            if (name in GPUSupportedLimits.prototype) continue;
            Object.defineProperty(GPUSupportedLimits.prototype, name, {get() { return S(this).values[name]; }, configurable: true, enumerable: true});
        }
        return make(GPUSupportedLimits, {values});
    };

    class GPUAdapterInfo {
        constructor() { illegal(); }
        get vendor() { return S(this).vendor; }
        get architecture() { return S(this).architecture; }
        get device() { return S(this).device; }
        get description() { return S(this).description; }
        get subgroupMinSize() { return 4; }
        get subgroupMaxSize() { return 128; }
        get isFallbackAdapter() { return S(this).isFallbackAdapter; }
    }

    // ------------------------------------------------------------ adapter

    class GPUAdapter {
        constructor() { illegal(); }
        get features() { return S(this).features; }
        get limits() { return S(this).limits; }
        get info() { return S(this).info; }
        requestDevice(descriptor) {
            let state;
            try {
                state = S(this);
                const made = JSON.parse(call(OP.RequestDevice, state.id, json(descriptor)));
                const device = makeDevice(made, this, descriptor);
                // An adapter gives one device.  A later one is lost from the start, as the standard says.
                if (state.consumed) {
                    call(OP.DeviceDestroy, made.id);
                    loseDevice(S(device), 'unknown', 'The adapter was used to make a device before.');
                }
                state.consumed = true;
                return resolved(device);
            } catch (error) {
                return rejected(error);
            }
        }
    }

    // ------------------------------------------------------------- buffer

    const MAP_READ = 1, MAP_WRITE = 2;
    const detach = Function.prototype.call.bind(ArrayBuffer.prototype.transfer);

    class GPUBuffer {
        constructor() { illegal(); }
        get size() { return S(this).size; }
        get usage() { return S(this).usage; }
        get mapState() {
            const state = S(this);
            return state.mapping ? 'mapped' : state.pending ? 'pending' : 'unmapped';
        }
        mapAsync(mode, offset = 0, size) {
            let state;
            try { state = S(this); } catch (error) { return rejected(error); }
            offset = Number(offset);
            size = size === undefined ? Math.max(0, state.size - offset) : Number(size);
            if (state.pending) return rejected(operationError("Failed to execute 'mapAsync' on 'GPUBuffer': a mapping is pending already."));
            const deviceState = S(state.device);
            if (state.mapping || state.destroyed) {
                raise(deviceState, 'validation', `mapAsync: the buffer is ${state.destroyed ? 'destroyed' : 'mapped already'}.`);
                return rejected(operationError("Failed to execute 'mapAsync' on 'GPUBuffer': the buffer cannot be mapped now."));
            }
            return new Promise((resolve, reject) => {
                state.pending = {mode, offset, size, resolve, reject, serial: 0};
                pendingMaps.set(state.id, state);
                wait();
                state.pending.serial = call(OP.BufferMapAsync, deviceState.id, state.id, mode >>> 0, offset, size);
            });
        }
        getMappedRange(offset = 0, size) {
            const state = S(this), mapping = state.mapping;
            const failed = (why) => operationError(`Failed to execute 'getMappedRange' on 'GPUBuffer': ${why}.`);
            if (!mapping) throw failed('the buffer is not mapped');
            offset = Number(offset);
            size = size === undefined ? Math.max(0, state.size - offset) : Number(size);
            if (!(offset >= 0) || !(size >= 0) || offset % 8 !== 0 || size % 4 !== 0) throw failed('the offset must be a multiple of 8 and the size a multiple of 4');
            if (offset < mapping.offset || offset + size > mapping.offset + mapping.size) throw failed('the range is not inside the mapped range');
            if (mapping.ranges.some((range) => offset < range.offset + range.size && range.offset < offset + size)) throw failed('the range overlaps one that was returned before');
            // The page gets a copy.  A read mapping holds what the buffer holds;
            // a write mapping starts with what a MAP_WRITE buffer holds, or
            // with zeros (mappedAtCreation), and goes into the buffer at unmap().
            const data = new ArrayBuffer(size);
            if (size > 0) {
                if (mapping.mode === MAP_READ) call(OP.BufferRead, S(state.device).id, state.id, offset, 0, data);
                else if (state.usage & MAP_WRITE) call(OP.BufferRead, S(state.device).id, state.id, offset, 1, data);
            }
            mapping.ranges.push({offset, size, data});
            return data;
        }
        unmap() {
            const state = S(this);
            unmapBuffer(state, "Failed to execute 'mapAsync' on 'GPUBuffer': the buffer was unmapped before it was mapped.");
        }
        destroy() {
            const state = S(this);
            if (state.destroyed) return;
            unmapBuffer(state, "Failed to execute 'mapAsync' on 'GPUBuffer': the buffer was destroyed before it was mapped.");
            state.destroyed = true;
            call(OP.BufferDestroy, S(state.device).id, state.id);
        }
    }
    const unmapBuffer = (state, abortMessage) => {
        const deviceId = S(state.device).id;
        if (state.pending) {
            // The library answers the pending mapping later; nobody waits for that answer any more.
            const pending = state.pending;
            state.pending = null;
            pendingMaps.delete(state.id);
            pending.reject(new DOMException(abortMessage, 'AbortError'));
            call(OP.BufferUnmap, deviceId, state.id);
            return;
        }
        const mapping = state.mapping;
        if (!mapping) return;
        state.mapping = null;
        const written = mapping.mode === MAP_READ ? [] : mapping.ranges.filter((range) => range.size > 0);
        call(OP.BufferUnmap, deviceId, state.id, ...written.map((range) => range.offset), ...written.map((range) => range.data));
        // The ArrayBuffers of the mapping are gone for the page.
        for (const range of mapping.ranges) detach(range.data, 0);
    };

    // ----------------------------------------------- textures and samplers

    class GPUTexture {
        constructor() { illegal(); }
        get width() { return S(this).width; }
        get height() { return S(this).height; }
        get depthOrArrayLayers() { return S(this).depthOrArrayLayers; }
        get mipLevelCount() { return S(this).mipLevelCount; }
        get sampleCount() { return S(this).sampleCount; }
        get dimension() { return S(this).dimension; }
        get format() { return S(this).format; }
        get usage() { return S(this).usage; }
        get textureBindingViewDimension() { return S(this).textureBindingViewDimension; }
        createView(descriptor) {
            const state = S(this);
            const id = call(OP.CreateTextureView, S(state.device).id, state.id, descriptor === undefined ? undefined : json(descriptor));
            // The view keeps its texture alive, as it does in the library.
            // The other members are what sameSubresources() compares.
            const baseMipLevel = Number(descriptor?.baseMipLevel ?? 0);
            return make(GPUTextureView, {
                id, device: state.device, label: descriptor?.label, texture: this, baseMipLevel,
                mipLevelCount: Number(descriptor?.mipLevelCount ?? state.mipLevelCount - baseMipLevel),
                aspect: descriptor?.aspect ?? 'all', swizzle: descriptor?.swizzle ?? 'rgba'
            });
        }
        destroy() {
            const state = S(this);
            if (state.destroyed) return;
            state.destroyed = true;
            call(OP.TextureDestroy, S(state.device).id, state.id);
        }
    }
    class GPUTextureView { constructor() { illegal(); } }
    class GPUSampler { constructor() { illegal(); } }
    class GPUExternalTexture { constructor() { illegal(); } }

    const extent = (size) => {
        if (size === null || typeof size !== 'object') throw new TypeError('A GPUExtent3D is a sequence or a dictionary.');
        const list = typeof size[Symbol.iterator] === 'function' ? Array.from(size) : [size.width, size.height, size.depthOrArrayLayers];
        return [Number(list[0]), Number(list[1] ?? 1), Number(list[2] ?? 1)];
    };
    const makeTexture = (device, descriptor, encoded, usage) => {
        const id = call(OP.CreateTexture, S(device).id, JSON.stringify(encoded));
        const [width, height, depthOrArrayLayers] = extent(descriptor.size);
        const dimension = descriptor.dimension ?? '2d';
        // Without the core features (compatibility mode) a texture is bound
        // with one view dimension only, and says which: the one it was made
        // with, or else the one that goes with its shape.
        let bindingDimension = descriptor.textureBindingViewDimension;
        if (S(device).compatibility) bindingDimension ??= dimension !== '2d' ? dimension : depthOrArrayLayers === 1 ? '2d' : '2d-array';
        return make(GPUTexture, {
            id, device, label: descriptor.label, width, height, depthOrArrayLayers,
            mipLevelCount: Number(descriptor.mipLevelCount ?? 1), sampleCount: Number(descriptor.sampleCount ?? 1),
            dimension, format: descriptor.format, usage, textureBindingViewDimension: bindingDimension
        });
    };

    // ----------------------------------------------- bind groups, pipelines

    class GPUBindGroupLayout { constructor() { illegal(); } }
    class GPUPipelineLayout { constructor() { illegal(); } }
    class GPUBindGroup { constructor() { illegal(); } }

    class GPUCompilationMessage {
        constructor() { illegal(); }
        get message() { return S(this).message; }
        get type() { return S(this).type; }
        get lineNum() { return S(this).lineNum; }
        get linePos() { return S(this).linePos; }
        get offset() { return S(this).offset; }
        get length() { return S(this).length; }
    }
    class GPUCompilationInfo {
        constructor() { illegal(); }
        get messages() { return S(this).messages; }
    }
    class GPUShaderModule {
        constructor() { illegal(); }
        getCompilationInfo() {
            try {
                const state = S(this);
                const messages = JSON.parse(call(OP.ShaderCompilationInfo, S(state.device).id, state.id, state.code)).map((message) => make(GPUCompilationMessage, message));
                return resolved(make(GPUCompilationInfo, {messages: Object.freeze(messages)}));
            } catch (error) {
                return rejected(error);
            }
        }
    }

    const getBindGroupLayout = function getBindGroupLayout(index) {
        const state = S(this);
        const id = call(OP.PipelineGetBindGroupLayout, S(state.device).id, state.id, Number(index));
        // `pipeline`: checkViews() asks whose layout this is.
        return make(GPUBindGroupLayout, {id, device: state.device, pipeline: this});
    };
    class GPURenderPipeline { constructor() { illegal(); } }
    class GPUComputePipeline { constructor() { illegal(); } }
    for (const Class of [GPURenderPipeline, GPUComputePipeline]) {
        Object.defineProperty(Class.prototype, 'getBindGroupLayout', {value: getBindGroupLayout, writable: true, configurable: true, enumerable: true});
    }

    // -------------------------------------------------------------- passes

    // What render passes, compute passes and render bundle encoders share:
    // the commands go into a Float64Array as numbers (runtime/webgpu/src/pass.rs
    // says which), and to the library in one call when the encoder ends.
    const record = (state, ...values) => {
        if (state.ended) return ended(state);
        let data = state.data;
        if (state.length + values.length > data.length) {
            data = new Float64Array(Math.max(data.length * 2, state.length + values.length));
            data.set(state.data.subarray(0, state.length));
            state.data = data;
        }
        for (let i = 0; i < values.length; i++) data[state.length++] = values[i];
    };
    const ended = (state) => { raise(S(state.device), 'validation', 'The encoder has ended: it records no more commands.'); };
    // An object a command names must live until the commands are handed over.
    const used = (state, object, Class, what) => {
        const id = arg(object, Class, what).id;
        state.used.push(object);
        return id;
    };
    const labelIndex = (state, label) => state.labels.push(String(label)) - 1;
    // `pipeline`, `groups`, `unchecked` and `error` are for checkViews().
    const recorder = (device, extra) => ({
        device, data: new Float64Array(64), length: 0, used: [], labels: [], ended: false,
        pipeline: null, groups: [], unchecked: false, error: null, ...extra
    });
    const commands = (state) => state.data.subarray(0, state.length);

    // The rule of compatibility mode for a draw and a dispatch ("Validate
    // encoder bind groups" in the standard): the views of one texture that
    // the bind groups of the pipeline bind must show the same mip levels and
    // the same aspect, with the same swizzle.  OpenGL ES has no texture
    // views: it keeps one such choice for each texture.  wgpu does not check
    // this, and its OpenGL backend then drops what a shader writes.
    // So the rule is checked where the backend has no texture views.  A
    // Vulkan device without the core limits is in compatibility mode too,
    // but there such a draw works, and a page that does it is left alone.
    // A failure makes the encoder invalid, like every failure of a draw.
    const sameSubresources = (a, b) =>
        a.baseMipLevel === b.baseMipLevel && a.mipLevelCount === b.mipLevelCount && a.aspect === b.aspect && a.swizzle === b.swizzle;
    const checkViews = (state) => {
        if (!state.unchecked || state.error || !state.pipeline) return;
        state.unchecked = false;
        const pipeline = S(state.pipeline), seen = [];
        for (let index = 0; index < state.groups.length; index++) {
            const group = state.groups[index];
            if (!group || !group.views.length) continue;
            // The pipeline uses the group at `index` when its layout has one
            // there.  With an automatic layout these are the groups made
            // from the pipeline's own getBindGroupLayout().
            if (pipeline.slots ? !pipeline.slots[index] : S(group.layout).pipeline !== state.pipeline) continue;
            for (const view of group.views) {
                if (seen.some((other) => other.texture === view.texture && !sameSubresources(other, view))) {
                    state.error = 'In compatibility mode the views of one texture that a draw or a dispatch binds must have the same baseMipLevel, mipLevelCount, aspect and swizzle.';
                    return;
                }
                seen.push(view);
            }
        }
    };
    // Called by every draw and dispatch before it is recorded.
    const drawing = (state) => {
        if (S(state.device).oneViewOfATexture && !state.ended) checkViews(state);
        return state;
    };

    const sharedMethods = (pipelineClass) => ({
        setPipeline(pipeline) {
            const state = S(this);
            record(state, CMD.SetPipeline, used(state, pipeline, pipelineClass, 'setPipeline'));
            state.pipeline = pipeline;
            state.unchecked = true;
        },
        // (index, bindGroup, dynamicOffsets?) and (index, bindGroup, dynamicOffsetsData, start, length)
        setBindGroup(index, bindGroup, offsets, start, length) {
            const state = S(this);
            const id = bindGroup === null || bindGroup === undefined ? 0 : used(state, bindGroup, GPUBindGroup, 'setBindGroup');
            let list = [];
            if (offsets !== undefined && offsets !== null) {
                list = Array.from(offsets);
                if (start !== undefined) {
                    if (start + length > list.length) throw new RangeError("Failed to execute 'setBindGroup': the dynamic offsets are out of range.");
                    list = list.slice(start, start + length);
                }
            }
            record(state, CMD.SetBindGroup, Number(index), id, list.length, ...list);
            if (state.ended) return;
            state.groups[Number(index)] = id ? S(bindGroup) : null;
            state.unchecked = true;
        },
        pushDebugGroup(label) { const state = S(this); record(state, CMD.PushDebugGroup, labelIndex(state, label)); },
        popDebugGroup() { record(S(this), CMD.PopDebugGroup); },
        insertDebugMarker(label) { const state = S(this); record(state, CMD.InsertDebugMarker, labelIndex(state, label)); }
    });
    const renderMethods = {
        ...sharedMethods(GPURenderPipeline),
        setIndexBuffer(buffer, format, offset = 0, size) {
            const state = S(this);
            if (format !== 'uint16' && format !== 'uint32') throw new TypeError(`Failed to execute 'setIndexBuffer': '${format}' is not a GPUIndexFormat.`);
            record(state, CMD.SetIndexBuffer, used(state, buffer, GPUBuffer, 'setIndexBuffer'), format === 'uint16' ? 0 : 1, Number(offset), size === undefined ? -1 : Number(size));
        },
        setVertexBuffer(slot, buffer, offset = 0, size) {
            const state = S(this);
            const id = buffer === null || buffer === undefined ? 0 : used(state, buffer, GPUBuffer, 'setVertexBuffer');
            record(state, CMD.SetVertexBuffer, Number(slot), id, Number(offset), size === undefined ? -1 : Number(size));
        },
        draw(vertexCount, instanceCount = 1, firstVertex = 0, firstInstance = 0) {
            record(drawing(S(this)), CMD.Draw, Number(vertexCount), Number(instanceCount), Number(firstVertex), Number(firstInstance));
        },
        drawIndexed(indexCount, instanceCount = 1, firstIndex = 0, baseVertex = 0, firstInstance = 0) {
            record(drawing(S(this)), CMD.DrawIndexed, Number(indexCount), Number(instanceCount), Number(firstIndex), Number(baseVertex), Number(firstInstance));
        },
        drawIndirect(buffer, offset) {
            const state = drawing(S(this));
            record(state, CMD.DrawIndirect, used(state, buffer, GPUBuffer, 'drawIndirect'), Number(offset));
        },
        drawIndexedIndirect(buffer, offset) {
            const state = drawing(S(this));
            record(state, CMD.DrawIndexedIndirect, used(state, buffer, GPUBuffer, 'drawIndexedIndirect'), Number(offset));
        }
    };
    const define = (Class, methods) => {
        for (const [name, value] of Object.entries(methods)) Object.defineProperty(Class.prototype, name, {value, writable: true, configurable: true, enumerable: true});
    };
    // The pass is over: its encoder records again, and the library gets the commands.
    const endPass = (state, operation) => {
        if (state.ended) return ended(state);
        state.ended = true;
        const encoder = S(state.encoder);
        encoder.pass = null;
        // An invalid pass makes its encoder invalid: finish() says why.
        if (state.error) encoder.error ??= state.error;
        if (!encoder.error) {
            state.descriptor.$labels = state.labels;
            call(operation, S(state.device).id, encoder.id, JSON.stringify(state.descriptor), commands(state));
        }
        state.used = state.data = state.groups = null;
    };

    class GPURenderPassEncoder {
        constructor() { illegal(); }
        setViewport(x, y, width, height, minDepth, maxDepth) { record(S(this), CMD.SetViewport, Number(x), Number(y), Number(width), Number(height), Number(minDepth), Number(maxDepth)); }
        setScissorRect(x, y, width, height) { record(S(this), CMD.SetScissorRect, Number(x), Number(y), Number(width), Number(height)); }
        setBlendConstant(color) {
            const list = color !== null && typeof color === 'object' && typeof color[Symbol.iterator] === 'function' ? Array.from(color) : [color?.r, color?.g, color?.b, color?.a];
            if (list.length !== 4 || list.some((value) => typeof value !== 'number')) throw new TypeError("Failed to execute 'setBlendConstant': the color is not a GPUColor.");
            record(S(this), CMD.SetBlendConstant, ...list);
        }
        setStencilReference(reference) { record(S(this), CMD.SetStencilReference, Number(reference)); }
        beginOcclusionQuery(queryIndex) { record(S(this), CMD.BeginOcclusionQuery, Number(queryIndex)); }
        endOcclusionQuery() { record(S(this), CMD.EndOcclusionQuery); }
        executeBundles(bundles) {
            const state = S(this);
            const ids = Array.from(bundles, (bundle) => used(state, bundle, GPURenderBundle, 'executeBundles'));
            if (ids.includes(0)) state.error ??= 'executeBundles: a render bundle is not valid.';
            record(state, CMD.ExecuteBundles, ids.length, ...ids);
            // The bundles leave no pipeline and no bind groups behind.
            if (state.ended) return;
            state.pipeline = null;
            state.groups = [];
        }
        end() { endPass(S(this), OP.RenderPass); }
    }
    define(GPURenderPassEncoder, renderMethods);

    class GPUComputePassEncoder {
        constructor() { illegal(); }
        dispatchWorkgroups(x, y = 1, z = 1) { record(drawing(S(this)), CMD.DispatchWorkgroups, Number(x), Number(y), Number(z)); }
        dispatchWorkgroupsIndirect(buffer, offset) {
            const state = drawing(S(this));
            record(state, CMD.DispatchWorkgroupsIndirect, used(state, buffer, GPUBuffer, 'dispatchWorkgroupsIndirect'), Number(offset));
        }
        end() { endPass(S(this), OP.ComputePass); }
    }
    define(GPUComputePassEncoder, sharedMethods(GPUComputePipeline));

    class GPURenderBundle { constructor() { illegal(); } }
    class GPURenderBundleEncoder {
        constructor() { illegal(); }
        finish(descriptor) {
            const state = S(this);
            if (state.ended) { ended(state); return make(GPURenderBundle, {id: 0, device: state.device, label: descriptor?.label}); }
            state.ended = true;
            let id = 0;
            if (state.error) {
                raise(S(state.device), 'validation', state.error);
            } else {
                state.descriptor.$labels = state.labels;
                state.descriptor.$bundle = encode(descriptor) ?? {};
                id = call(OP.CreateRenderBundle, S(state.device).id, JSON.stringify(state.descriptor), commands(state));
            }
            state.used = state.data = state.groups = null;
            return make(GPURenderBundle, {id, device: state.device, label: descriptor?.label});
        }
    }
    define(GPURenderBundleEncoder, renderMethods);

    // ------------------------------------------------------------ commands

    class GPUCommandBuffer { constructor() { illegal(); } }
    class GPUCommandEncoder {
        constructor() { illegal(); }
        beginRenderPass(descriptor) {
            const state = openEncoder(this);
            const pass = make(GPURenderPassEncoder, recorder(state.device, {encoder: this, descriptor: encode(descriptor) ?? {}, label: descriptor?.label}));
            if (state.usable) state.pass = pass; else S(pass).ended = true;
            return pass;
        }
        beginComputePass(descriptor) {
            const state = openEncoder(this);
            const pass = make(GPUComputePassEncoder, recorder(state.device, {encoder: this, descriptor: encode(descriptor) ?? {}, label: descriptor?.label}));
            if (state.usable) state.pass = pass; else S(pass).ended = true;
            return pass;
        }
        copyBufferToBuffer(source, ...rest) {
            const state = openEncoder(this);
            // (source, destination, size?) and (source, sourceOffset, destination, destinationOffset, size?)
            let sourceOffset = 0, destination, destinationOffset = 0, size;
            if (rest[0] instanceof GPUBuffer) [destination, size] = rest;
            else [sourceOffset, destination, destinationOffset, size] = rest;
            const from = arg(source, GPUBuffer, 'copyBufferToBuffer'), to = arg(destination, GPUBuffer, 'copyBufferToBuffer');
            size = size === undefined ? Math.max(0, from.size - Number(sourceOffset)) : Number(size);
            if (state.usable) call(OP.CopyBufferToBuffer, S(state.device).id, state.id, from.id, Number(sourceOffset), to.id, Number(destinationOffset), size);
        }
        copyBufferToTexture(source, destination, copySize) {
            const state = openEncoder(this);
            if (state.usable) call(OP.CopyBufferToTexture, S(state.device).id, state.id, json({source, destination, copySize}));
        }
        copyTextureToBuffer(source, destination, copySize) {
            const state = openEncoder(this);
            if (state.usable) call(OP.CopyTextureToBuffer, S(state.device).id, state.id, json({source, destination, copySize}));
        }
        copyTextureToTexture(source, destination, copySize) {
            const state = openEncoder(this);
            if (state.usable) call(OP.CopyTextureToTexture, S(state.device).id, state.id, json({source, destination, copySize}));
        }
        clearBuffer(buffer, offset = 0, size) {
            const state = openEncoder(this);
            const target = arg(buffer, GPUBuffer, 'clearBuffer');
            if (state.usable) call(OP.ClearBuffer, S(state.device).id, state.id, target.id, Number(offset), size === undefined ? -1 : Number(size));
        }
        resolveQuerySet(querySet, firstQuery, queryCount, destination, destinationOffset) {
            const state = openEncoder(this);
            const set = arg(querySet, GPUQuerySet, 'resolveQuerySet'), target = arg(destination, GPUBuffer, 'resolveQuerySet');
            if (state.usable) call(OP.ResolveQuerySet, S(state.device).id, state.id, set.id, Number(firstQuery), Number(queryCount), target.id, Number(destinationOffset));
        }
        pushDebugGroup(label) { const state = openEncoder(this); if (state.usable) call(OP.EncoderDebug, S(state.device).id, state.id, 0, String(label)); }
        popDebugGroup() { const state = openEncoder(this); if (state.usable) call(OP.EncoderDebug, S(state.device).id, state.id, 1); }
        insertDebugMarker(label) { const state = openEncoder(this); if (state.usable) call(OP.EncoderDebug, S(state.device).id, state.id, 2, String(label)); }
        finish(descriptor) {
            const state = openEncoder(this);
            let id = 0;
            if (state.usable) {
                state.finished = true;
                if (state.error) raise(S(state.device), 'validation', state.error);
                else id = call(OP.EncoderFinish, S(state.device).id, state.id, descriptor === undefined ? undefined : json(descriptor));
            }
            return make(GPUCommandBuffer, {id, device: state.device, label: descriptor?.label});
        }
    }
    // The state of an encoder that is about to record, with `usable`: false,
    // after a validation error, while a pass of it is open or after finish().
    const openEncoder = (encoder) => {
        const state = S(encoder);
        state.usable = !state.pass && !state.finished;
        if (!state.usable) raise(S(state.device), 'validation', state.pass ? 'The command encoder is locked while a pass of it is open.' : 'The command encoder is finished.');
        return state;
    };

    class GPUQuerySet {
        constructor() { illegal(); }
        get type() { return S(this).type; }
        get count() { return S(this).count; }
        destroy() {
            const state = S(this);
            if (state.destroyed) return;
            state.destroyed = true;
            call(OP.QuerySetDestroy, S(state.device).id, state.id);
        }
    }

    // -------------------------------------------------------------- queue

    // The bytes of a BufferSource from `offset` on, `size` long, both counted
    // in elements of a typed array and in bytes of anything else.
    const bytesOf = (data, offset, size, what) => {
        const view = ArrayBuffer.isView(data);
        if (!view && !(data instanceof ArrayBuffer) && !(typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)) {
            throw new TypeError(`Failed to execute '${what}' on 'GPUQueue': the data is not an ArrayBuffer or a view of one.`);
        }
        const unit = view ? data.BYTES_PER_ELEMENT ?? 1 : 1;
        const length = view ? data.byteLength : data.byteLength;
        const start = Number(offset ?? 0) * unit;
        const count = size === undefined ? length - start : Number(size) * unit;
        if (!(start >= 0) || !(count >= 0) || start + count > length) throw operationError(`Failed to execute '${what}' on 'GPUQueue': the range is not inside the data.`);
        return new Uint8Array(view ? data.buffer : data, (view ? data.byteOffset : 0) + start, count);
    };

    class GPUQueue {
        constructor() { illegal(); }
        submit(commandBuffers) {
            const state = S(this);
            const ids = Array.from(commandBuffers, (buffer) => arg(buffer, GPUCommandBuffer, 'submit').id);
            if (ids.includes(0)) { raise(S(state.device), 'validation', 'submit: a command buffer is not valid.'); return; }
            call(OP.Submit, S(state.device).id, ...ids);
        }
        onSubmittedWorkDone() {
            try {
                const state = S(this);
                return new Promise((resolve) => {
                    wait();
                    pendingDone.set(call(OP.OnSubmittedWorkDone, S(state.device).id), resolve);
                });
            } catch (error) {
                return rejected(error);
            }
        }
        writeBuffer(buffer, bufferOffset, data, dataOffset, size) {
            const state = S(this);
            const target = arg(buffer, GPUBuffer, 'writeBuffer');
            call(OP.WriteBuffer, S(state.device).id, target.id, Number(bufferOffset), bytesOf(data, dataOffset, size, 'writeBuffer'));
        }
        writeTexture(destination, data, dataLayout, size) {
            const state = S(this);
            call(OP.WriteTexture, S(state.device).id, json({destination, dataLayout, size}), bytesOf(data, 0, undefined, 'writeTexture'));
        }
        copyExternalImageToTexture(source, destination, copySize) {
            const state = S(this);
            const failed = (why, name) => new DOMException(`Failed to execute 'copyExternalImageToTexture' on 'GPUQueue': ${why}.`, name);
            let pixels = null;
            for (const read of internal.imageSources) {
                pixels = read(source?.source);
                if (pixels) break;
            }
            if (!pixels) {
                if (source?.source === null || typeof source?.source !== 'object') throw new TypeError("Failed to execute 'copyExternalImageToTexture' on 'GPUQueue': the source is not an image.");
                throw failed('the source has no pixels', 'InvalidStateError');
            }
            const descriptor = encode({origin: source.origin, flipY: !!source.flipY, destination, copySize});
            descriptor.sourceWidth = pixels.width;
            descriptor.sourceHeight = pixels.height;
            descriptor.sourcePremultiplied = !!pixels.premultiplied;
            const data = pixels.data;
            try {
                call(OP.CopyExternalImage, S(state.device).id, JSON.stringify(descriptor), new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            } finally {
                internal.releasePixels(pixels);
            }
        }
    }

    // ------------------------------------------------------------- device

    class GPUDevice extends EventTarget {
        constructor() { illegal(); super(); }
        get features() { return S(this).features; }
        get limits() { return S(this).limits; }
        get adapterInfo() { return S(this).adapterInfo; }
        get queue() { return S(this).queue; }
        get lost() { return S(this).lostPromise; }
        destroy() {
            const state = S(this);
            if (state.destroyed) return;
            state.destroyed = true;
            call(OP.DeviceDestroy, state.id);
            later(() => loseDevice(state, 'destroyed', 'The device was destroyed.'));
        }
        pushErrorScope(filter) {
            if (!(filter in errorClasses)) throw new TypeError(`Failed to execute 'pushErrorScope' on 'GPUDevice': '${filter}' is not a GPUErrorFilter.`);
            S(this).scopes.push({filter, error: null});
        }
        popErrorScope() {
            let scope;
            try { scope = S(this).scopes.pop(); } catch (error) { return rejected(error); }
            if (!scope) return rejected(operationError("Failed to execute 'popErrorScope' on 'GPUDevice': no error scope is open."));
            return resolved(scope.error);
        }

        createBuffer(descriptor) {
            const state = S(this), encoded = encode(descriptor) ?? {};
            const id = call(OP.CreateBuffer, state.id, JSON.stringify(encoded));
            const size = Number(descriptor.size);
            return make(GPUBuffer, {
                id, device: this, label: descriptor.label, size, usage: descriptor.usage >>> 0, pending: null, destroyed: false,
                mapping: descriptor.mappedAtCreation ? {mode: MAP_WRITE, offset: 0, size, ranges: []} : null
            });
        }
        createTexture(descriptor) {
            S(this);
            return makeTexture(this, descriptor, encode(descriptor) ?? {}, descriptor.usage >>> 0);
        }
        createSampler(descriptor) {
            const id = call(OP.CreateSampler, S(this).id, descriptor === undefined ? undefined : json(descriptor));
            return make(GPUSampler, {id, device: this, label: descriptor?.label});
        }
        importExternalTexture() {
            S(this);
            throw new DOMException("Failed to execute 'importExternalTexture' on 'GPUDevice': external textures are not supported.", 'NotSupportedError');
        }
        createBindGroupLayout(descriptor) {
            return make(GPUBindGroupLayout, {id: call(OP.CreateBindGroupLayout, S(this).id, json(descriptor)), device: this, label: descriptor?.label});
        }
        createPipelineLayout(descriptor) {
            const encoded = encode(descriptor) ?? {};
            // `slots`: which indices have a bind group layout, for checkViews().
            const slots = Array.isArray(encoded.bindGroupLayouts) ? encoded.bindGroupLayouts.map((layout) => layout !== null) : [];
            return make(GPUPipelineLayout, {id: call(OP.CreatePipelineLayout, S(this).id, JSON.stringify(encoded)), device: this, label: descriptor?.label, slots});
        }
        createBindGroup(descriptor) {
            const state = S(this);
            // The entries are read once: they may be any iterable.
            const entries = descriptor.entries === undefined || descriptor.entries === null ? descriptor.entries : Array.from(descriptor.entries);
            const id = call(OP.CreateBindGroup, state.id, json({...descriptor, entries}));
            // `views` and `layout` are for checkViews(), where it applies.
            const views = [];
            if (state.oneViewOfATexture && entries) {
                for (const entry of entries) if (entry?.resource instanceof GPUTextureView) views.push(S(entry.resource));
            }
            return make(GPUBindGroup, {id, device: this, label: descriptor?.label, views, layout: descriptor.layout});
        }
        createShaderModule(descriptor) {
            const id = call(OP.CreateShaderModule, S(this).id, json(descriptor));
            // The code stays for getCompilationInfo(), which counts in it.
            return make(GPUShaderModule, {id, device: this, label: descriptor?.label, code: descriptor.code});
        }
        createComputePipeline(descriptor) {
            return make(GPUComputePipeline, {id: call(OP.CreateComputePipeline, S(this).id, json(descriptor)), device: this, label: descriptor?.label, slots: layoutSlots(descriptor)});
        }
        createRenderPipeline(descriptor) {
            return make(GPURenderPipeline, {id: call(OP.CreateRenderPipeline, S(this).id, json(descriptor)), device: this, label: descriptor?.label, slots: layoutSlots(descriptor)});
        }
        createComputePipelineAsync(descriptor) { return pipelineAsync(this, GPUComputePipeline, OP.CreateComputePipeline, descriptor); }
        createRenderPipelineAsync(descriptor) { return pipelineAsync(this, GPURenderPipeline, OP.CreateRenderPipeline, descriptor); }
        createCommandEncoder(descriptor) {
            const id = call(OP.CreateCommandEncoder, S(this).id, descriptor === undefined ? undefined : json(descriptor));
            return make(GPUCommandEncoder, {id, device: this, label: descriptor?.label, pass: null, finished: false, usable: true, error: null});
        }
        createRenderBundleEncoder(descriptor) {
            S(this);
            return make(GPURenderBundleEncoder, recorder(this, {descriptor: encode(descriptor) ?? {}, label: descriptor?.label}));
        }
        createQuerySet(descriptor) {
            const id = call(OP.CreateQuerySet, S(this).id, json(descriptor));
            return make(GPUQuerySet, {id, device: this, label: descriptor?.label, type: descriptor.type, count: Number(descriptor.count), destroyed: false});
        }
    }
    internal.handlerAttribute(GPUDevice.prototype, 'uncapturederror');

    // create*PipelineAsync(): the pipeline is made at once; its errors
    // reject the promise instead of going to the error scopes.
    // Which indices of a pipeline's layout have a bind group layout, or null
    // for an automatic layout.  For checkViews().
    const layoutSlots = (descriptor) => (states.get(descriptor?.layout)?.slots ?? null);
    const pipelineAsync = (device, Class, operation, descriptor) => {
        const saved = captured;
        captured = [];
        let errors, id;
        try {
            id = call(operation, S(device).id, json(descriptor));
        } catch (error) {
            return rejected(error);
        } finally {
            errors = captured;
            captured = saved;
        }
        if (errors.length) return rejected(new GPUPipelineError(errors[0].message, {reason: errors[0].type === 'validation' ? 'validation' : 'internal'}));
        return resolved(make(Class, {id, device, label: descriptor?.label, slots: layoutSlots(descriptor)}));
    };

    const makeFeatures = (list) => make(GPUSupportedFeatures, {set: new Set(list)});
    const makeDevice = (made, adapter, descriptor) => {
        const adapterState = S(adapter);
        const state = {
            id: made.id, label: descriptor?.label, features: makeFeatures(made.features), limits: makeLimits(made.limits),
            adapterInfo: adapterState.info, scopes: [], lost: false, destroyed: false,
            // Compatibility mode: the device lacks the core features.
            compatibility: !made.features.includes('core-features-and-limits'),
            // The backend has no texture views (OpenGL ES): see checkViews().
            oneViewOfATexture: !made.textureViews
        };
        state.lostPromise = new Promise((resolve) => { state.resolveLost = resolve; });
        const device = make(GPUDevice, state);
        state.object = new WeakRef(device);
        state.queue = make(GPUQueue, {device, label: descriptor?.defaultQueue?.label});
        deviceStates.set(made.id, state);
        devicesGone.register(device, made.id);
        return device;
    };
    const devicesGone = new FinalizationRegistry((id) => deviceStates.delete(id));

    // -------------------------------------------------------------- canvas

    const canvasFormats = ['bgra8unorm', 'rgba8unorm', 'rgba16float'];
    const COPY_SRC = 1, RENDER_ATTACHMENT = 0x10;
    const byCanvas = new WeakMap(); // canvas -> the state of its context
    const drawn = new Set();        // the states of the contexts that handed out a texture in this frame
    let presentPosted = false;

    class GPUCanvasContext {
        constructor() { illegal(); }
        get canvas() { return S(this).canvas; }
        configure(configuration) {
            const state = S(this);
            const device = configuration?.device;
            arg(device, GPUDevice, "Failed to execute 'configure' on 'GPUCanvasContext'");
            const format = configuration.format;
            if (!canvasFormats.includes(format)) throw new TypeError(`Failed to execute 'configure' on 'GPUCanvasContext': '${format}' is not a format of a canvas.`);
            const alphaMode = configuration.alphaMode ?? 'opaque';
            if (alphaMode !== 'opaque' && alphaMode !== 'premultiplied') throw new TypeError(`Failed to execute 'configure' on 'GPUCanvasContext': '${alphaMode}' is not a GPUCanvasAlphaMode.`);
            expire(state);
            state.configuration = {
                device, format, usage: configuration.usage === undefined ? RENDER_ATTACHMENT : configuration.usage >>> 0,
                viewFormats: Array.from(configuration.viewFormats ?? []), colorSpace: configuration.colorSpace ?? 'srgb',
                toneMapping: {mode: configuration.toneMapping?.mode ?? 'standard'}, alphaMode
            };
        }
        unconfigure() {
            const state = S(this);
            expire(state);
            state.configuration = null;
        }
        getConfiguration() {
            const configuration = S(this).configuration;
            return configuration && {...configuration, viewFormats: configuration.viewFormats.slice(), toneMapping: {...configuration.toneMapping}};
        }
        getCurrentTexture() {
            const state = S(this), configuration = state.configuration;
            if (!configuration) throw new DOMException("Failed to execute 'getCurrentTexture' on 'GPUCanvasContext': the context is not configured.", 'InvalidStateError');
            if (!state.texture) {
                const descriptor = {size: [state.canvas.width, state.canvas.height], format: configuration.format, usage: configuration.usage, viewFormats: configuration.viewFormats};
                // The runtime reads the texture back to show it; the page sees the usage it asked for.
                state.texture = makeTexture(configuration.device, descriptor, {...descriptor, usage: descriptor.usage | COPY_SRC}, descriptor.usage);
                drawn.add(state);
                // Shown when the animation frame ends, or else after this task.
                if (!presentPosted) { presentPosted = true; later(present); }
            }
            return state.texture;
        }
    }
    // The texture of a frame is over: with the frame, a new configuration or a new size.
    const expire = (state) => {
        drawn.delete(state);
        if (!state.texture) return;
        state.texture.destroy();
        state.texture = null;
    };
    // The texture of a canvas as rows of RGBA, premultiplied: bottom row first for the surface, top row first for an image.
    const readCanvas = (state, bottomFirst) => {
        const texture = S(state.texture), configuration = state.configuration;
        if (texture.destroyed || !texture.width || !texture.height) return null;
        const size = texture.width * texture.height * 4;
        if (state.pixels?.length !== size) state.pixels = new Uint8Array(size);
        const flags = (bottomFirst ? 1 : 0) | (configuration.alphaMode === 'opaque' ? 2 : 0);
        return call(OP.ReadTexture, S(configuration.device).id, texture.id, flags, state.pixels) === 1 ? {width: texture.width, height: texture.height, data: state.pixels, premultiplied: true} : null;
    };
    // A frame ends.  The canvas of the surface shows what was drawn, and
    // every texture handed out in the frame is over, as the standard says.
    let hasSurface = false;
    const present = () => {
        presentPosted = false;
        const began = gpu.stats ? performance.now() : 0;
        // Once a frame: what the GPU finished, and the memory wgpu can give back.
        if (deviceStates.size) poll();
        for (const state of [...drawn]) {
            const texture = S(state.texture);
            if (state.canvas === internal.surfaceCanvas && !texture.destroyed && texture.width && texture.height) {
                // The surface has one OpenGL ES context: a WebGL context that has it gives way.
                if (!hasSurface) internal.loseWebGL?.();
                // On the GPU when that can be done, else through memory.
                hasSurface = gpu.present(S(state.configuration.device).id, texture.id, texture.width, texture.height, state.configuration.alphaMode === 'opaque');
                if (!hasSurface) {
                    const frame = readCanvas(state, true);
                    hasSurface = !!frame && gpu.show(frame.data, frame.width, frame.height);
                }
                if (gpu.stats && hasSurface) gpu.presented(performance.now() - began);
            }
            expire(state);
        }
    };
    // WebGL made a context on the surface: the one that showed WebGPU frames is gone.
    internal.surfaceTakenByWebGL = () => {
        hasSurface = false;
        gpu.surfaceLost();
    };
    // A canvas with a WebGPU context as an image: toBlob(), a texture upload, copyExternalImageToTexture().
    internal.imageSources.push((source) => {
        const state = byCanvas.get(source);
        if (!state?.texture) return null;
        const frame = readCanvas(state, false);
        return frame && {...frame, data: frame.data.slice(), owned: true};
    });

    const createContextBefore = internal.createContext, canvasResizedBefore = internal.canvasResized;
    internal.createContext = (canvas, type, attributes) => {
        if (type !== 'webgpu') return createContextBefore ? createContextBefore(canvas, type, attributes) : null;
        if (!gpu.available()) return null;
        const state = {canvas, configuration: null, texture: null, pixels: null};
        byCanvas.set(canvas, state);
        // What the surface shows, and so where the pointer is (js/41-input.js).
        internal.surfaceCanvas = canvas;
        return make(GPUCanvasContext, state);
    };
    internal.canvasResized = (canvas, context) => {
        if (context && context.type === 'webgpu') expire(S(context.value));
        else canvasResizedBefore?.(canvas, context);
    };

    // -------------------------------------------------------- navigator.gpu

    class GPU {
        constructor() { illegal(); }
        requestAdapter(options) {
            try {
                S(this);
                const found = call(OP.RequestAdapter, options === undefined || options === null ? undefined : json(options));
                if (!found) return resolved(null);
                const adapter = JSON.parse(found);
                return resolved(make(GPUAdapter, {
                    id: adapter.id, features: makeFeatures(adapter.features), limits: makeLimits(adapter.limits),
                    info: make(GPUAdapterInfo, adapter.info), consumed: false
                }));
            } catch (error) {
                return rejected(error);
            }
        }
        // What wgpu's OpenGL ES backend renders to on every driver.
        getPreferredCanvasFormat() { return 'rgba8unorm'; }
        get wgslLanguageFeatures() { return S(this).wgslLanguageFeatures; }
    }

    labelled(GPUDevice, GPUQueue, GPUBuffer, GPUTexture, GPUTextureView, GPUSampler, GPUExternalTexture, GPUBindGroupLayout, GPUPipelineLayout, GPUBindGroup,
        GPUShaderModule, GPURenderPipeline, GPUComputePipeline, GPUCommandEncoder, GPUCommandBuffer, GPURenderPassEncoder, GPUComputePassEncoder,
        GPURenderBundleEncoder, GPURenderBundle, GPUQuerySet);

    const constants = {
        GPUBufferUsage: {MAP_READ: 0x0001, MAP_WRITE: 0x0002, COPY_SRC: 0x0004, COPY_DST: 0x0008, INDEX: 0x0010, VERTEX: 0x0020, UNIFORM: 0x0040,
            STORAGE: 0x0080, INDIRECT: 0x0100, QUERY_RESOLVE: 0x0200},
        GPUTextureUsage: {COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10, TRANSIENT_ATTACHMENT: 0x20},
        GPUMapMode: {READ: 0x0001, WRITE: 0x0002},
        GPUShaderStage: {VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4},
        GPUColorWrite: {RED: 0x1, GREEN: 0x2, BLUE: 0x4, ALPHA: 0x8, ALL: 0xF}
    };
    const classes = {GPU, GPUAdapter, GPUAdapterInfo, GPUSupportedFeatures, GPUSupportedLimits, WGSLLanguageFeatures, GPUDevice, GPUQueue, GPUBuffer,
        GPUTexture, GPUTextureView, GPUSampler, GPUExternalTexture, GPUBindGroupLayout, GPUPipelineLayout, GPUBindGroup, GPUShaderModule,
        GPUCompilationInfo, GPUCompilationMessage, GPURenderPipeline, GPUComputePipeline, GPUCommandEncoder, GPUCommandBuffer, GPURenderPassEncoder,
        GPUComputePassEncoder, GPURenderBundleEncoder, GPURenderBundle, GPUQuerySet, GPUCanvasContext, GPUError, GPUValidationError,
        GPUOutOfMemoryError, GPUInternalError, GPUPipelineError, GPUUncapturedErrorEvent, GPUDeviceLostInfo};

    gpu.hooks(fail, takeErrors, present);

    // The classes and constants are always there: they cost nothing, and a
    // library reads them when it loads (GPUShaderStage, GPUTextureUsage).
    for (const [name, value] of Object.entries(classes)) Object.defineProperty(globalThis, name, {value, writable: true, configurable: true});
    for (const [name, value] of Object.entries(constants)) Object.defineProperty(globalThis, name, {value: Object.freeze(value), writable: true, configurable: true});

    // navigator.gpu is there only when an adapter is.  Looking for one loads
    // the graphics drivers, so it waits until a page reads the property: a
    // page that never does pays nothing.
    // Called by js/40-window.js, which makes `navigator`.
    internal.defineGpu = (navigator) => {
        let instance;
        Object.defineProperty(navigator, 'gpu', {
            get() {
                if (instance === undefined) {
                    instance = null;
                    if (gpu.available()) instance = make(GPU, {wgslLanguageFeatures: make(WGSLLanguageFeatures, {set: new Set()})});
                    else delete navigator.gpu;
                }
                return instance ?? undefined;
            },
            configurable: true, enumerable: true
        });
    };
})
