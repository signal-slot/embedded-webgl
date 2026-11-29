// MessageEvent, structuredClone() and MessageChannel.
// Installed in every global scope.
//
// A MessagePort cannot be transferred: both ports of a channel stay in the
// scope that created them.  Mapbox GL JS uses a channel only to post to itself
// (src/util/throttled_invoker.ts).
(function (native, internal) {
    'use strict';
    const {Event, EventTarget, DOMException} = internal;

    class MessageEvent extends Event {
        #init;
        constructor(type, init = {}) { super(type, init); this.#init = init; }
        get data() { return this.#init.data === undefined ? null : this.#init.data; }
        get origin() { return this.#init.origin ?? ''; }
        get lastEventId() { return this.#init.lastEventId ?? ''; }
        get source() { return this.#init.source ?? null; }
        get ports() { return Object.freeze((this.#init.ports ?? []).slice()); }
    }
    class ErrorEvent extends Event {
        #init;
        constructor(type, init = {}) { super(type, init); this.#init = init; }
        get message() { return this.#init.message ?? ''; }
        get filename() { return this.#init.filename ?? ''; }
        get lineno() { return this.#init.lineno ?? 0; }
        get colno() { return this.#init.colno ?? 0; }
        get error() { return this.#init.error; }
    }

    class PromiseRejectionEvent extends Event {
        #init;
        constructor(type, init = {}) { super(type, init); this.#init = init; }
        get promise() { return this.#init.promise ?? null; }
        get reason() { return this.#init.reason; }
    }
    // Called by the host for a rejection nothing handled; true when a listener cancelled the report.
    internal.unhandledRejection = (reason) => {
        if (typeof globalThis.dispatchEvent !== 'function') return false;
        return !internal.dispatch(globalThis, new PromiseRejectionEvent('unhandledrejection', {cancelable: true, reason}), true);
    };

    // The engine reports a clone failure as an Error named DataCloneError; pages expect a DOMException.
    const cloning = (run) => {
        try {
            return run();
        } catch (error) {
            const text = String(error && error.message || error).replace(/^(Error: )?(DataCloneError: )?/, '');
            throw new DOMException(text, 'DataCloneError');
        }
    };
    // (value, options or transfer list) -> the arguments for a native clone or post function.
    internal.cloneArguments = (value, options) => {
        const transfer = Array.isArray(options) ? options : options && options.transfer ? Array.from(options.transfer) : [];
        return [value, ...transfer];
    };
    internal.cloning = cloning;
    const structuredClone = function (value, options) {
        if (arguments.length === 0) throw new TypeError("Failed to execute 'structuredClone': 1 argument required, but only 0 present.");
        return cloning(() => internal.clone(...internal.cloneArguments(value, options)));
    };

    const ports = new WeakMap(); // MessagePort -> {other, started, closed, queue}
    let constructing = false;
    const flush = (port) => {
        const state = ports.get(port);
        while (state.started && !state.closed && state.queue.length) {
            const data = state.queue.shift();
            setTimeout(() => { if (!state.closed) internal.dispatch(port, new MessageEvent('message', {data}), true); }, 0);
        }
    };
    class MessagePort extends EventTarget {
        constructor() {
            if (!constructing) throw new TypeError('Illegal constructor');
            super();
            ports.set(this, {other: null, started: false, closed: false, queue: []});
        }
        postMessage(message, options) {
            const copy = cloning(() => internal.clone(...internal.cloneArguments(message, options)));
            const other = ports.get(this).other, target = ports.get(other);
            if (ports.get(this).closed || target.closed) return;
            target.queue.push(copy);
            flush(other);
        }
        start() { ports.get(this).started = true; flush(this); }
        close() { ports.get(this).closed = true; ports.get(this).queue.length = 0; }
    }
    internal.handlerAttribute(MessagePort.prototype, 'message');
    internal.handlerAttribute(MessagePort.prototype, 'messageerror');
    // Setting onmessage starts the port, as the standard says.
    const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
    Object.defineProperty(MessagePort.prototype, 'onmessage', {...onmessage, set(handler) { onmessage.set.call(this, handler); this.start(); }});
    class MessageChannel {
        #port1; #port2;
        constructor() {
            constructing = true;
            try { this.#port1 = new MessagePort(); this.#port2 = new MessagePort(); } finally { constructing = false; }
            ports.get(this.#port1).other = this.#port2;
            ports.get(this.#port2).other = this.#port1;
        }
        get port1() { return this.#port1; }
        get port2() { return this.#port2; }
    }

    Object.assign(globalThis, {PromiseRejectionEvent, MessageEvent, ErrorEvent, structuredClone, MessagePort, MessageChannel});
    Object.assign(internal, {MessageEvent, ErrorEvent});
})
