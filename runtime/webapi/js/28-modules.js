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
    // What a relative address means: in a window, what the document says (js/30-dom.js).
    const base = () => internal.baseURL?.() ?? (env.workerScriptUrl || env.url);
    const remote = (address) => /^(https?|blob|data):/i.test(address);

    // The import map (https://html.spec.whatwg.org/#import-maps): what the
    // embedder gives (Environment::importMap), and then each
    // <script type="importmap"> of the document, merged as the standard says.
    // A mistake in a map is reported once, here, and the entry is left out, as in a browser.
    const specialSchemes = ['http:', 'https:', 'ws:', 'wss:', 'ftp:', 'file:'];
    const descending = (a, b) => (a < b ? 1 : a > b ? -1 : 0);
    // "Resolve a URL-like module specifier": only "/", "./", "../" are relative.
    const urlLike = (specifier, baseHref) =>
        (/^\.{0,2}\//.test(specifier) ? internal.parseURL(specifier, baseHref) : internal.parseURL(specifier));
    // "Parse an import map string".  Throws a TypeError or a SyntaxError when the text is no import map at all.
    const parseImportMap = (text, mapBase) => {
        const warn = (message) => console.warn(`Import map: ${message}`);
        const parsed = JSON.parse(text);
        const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
        if (!isMap(parsed)) throw new TypeError('the top-level value of an import map must be an object');
        // [specifier key, address or null], most specific key first.
        const normalize = (object, what) => {
            if (!isMap(object)) throw new TypeError(`${what} of an import map must be an object`);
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
            if (!isMap(parsed.scopes)) throw new TypeError('"scopes" of an import map must be an object');
            for (const [prefix, imports] of Object.entries(parsed.scopes)) {
                const prefixUrl = internal.parseURL(prefix, mapBase);
                if (!prefixUrl) { warn(`the scope "${prefix}" is not an address`); continue; }
                map.scopes.push([prefixUrl.href, normalize(imports, `the scope "${prefix}"`)]);
            }
            map.scopes.sort((a, b) => descending(a[0], b[0]));
        }
        return map;
    };
    const importMap = {imports: [], scopes: []};
    // What has been resolved so far: [the address of the module that asked, the specifier, whether it is an address].
    // A map that comes later must not change what these mean.
    const resolvedSet = [], resolvedKeys = new Set();
    // "Merge existing and new import maps": an entry that is there stays, and
    // so does the meaning of every specifier that a module has already used.
    const mergeImportMap = (added) => {
        const ignored = (key) => console.warn(`Import map: the rule for "${key}" is ignored: it is already defined, or already in use.`);
        const used = (key, [, specifier, isUrl]) => specifier === key || (key.endsWith('/') && specifier.startsWith(key) && isUrl !== false);
        for (const [prefix, entries] of added.scopes) {
            const inScope = resolvedSet.filter(([from]) => from === prefix || (prefix.endsWith('/') && from.startsWith(prefix)));
            const kept = entries.filter(([key]) => { const drop = inScope.some((r) => used(key, r)); if (drop) ignored(key); return !drop; });
            let scope = importMap.scopes.find(([existing]) => existing === prefix);
            if (!scope) importMap.scopes.push(scope = [prefix, []]);
            for (const entry of kept) {
                if (scope[1].some(([key]) => key === entry[0])) ignored(entry[0]);
                else scope[1].push(entry);
            }
            scope[1].sort((a, b) => descending(a[0], b[0]));
        }
        importMap.scopes.sort((a, b) => descending(a[0], b[0]));
        for (const entry of added.imports) {
            if (importMap.imports.some(([key]) => key === entry[0]) || resolvedSet.some((r) => used(entry[0], r))) ignored(entry[0]);
            else importMap.imports.push(entry);
        }
        importMap.imports.sort((a, b) => descending(a[0], b[0]));
    };
    // Adds an import map to the page's.  Throws when `text` is no import map.
    internal.addImportMap = (text, mapBase) => mergeImportMap(parseImportMap(text, mapBase));
    if (env.importMap) {
        try { internal.addImportMap(env.importMap, env.importMapBase || env.scriptBase || env.url); } catch (error) { console.warn(`Import map: ${error.message}`); }
    }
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
        const found = (url) => {
            // Only a page takes import maps after its start; only there this is looked at.
            const key = `${baseHref}\n${normalized}`;
            if (internal.document && !resolvedKeys.has(key)) {
                resolvedKeys.add(key);
                resolvedSet.push([baseHref, normalized, !asUrl ? null : specialSchemes.includes(asUrl.protocol)]);
            }
            return url;
        };
        try {
            for (const [prefix, entries] of importMap.scopes) {
                if (prefix === baseHref || (prefix.endsWith('/') && baseHref.startsWith(prefix))) {
                    const match = importsMatch(normalized, asUrl, entries);
                    if (match) return found(match);
                }
            }
            const match = importsMatch(normalized, asUrl, importMap.imports);
            if (match) return found(match);
        } catch (error) {
            throw new TypeError(`Failed to resolve module specifier "${specifier}" in ${baseHref}: ${error.message}.`);
        }
        if (asUrl) return found(asUrl);
        throw new TypeError(`Failed to resolve module specifier "${specifier}" in ${baseHref}: `
            + 'it is not an address, and no import map gives it one (relative references must start with "/", "./" or "../").');
    };

    // The errors of module scripts that did not arrive.  A script that arrived and is wrong fails in another way:
    // the element of a page's script gets an `error` event only for the first kind (js/43-page.js).
    const notLoaded = new WeakSet();
    internal.moduleNotLoaded = (error) => notLoaded.has(error);
    const read = async (url, mayReadFiles) => {
        try {
            if (url.protocol === 'file:') {
                if (!mayReadFiles) throw new TypeError(`Failed to load module script: ${url.href} is a file, and a module from the network cannot import one.`);
                return internal.moduleReadFile(decodeURIComponent(url.pathname));
            }
            const response = await fetch(url.href);
            if (!response.ok) throw new TypeError(`Failed to load module script ${url.href}: HTTP status ${response.status}`);
            return await response.text();
        } catch (error) {
            if (error !== null && typeof error === 'object') notLoaded.add(error);
            throw error;
        }
    };

    // address -> promise of the addresses it imports statically.  `source`: its text, when that is at hand.
    // `inlineOf`: {name, line, metaUrl} of a module written in a document (Engine::InlineModule).
    const compiled = new Map();
    const compile = (url, mayReadFiles, source, inlineOf) => {
        let entry = compiled.get(url.href);
        if (!entry) {
            entry = (source === undefined ? read(url, mayReadFiles) : Promise.resolve(source)).then((text) => {
                const specifiers = inlineOf ? internal.moduleCompile(text, url.href, inlineOf.name, inlineOf.line, inlineOf.metaUrl)
                    : internal.moduleCompile(text, url.href);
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

    // Reads and compiles the whole graph below `root`.  A module that
    // imports one already on the way does not wait for it twice.  Gives the
    // function that runs the module: it returns the promise of the engine,
    // which settles when the module has run.
    const load = async (root, mayReadFiles, source, inlineOf) => {
        const seen = new Set();
        const visit = async (url, files, text) => {
            if (seen.has(url.href)) return;
            seen.add(url.href);
            const imports = await compile(url, files, text, url === root ? inlineOf : undefined);
            // What a module may import depends on where it came from itself; a blob has the rights of who made it.
            const next = url.protocol === 'file:' || (url.protocol === 'blob:' && files);
            await Promise.all(imports.map((target) => visit(target, next)));
        };
        await visit(root, mayReadFiles, source);
        // A page that runs modules from files may start workers from files (js/45-worker.js).
        if (root.protocol === 'file:') internal.localModules = true;
        return () => internal.moduleEvaluate(root.href);
    };
    const run = async (root, mayReadFiles, source) => {
        await (await load(root, mayReadFiles, source))();
        return internal.moduleNamespace(root.href);
    };

    // The namespace of the module `specifier` as `referrer` means it.
    // `trusted`: the embedder asks, not a script.
    internal.importModule = async (specifier, referrer, trusted = false) => {
        // A script the embedder gave by the path of its file imports relative to that file.
        const path = typeof referrer === 'string' && !internal.parseURL(referrer) && (referrer.startsWith('/') || env.scriptBase)
            ? internal.parseURL(encodeURI(referrer), env.scriptBase || 'file:///') : null;
        // A script inside a document is named by the document; its relative addresses go by the document's base.
        const inDocument = typeof referrer === 'string' ? internal.scriptBases?.get(referrer) : undefined;
        const from = inDocument ?? (typeof referrer !== 'string' ? base() : path ? path.href : internal.parseURL(referrer) ? referrer : base());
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
    // For the module scripts of a document (js/43-page.js), which are read
    // when the parser meets them and run later: the promise of the function that runs the module.
    internal.loadModule = (url, mayReadFiles) => load(url, mayReadFiles);
    // The same for a module written in the document: <script type="module"> without src.
    // `name` and `line` say where in the document it is; `baseHref` is the document's base address.
    let inlineModules = 0;
    internal.loadInlineModule = async (source, name, line, baseHref, mayReadFiles) => {
        // An address of its own, so that the engine can tell it from the others; relative imports still go by the base.
        const url = internal.parseURL(`${baseHref.replace(/#.*$/s, '')}#ewgl-inline-module-${++inlineModules}`);
        if (!url) throw new TypeError(`Failed to load the module script in ${name}.`);
        return load(url, mayReadFiles, source, {name, line, metaUrl: baseHref});
    };
    internal.moduleSetImportHook((specifier, referrer) => internal.importModule(specifier, referrer));
})
