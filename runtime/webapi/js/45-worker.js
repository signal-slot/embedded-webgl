// Worker, on the side that creates it.
// Installed on the main thread only: a worker cannot create workers.
//
// With {type: 'module'} the worker loads its script as an ES module itself
// (js/28-modules.js).  A blob exists on this side only, so its text is read
// here and handed over.
(function (native, internal) {
    'use strict';
    const {EventTarget, DOMException, MessageEvent, ErrorEvent} = internal;
    if (!internal.workerCreate) return; // the platform has no threads
    // The runtime's own requests do not go through whatever the page later assigns to `fetch`.
    const fetch = globalThis.fetch;

    class Worker extends EventTarget {
        #id;
        constructor(scriptURL, options = {}) {
            super();
            if (arguments.length === 0) throw new TypeError("Failed to construct 'Worker': 1 argument required, but only 0 present.");
            const url = internal.parseURL(String(scriptURL), internal.baseURL());
            if (!url) throw new DOMException(`Failed to construct 'Worker': '${scriptURL}' is not a valid URL.`, 'SyntaxError');
            this.#id = internal.workerCreate(options.name === undefined ? '' : String(options.name), url.href,
                (data) => { internal.dispatch(this, new MessageEvent('message', {data}), true); },
                (message, stack) => {
                    const handled = !internal.dispatch(this, new ErrorEvent('error', {message, cancelable: true}), true);
                    if (!handled) console.error(`Uncaught error in worker: ${stack || message}`);
                }, internal.location.href);
            // Messages posted before the script has run are kept in order: here
            // until the script is handed over, and in the worker until it has run.
            const module = options.type === 'module';
            // A file only when this side runs modules from files itself.
            const files = internal.localModules === true;
            if (module && url.protocol !== 'blob:') {
                internal.workerStartModule(this.#id, url.href, url.protocol !== 'file:' || files);
                return;
            }
            fetch(url.href).then((response) => {
                if (!response.ok) throw new Error(`HTTP status ${response.status}`);
                return response.text();
            }).then((source) => {
                if (module) internal.workerStartModule(this.#id, url.href, files, source);
                else internal.workerStart(this.#id, source, url.href);
            }, (error) => {
                internal.dispatch(this, new ErrorEvent('error', {message: `Failed to load worker script ${url.href}: ${error.message}`}), true);
            });
        }
        postMessage(message, options) {
            internal.cloning(() => internal.workerPost(this.#id, ...internal.cloneArguments(message, options)));
        }
        terminate() { internal.workerTerminate(this.#id); }
    }
    for (const type of ['message', 'messageerror', 'error']) internal.handlerAttribute(Worker.prototype, type);

    globalThis.Worker = Worker;
})
