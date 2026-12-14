// Loading a page from its HTML document, as a browser's navigation does for
// the parts this runtime has (Host::loadPage), and running <script> elements
// (https://html.spec.whatwg.org/multipage/scripting.html and "The end" of
// parsing.html).
//
// The document is read whole, decoded, and parsed (js/32-html-parser.js).
// The parser stops at each </script>, and the script is prepared here:
//  - a classic script without src runs at once;
//  - a classic script with src stops the parser until it has arrived and run;
//  - with `defer`, and every module script, it runs after the document is
//    parsed, in the order of the document;
//  - with `async` it runs when it has arrived;
//  - <script type="importmap"> adds to the import map (js/28-modules.js);
//  - `nomodule` scripts and scripts of other types do not run.
// A script element that a script puts into the document runs the same way,
// with or without a page.
//
// Then: readyState 'interactive', the deferred scripts, DOMContentLoaded,
// the scripts and images that are still on their way, readyState 'complete',
// and the `load` event of the window.
//
// What is not done is listed in docs/compatibility.md: document.write(), the
// `integrity` and `crossorigin` attributes, style sheets, <iframe>, forms,
// history, and a new global object for a new page.
// Installed in windows.
(function (native, internal) {
    'use strict';
    const {Event, HTMLScriptElement, document} = internal;
    // The runtime's own requests and timers do not go through what the page later assigns to these names.
    const {fetch, setTimeout, TextDecoder} = globalThis;
    const state = internal.documentState(document);
    // The rest of what runs now, and the microtasks it left, come first: a new task.
    const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

    // ------------------------------------------------------------ encoding
    // The encodings this runtime decodes, by the labels of the Encoding standard.
    const encodings = {
        'UTF-8': ['utf-8', 'utf8', 'unicode-1-1-utf-8', 'unicode11utf8', 'unicode20utf8', 'x-unicode20utf8'],
        'UTF-16LE': ['utf-16le', 'utf-16', 'ucs-2', 'unicode', 'csunicode', 'iso-10646-ucs-2', 'unicodefeff'],
        'UTF-16BE': ['utf-16be', 'unicodefffe'],
        'windows-1252': ['windows-1252', 'iso-8859-1', 'iso8859-1', 'iso88591', 'iso_8859-1', 'iso_8859-1:1987', 'latin1', 'l1', 'us-ascii', 'ascii',
            'ansi_x3.4-1968', 'cp1252', 'cp819', 'ibm819', 'iso-ir-100', 'csisolatin1', 'x-cp1252'],
    };
    const encodingOf = (label) => {
        const wanted = String(label).trim().toLowerCase();
        return Object.keys(encodings).find((name) => encodings[name].includes(wanted)) ?? null;
    };
    const bomOf = (bytes) => (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 'UTF-8'
        : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'UTF-16BE' : bytes[0] === 0xFF && bytes[1] === 0xFE ? 'UTF-16LE' : null);
    const charsetOf = (contentType) => /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(contentType ?? '')?.[1] ?? null;
    // The characters of windows-1252 for the bytes 0x80 to 0x9F; the other bytes are their own code points.
    const windows1252 = [0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
        0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178];
    const decode = (bytes, encoding) => {
        if (encoding === 'UTF-8') return new TextDecoder('utf-8').decode(bytes);
        if (encoding === 'UTF-16LE') return new TextDecoder('utf-16le').decode(bytes);
        let text = '';
        if (encoding === 'UTF-16BE') {
            const from = bytes[0] === 0xFE && bytes[1] === 0xFF ? 2 : 0;
            for (let i = from; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes[i] << 8 | bytes[i + 1]);
            return text;
        }
        for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i] >= 0x80 && bytes[i] <= 0x9F ? windows1252[bytes[i] - 0x80] : bytes[i]);
        return text;
    };
    // What a <meta> in the first 1024 bytes says ("prescan a byte stream to determine its encoding").
    const metaCharset = (bytes) => {
        const head = decode(bytes.subarray(0, 1024), 'windows-1252').replace(/<!--[\s\S]*?-->/g, '');
        for (const [, attributes] of head.matchAll(/<meta(?=[\s/])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
            const values = {};
            for (const [, name, a, b, c] of attributes.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
                values[name.toLowerCase()] ??= a ?? b ?? c ?? '';
            }
            const label = values.charset ?? (/^content-type$/i.test(values['http-equiv'] ?? '') ? charsetOf(`;${values.content ?? ''}`) : null);
            if (label) return label;
        }
        return null;
    };
    // The text of the document and the name of its encoding: a byte order
    // mark decides, then the Content-Type of the response, then a <meta> of
    // the document; without any of them the document is UTF-8.
    const decodeDocument = (bytes, contentType) => {
        let encoding = bomOf(bytes);
        if (!encoding) {
            const fromMeta = !charsetOf(contentType);
            const label = charsetOf(contentType) ?? metaCharset(bytes);
            encoding = label ? encodingOf(label) : 'UTF-8';
            // A <meta> cannot be right about UTF-16: it was read as bytes of one each.
            if (fromMeta && encoding?.startsWith('UTF-16')) encoding = 'UTF-8';
            if (!encoding) {
                console.warn(`The document's encoding, ${label}, is not one this runtime decodes (UTF-8, UTF-16, windows-1252): it is read as UTF-8.`);
                encoding = 'UTF-8';
            }
        }
        return {text: decode(bytes, encoding), encoding};
    };

    // ------------------------------------------------------------- reading
    // The bytes at `url`: {bytes, contentType, url}, the last after redirects.
    // A file is read only for who may read files: the embedder, and a document that is itself a file.
    const read = async (url, mayReadFiles) => {
        if (url.protocol === 'file:') {
            if (!mayReadFiles) throw new TypeError('a page from the network cannot read a file of this machine');
            return {bytes: new Uint8Array(internal.pageReadFile(decodeURIComponent(url.pathname))), contentType: null, url: url.href};
        }
        const response = await fetch(url.href);
        if (!response.ok) throw new TypeError(`HTTP status ${response.status}`);
        return {bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get('content-type'), url: response.url || url.href};
    };
    const mayReadFiles = () => internal.location.protocol === 'file:';

    // --------------------------------------------------- the `load` event
    // What the `load` event of the window waits for: scripts and images on their way.
    let delaying = 0;
    let delayChanged = null; // resolves the wait for the next thing to arrive
    const delayLoad = (promise) => {
        delaying++;
        const arrived = () => { delaying--; delayChanged?.(); };
        promise.then(arrived, arrived);
    };
    internal.delayLoadEvent = delayLoad;
    const nothingDelays = async () => {
        while (delaying) await new Promise((resolve) => { delayChanged = resolve; });
        delayChanged = null;
    };

    // ------------------------------------------------------------- scripts
    const javascriptTypes = ['application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
        'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3',
        'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript'];
    // 'classic', 'module' or 'importmap'; null for a block of data, which is not run.
    const kindOf = (element) => {
        const type = element.getAttribute('type'), language = element.getAttribute('language');
        let name;
        if (type === '' || (type === null && !language)) name = 'text/javascript';
        else name = (type !== null ? type.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '') : `text/${language}`).toLowerCase();
        return javascriptTypes.includes(name) ? 'classic' : name === 'module' || name === 'importmap' ? name : null;
    };

    // The address of the document names the scripts written in it; what a
    // relative address means in them is the document's base (js/28-modules.js).
    internal.scriptBases = new Map();
    const inDocument = () => {
        const name = document.URL, base = document.baseURI;
        if (base !== name) internal.scriptBases.set(name, base);
        else internal.scriptBases.delete(name);
        return {name, base};
    };

    // A script did not arrive: its element gets an `error` event, and the
    // embedder hears of it.  The window gets no event, as in a browser.
    const failed = (element, what, error) => {
        internal.dispatch(element, new Event('error'), true);
        internal.pageFailed(`Failed to load the script ${what}: ${error?.message ?? error}`);
    };

    // "Execute the script element".  `result`: {source, name, line} of a
    // classic script, {evaluate} of a module, or {error, what} when it did not arrive.
    const execute = (element, kind, result, external) => {
        if (result.error !== undefined && (kind === 'classic' || internal.moduleNotLoaded(result.error))) {
            failed(element, result.what, result.error);
            return;
        }
        if (kind === 'classic') {
            const before = state.currentScript;
            state.currentScript = element;
            try { internal.pageEvaluate(result.source, result.name, result.line); } finally { state.currentScript = before; }
        } else if (result.error !== undefined) {
            // The module arrived, but it or one it imports is wrong.
            internal.reportError(result.error);
        } else {
            // document.currentScript is null while a module runs.  The module
            // may go on after an `await`: the next script does not wait for that.
            const before = state.currentScript;
            state.currentScript = null;
            try { Promise.resolve(result.evaluate()).catch((error) => internal.reportError(error)); } catch (error) { internal.reportError(error); } finally { state.currentScript = before; }
        }
        if (external) internal.dispatch(element, new Event('load'), true);
    };

    // The text of a classic script at `url`.
    const readClassic = async (url) => {
        const {bytes, contentType, url: address} = await read(url, mayReadFiles());
        // A byte order mark decides, then the Content-Type, then the encoding of the document.
        const encoding = bomOf(bytes) ?? encodingOf(charsetOf(contentType) ?? '') ?? state.encoding;
        return {source: decode(bytes, encoding), name: address, line: 0};
    };

    let inOrder = Promise.resolve(); // the end of the last script that runs in the order of its insertion
    // "Prepare the script element".  Returns a promise when the parser has
    // to wait: it resolves when the script has run.  Returns true when the
    // script ran at once, false when it will run later or never.
    const prepare = (element, fromParser) => {
        const script = internal.scriptState(element);
        if (script.started) return false;
        // A script of the parser that cannot run now is from here on like one a script made:
        // it runs when it gets content, or a type that is one.
        script.parserInserted = false;
        const hasSrc = element.hasAttribute('src'), text = element.text;
        if (!hasSrc && text === '') return false;
        if (!element.isConnected || element.getRootNode() !== document) return false;
        const kind = kindOf(element);
        if (!kind) return false;
        script.parserInserted = fromParser;
        script.started = true;
        if (kind === 'classic') {
            if (element.hasAttribute('nomodule')) return false;
            // <script for=window event=onload> is the only pair that runs.
            if (element.hasAttribute('for') && element.hasAttribute('event')) {
                const strip = (value) => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase();
                const event = strip(element.getAttribute('event'));
                if (strip(element.getAttribute('for')) !== 'window' || (event !== 'onload' && event !== 'onload()')) return false;
            }
        }
        const {name, base} = inDocument();

        if (kind === 'importmap') {
            // An import map is written in the document; one with src is an error.
            if (hasSrc) { nextTask().then(() => failed(element, element.getAttribute('src'), 'an import map cannot have a src attribute')); return false; }
            try { internal.addImportMap(text, base); } catch (error) { internal.reportError(error); }
            return true;
        }
        if (kind === 'classic' && !hasSrc) {
            execute(element, kind, {source: text, name, line: script.line ?? 0}, false);
            return true;
        }

        // What follows arrives later: {source, ...}, {evaluate} or {error, what}.
        let ready;
        if (hasSrc) {
            const src = element.getAttribute('src');
            const url = src === '' ? null : internal.parseURL(src, base);
            if (!url) ready = Promise.resolve({error: 'the address is not valid', what: src});
            else {
                ready = (kind === 'classic' ? readClassic(url) : internal.loadModule(url, mayReadFiles()).then((evaluate) => ({evaluate})))
                    .catch((error) => ({error, what: url.href}));
            }
        } else {
            ready = internal.loadInlineModule(text, name, script.line ?? 0, base, mayReadFiles()).then((evaluate) => ({evaluate}), (error) => ({error, what: name}));
        }
        const run = (result) => execute(element, kind, result, hasSrc);
        let done; // resolves when the script has run
        const isAsync = element.hasAttribute('async') || script.forceAsync;
        const parserWaits = !isAsync && fromParser && kind === 'classic' && !element.hasAttribute('defer');
        if (isAsync || parserWaits) {
            // When it has arrived.
            done = ready.then(run);
        } else if (!fromParser) {
            // Put into the document by a script, with async set to false: in the order of the insertions.
            done = inOrder = Promise.all([ready, inOrder]).then(([result]) => run(result));
        } else {
            // With `defer`, and every module: when the document is parsed, in its order.
            done = new Promise((resolve) => { deferred.push(() => ready.then(run).then(resolve)); });
        }
        delayLoad(done);
        return parserWaits ? done : false;
    };
    // The scripts that run when the document is parsed, in the order of the
    // document: each entry runs one and gives the promise of its end.
    const deferred = [];

    // A script element that a script puts into the document.
    const prepareTree = (node) => {
        if (!internal.scriptElements) return; // no script element exists: nothing to look for
        const scripts = node instanceof HTMLScriptElement ? [node] : node.querySelectorAll('script');
        for (const element of scripts) {
            if (element instanceof HTMLScriptElement && !internal.scriptState(element).parserInserted) prepare(element, false);
        }
    };
    internal.nodeInserted = prepareTree;
    // A script that is in the document gets its src.
    internal.onAttribute('script', 'src', (element) => { if (!internal.scriptState(element).parserInserted) prepare(element, false); });

    // ---------------------------------------------------------------- page
    const setReadyState = (value) => {
        state.readyState = value;
        internal.dispatch(document, new Event('readystatechange'), true);
    };

    let loaded = false;
    internal.loadPage = async (address) => {
        if (loaded) throw new Error('This window has loaded a page already. Another page needs another window: make a new view.');
        // The embedder may give an address relative to where its scripts are (Environment::scriptBase).
        const url = internal.parseURL(String(address), native.environment.scriptBase || undefined);
        if (!url || !/^(https?|file|data):$/.test(url.protocol)) {
            throw new TypeError(`Failed to load the page '${address}': a page has an http:, https:, file: or data: address.`);
        }
        let resource;
        try { resource = await read(url, true); } catch (error) { throw new Error(`Failed to load the page ${url.href}: ${error.message}`); }
        if (loaded) throw new Error('This window has loaded a page already. Another page needs another window: make a new view.');
        loaded = true;

        // The address after redirects.  The fragment is not sent to a server: it is the one that was asked for.
        const final = internal.parseURL(resource.url) ?? url;
        if (!final.hash) final.hash = url.hash;
        internal.setPageUrl(final.href);
        const {text, encoding} = decodeDocument(resource.bytes, resource.contentType);
        state.encoding = encoding;

        // The window's document becomes the new one: empty, and loading.
        for (const child of document.childNodes) document.removeChild(child);
        document.activeElement = null;
        state.readyState = 'loading';
        const parser = internal.html.documentParser(document, text);
        for (let script; (script = parser.run());) {
            const ran = prepare(script, true);
            if (ran === false) continue;
            // A classic script with src stops the parser until it has arrived and run.
            if (ran !== true) await ran;
            // What the script left to do comes before the rest of the document.
            await nextTask();
        }

        // "The end".
        setReadyState('interactive');
        for (const run of deferred.splice(0)) {
            await nextTask();
            await run();
        }
        await nextTask();
        internal.dispatch(document, new Event('DOMContentLoaded', {bubbles: true}), true);
        await nothingDelays();
        await nextTask();
        setReadyState('complete');
        internal.dispatch(globalThis, new Event('load'), true);
        const shown = new Event('pageshow');
        Object.defineProperty(shown, 'persisted', {value: false, enumerable: true});
        internal.dispatch(globalThis, shown, true);
    };
})
