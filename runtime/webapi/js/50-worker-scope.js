// The global scope of a worker.  Mapbox GL JS decides whether it is running
// in a worker with `self instanceof WorkerGlobalScope` (src/util/util.ts), so
// the class must exist here and must not exist in a window.
// Installed in workers only.
(function (native, internal) {
    'use strict';
    const {EventTarget} = internal;

    class WorkerGlobalScope extends EventTarget {
        constructor() { throw new TypeError('Illegal constructor'); }
    }
    class DedicatedWorkerGlobalScope extends WorkerGlobalScope {}
    // The global object itself becomes the instance.
    Object.setPrototypeOf(Object.getPrototypeOf(globalThis), DedicatedWorkerGlobalScope.prototype);
    for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
        Object.defineProperty(globalThis, name, {value: EventTarget.prototype[name].bind(globalThis), writable: true, configurable: true, enumerable: true});
    }
    for (const type of ['message', 'messageerror', 'error', 'unhandledrejection']) internal.handlerAttribute(globalThis, type);

    const env = native.environment;
    const scriptUrl = internal.parseURL(env.workerScriptUrl) ?? internal.parseURL('about:blank');
    const location = Object.freeze({href: scriptUrl.href, origin: scriptUrl.origin, protocol: scriptUrl.protocol, host: scriptUrl.host, hostname: scriptUrl.hostname,
        port: scriptUrl.port, pathname: scriptUrl.pathname, search: scriptUrl.search, hash: scriptUrl.hash, toString() { return scriptUrl.href; }});

    // Called by the native side with each message from the creating thread.
    // While a module script is on its way, the messages wait for it.
    let held = null;
    internal.deliverMessage = (data) => {
        if (held) held.push(data);
        else internal.dispatch(globalThis, new internal.MessageEvent('message', {data}), true);
    };
    // The script of a module worker: loaded and run here, then the messages that came meanwhile.
    // `source`: its text, when the creating side had to read it (a blob).
    internal.runModuleWorker = (address, mayReadFiles, source) => {
        held = [];
        const release = () => {
            const waiting = held;
            held = null;
            for (const data of waiting) internal.deliverMessage(data);
        };
        const url = internal.parseURL(address);
        const allowed = url && (url.protocol !== 'file:' || mayReadFiles);
        (!allowed ? Promise.reject(new TypeError(`Failed to load worker script ${address}`))
            : source === undefined ? internal.importModule(address, undefined, true) : internal.importModuleSource(source, address, mayReadFiles))
            .then(release, (error) => {
                release();
                native.reportError(error);
            });
    };

    const define = (values) => {
        for (const key of Object.keys(values)) Object.defineProperty(globalThis, key, {value: values[key], writable: true, configurable: true, enumerable: true});
    };
    define({
        WorkerGlobalScope, DedicatedWorkerGlobalScope, location,
        name: env.workerName,
        navigator: {userAgent: env.userAgent, language: env.languages[0], languages: Object.freeze(env.languages.slice()), onLine: true,
            platform: env.platform, hardwareConcurrency: env.hardwareConcurrency},
        postMessage(message, options) {
            internal.cloning(() => internal.workerPostToParent(...internal.cloneArguments(message, options)));
        },
        close() { internal.workerClose(); }
    });
    // Object URLs and the Origin header use the origin of the page that owns the worker.
    internal.origin = () => internal.parseURL(env.url)?.origin ?? 'null';
})
