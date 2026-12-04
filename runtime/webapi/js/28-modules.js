// ES modules: import and export statements, import(), import.meta.url.
//
// The engine compiles, links and runs modules; this finds and reads them.
// A module is known by its address.  Before a module runs, everything it
// imports statically, directly or not, has been read and compiled.
//
// Module scripts come over HTTP like everything else, or from files of this
// machine (file: addresses).  A file may be asked for by the embedder, by a
// script the embedder gave the runtime, by a module that is itself a file,
// and by a blob made in a page that runs modules from files; a module that
// came over the network cannot import a file.
(function (native, internal) {
    'use strict';
    const env = native.environment;
    // The runtime's own requests do not go through whatever the page later assigns to `fetch`.
    const fetch = globalThis.fetch;
    const base = () => internal.location?.href ?? (env.workerScriptUrl || env.url);
    const remote = (address) => /^(https?|blob|data):/i.test(address);

    const read = async (url, mayReadFiles) => {
        if (url.protocol === 'file:') {
            if (!mayReadFiles) throw new TypeError(`Failed to load module script: ${url.href} is a file, and a module from the network cannot import one.`);
            return internal.moduleReadFile(decodeURIComponent(url.pathname));
        }
        const response = await fetch(url.href);
        if (!response.ok) throw new TypeError(`Failed to load module script ${url.href}: HTTP status ${response.status}`);
        return response.text();
    };

    // address -> promise of the addresses it imports statically.  `source`: its text, when that is at hand.
    const compiled = new Map();
    const compile = (url, mayReadFiles, source) => {
        let entry = compiled.get(url.href);
        if (!entry) {
            entry = (source === undefined ? read(url, mayReadFiles) : Promise.resolve(source)).then((text) => {
                const specifiers = internal.moduleCompile(text, url.href);
                const imports = [];
                for (const specifier of specifiers ? specifiers.split('\n') : []) {
                    if (!/^(\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(specifier))
                        throw new TypeError(`Failed to resolve module specifier "${specifier}" in ${url.href}: relative references must start with "/", "./" or "../".`);
                    const target = internal.parseURL(specifier, url.href);
                    if (!target) throw new TypeError(`Failed to resolve module specifier "${specifier}" in ${url.href}.`);
                    internal.moduleResolve(url.href, specifier, target.href);
                    imports.push(target);
                }
                return imports;
            });
            compiled.set(url.href, entry);
            // A script that failed to arrive may be asked for again.
            entry.catch(() => { if (compiled.get(url.href) === entry && !internal.moduleHas(url.href)) compiled.delete(url.href); });
        }
        return entry;
    };

    // The whole graph below `root`, then the module itself.  A module that
    // imports one already on the way does not wait for it twice.
    const run = async (root, mayReadFiles, source) => {
        const seen = new Set();
        const visit = async (url, files, text) => {
            if (seen.has(url.href)) return;
            seen.add(url.href);
            const imports = await compile(url, files, text);
            // What a module may import depends on where it came from itself; a blob has the rights of who made it.
            const next = url.protocol === 'file:' || (url.protocol === 'blob:' && files);
            await Promise.all(imports.map((target) => visit(target, next)));
        };
        await visit(root, mayReadFiles, source);
        // A page that runs modules from files may start workers from files (js/45-worker.js).
        if (root.protocol === 'file:') internal.localModules = true;
        await internal.moduleEvaluate(root.href);
        return internal.moduleNamespace(root.href);
    };

    // The namespace of the module `specifier` as `referrer` means it.
    // `trusted`: the embedder asks, not a script.
    internal.importModule = async (specifier, referrer, trusted = false) => {
        // A script the embedder gave by the path of its file imports relative to that file.
        const path = typeof referrer === 'string' && !internal.parseURL(referrer) && (referrer.startsWith('/') || env.scriptBase)
            ? internal.parseURL(encodeURI(referrer), env.scriptBase || 'file:///') : null;
        const from = typeof referrer !== 'string' ? base() : path ? path.href : internal.parseURL(referrer) ? referrer : base();
        const url = internal.parseURL(String(specifier), from);
        if (!url) throw new TypeError(`Failed to resolve module specifier "${specifier}".`);
        // A referrer that is no address is a script the embedder gave the runtime by name.
        return run(url, trusted || typeof referrer !== 'string' || !remote(referrer));
    };
    // The same for a module whose text is at hand: the blob of a module worker.
    internal.importModuleSource = async (source, address, mayReadFiles) => {
        const url = internal.parseURL(address);
        if (!url) throw new TypeError(`Failed to load module script ${address}.`);
        return run(url, mayReadFiles, source);
    };
    internal.moduleSetImportHook((specifier, referrer) => internal.importModule(specifier, referrer));
})
