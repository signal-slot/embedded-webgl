// ES modules: import and export statements, import(), import.meta.url, and
// the import map.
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

    // The import map (https://html.spec.whatwg.org/#import-maps), which the
    // embedder gives in place of <script type="importmap">.  A mistake in it
    // is reported once, here, and the entry is left out, as in a browser.
    const specialSchemes = ['http:', 'https:', 'ws:', 'wss:', 'ftp:', 'file:'];
    const descending = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
    // "Resolve a URL-like module specifier": only "/", "./", "../" are relative.
    const urlLike = (specifier, baseHref) =>
        (/^\.{0,2}\//.test(specifier) ? internal.parseURL(specifier, baseHref) : internal.parseURL(specifier));
    const importMap = (() => {
        const empty = {imports: [], scopes: []};
        if (!env.importMap) return empty;
        const mapBase = env.importMapBase || env.scriptBase || env.url;
        const warn = (message) => console.warn(`Import map: ${message}`);
        let parsed;
        try { parsed = JSON.parse(env.importMap); } catch (error) { warn(`not JSON: ${error.message}`); return empty; }
        const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
        if (!isMap(parsed)) { warn('the top-level value must be an object'); return empty; }
        // [specifier key, address or null], most specific key first.
        const normalize = (object, what) => {
            if (!isMap(object)) { warn(`${what} must be an object`); return []; }
            const entries = [];
            for (const [key, value] of Object.entries(object)) {
                if (key === '') { warn(`an empty specifier key in ${what}`); continue; }
                const keyUrl = urlLike(key, mapBase);
                let address = typeof value === 'string' ? urlLike(value, mapBase) : null;
                if (!address) warn(`the address of "${key}" in ${what} is not valid`);
                else if (key.endsWith('/') && !address.href.endsWith('/')) {
                    warn(`the address of "${key}" in ${what} must end with "/"`);
                    address = null;
                }
                entries.push([keyUrl ? keyUrl.href : key, address]);
            }
            return entries.sort((a, b) => descending(a[0], b[0]));
        };
        const map = {imports: 'imports' in parsed ? normalize(parsed.imports, '"imports"') : [], scopes: []};
        if ('scopes' in parsed) {
            if (!isMap(parsed.scopes)) warn('"scopes" must be an object');
            else for (const [prefix, imports] of Object.entries(parsed.scopes)) {
                const prefixUrl = internal.parseURL(prefix, mapBase);
                if (!prefixUrl) { warn(`the scope "${prefix}" is not an address`); continue; }
                map.scopes.push([prefixUrl.href, normalize(imports, `the scope "${prefix}"`)]);
            }
            map.scopes.sort((a, b) => descending(a[0], b[0]));
        }
        return map;
    })();
    // "Resolve an imports match": the address for `normalized`, or null when no key matches.
    const importsMatch = (normalized, asUrl, entries) => {
        for (const [key, address] of entries) {
            const whole = key === normalized;
            if (!whole && !(key.endsWith('/') && normalized.startsWith(key) && (!asUrl || specialSchemes.includes(asUrl.protocol))))
                continue;
            if (!address) throw new TypeError(`the import map has no valid address for "${key}"`);
            if (whole) return address;
            const url = internal.parseURL(normalized.slice(key.length), address.href);
            if (!url) throw new TypeError(`"${normalized.slice(key.length)}" is not valid below ${address.href}`);
            if (!url.href.startsWith(address.href)) throw new TypeError(`it leaves ${address.href}, the address of "${key}"`);
            return url;
        }
        return null;
    };
    // "Resolve a module specifier" as the module at `baseHref` means it.  Throws a TypeError.
    const resolve = (specifier, baseHref) => {
        const asUrl = urlLike(specifier, baseHref);
        const normalized = asUrl ? asUrl.href : specifier;
        try {
            for (const [prefix, entries] of importMap.scopes) {
                if (prefix === baseHref || (prefix.endsWith('/') && baseHref.startsWith(prefix))) {
                    const match = importsMatch(normalized, asUrl, entries);
                    if (match) return match;
                }
            }
            const match = importsMatch(normalized, asUrl, importMap.imports);
            if (match) return match;
        } catch (error) {
            throw new TypeError(`Failed to resolve module specifier "${specifier}" in ${baseHref}: ${error.message}.`);
        }
        if (asUrl) return asUrl;
        throw new TypeError(`Failed to resolve module specifier "${specifier}" in ${baseHref}: `
            + 'it is not an address, and no import map gives it one (relative references must start with "/", "./" or "../").');
    };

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
                    const target = resolve(specifier, url.href);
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
        // The embedder names a module by its address, relative or not; a script goes by the rules of `import`.
        const url = trusted ? internal.parseURL(String(specifier), from) : resolve(String(specifier), from);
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
