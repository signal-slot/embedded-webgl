// Headers, Request, Response and fetch().
// Installed in every global scope.
//
// Bodies are whole byte arrays: there are no streams, so Response.body is
// null.  There is no CORS check, no cookie jar and no cache; this is not a
// browser, and the application decides which hosts it talks to.
(function (native, internal) {
    'use strict';
    const {DOMException, Blob, URL} = internal;
    const env = native.environment;
    // What a relative address means: in a window, what the document says (its address, or its <base href>).
    const baseURL = () => internal.baseURL?.() ?? env.url;
    // Where the requests come from: the address of the page.
    const pageURL = () => internal.location?.href ?? env.url;

    // ------------------------------------------------------------ Headers
    const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    const lists = new WeakMap(); // Headers -> [[lowercase name, value]]
    const normalizeValue = (value) => String(value).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
    class Headers {
        constructor(init) {
            lists.set(this, []);
            if (init === undefined || init === null) return;
            if (init instanceof Headers) for (const [k, v] of lists.get(init)) this.append(k, v);
            else if (typeof init[Symbol.iterator] === 'function') {
                for (const pair of init) {
                    const entry = Array.from(pair);
                    if (entry.length !== 2) throw new TypeError("Failed to construct 'Headers': Invalid value");
                    this.append(entry[0], entry[1]);
                }
            } else for (const key of Object.keys(init)) this.append(key, init[key]);
        }
        #name(name) {
            name = String(name);
            if (!TOKEN.test(name)) throw new TypeError(`Invalid header name: '${name}'`);
            return name.toLowerCase();
        }
        append(name, value) {
            value = normalizeValue(value);
            if (/[\0\n\r]/.test(value)) throw new TypeError('Invalid header value');
            lists.get(this).push([this.#name(name), value]);
        }
        set(name, value) {
            name = this.#name(name);
            const list = lists.get(this), i = list.findIndex(([k]) => k === name);
            value = normalizeValue(value);
            if (/[\0\n\r]/.test(value)) throw new TypeError('Invalid header value');
            if (i < 0) { list.push([name, value]); return; }
            list[i][1] = value;
            lists.set(this, list.filter(([k], j) => k !== name || j === i));
        }
        get(name) {
            name = this.#name(name);
            const values = lists.get(this).filter(([k]) => k === name).map(([, v]) => v);
            return values.length ? values.join(', ') : null;
        }
        has(name) { name = this.#name(name); return lists.get(this).some(([k]) => k === name); }
        delete(name) { name = this.#name(name); lists.set(this, lists.get(this).filter(([k]) => k !== name)); }
        // Iteration is sorted by name with equal names combined, as the standard requires.
        #sorted() {
            const names = [...new Set(lists.get(this).map(([k]) => k))].sort();
            return names.map((name) => [name, this.get(name)]);
        }
        forEach(callback, thisArg) { for (const [k, v] of this.#sorted()) callback.call(thisArg, v, k, this); }
        entries() { return this.#sorted()[Symbol.iterator](); }
        keys() { return this.#sorted().map(([k]) => k)[Symbol.iterator](); }
        values() { return this.#sorted().map(([, v]) => v)[Symbol.iterator](); }
        [Symbol.iterator]() { return this.entries(); }
    }

    // --------------------------------------------------------------- body
    const bodies = new WeakMap(); // Request | Response -> {bytes: Uint8Array | null, used}
    // Returns [bytes or null, content type or null].
    const extractBody = (body) => {
        if (body === null || body === undefined) return [null, null];
        if (typeof body === 'string') return [internal.utf8Encode(body), 'text/plain;charset=UTF-8'];
        if (body instanceof Blob) return [internal.blobBytes(body).slice(), body.type || null];
        if (body instanceof ArrayBuffer) return [new Uint8Array(body.slice(0)), null];
        if (ArrayBuffer.isView(body)) return [new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)), null];
        if (body instanceof URLSearchParams) return [internal.utf8Encode(body.toString()), 'application/x-www-form-urlencoded;charset=UTF-8'];
        return [internal.utf8Encode(String(body)), 'text/plain;charset=UTF-8'];
    };
    const consume = (owner) => {
        const body = bodies.get(owner);
        if (body.used) return Promise.reject(new TypeError("Failed to read the body: body stream already read"));
        if (body.bytes !== null) body.used = true;
        return Promise.resolve(body.bytes ?? new Uint8Array(0));
    };
    const bodyMixin = (Class) => {
        Object.defineProperties(Class.prototype, {
            bodyUsed: {get() { return bodies.get(this).used; }, configurable: true, enumerable: true},
            // Streams are not implemented.
            body: {get() { return null; }, configurable: true, enumerable: true},
            arrayBuffer: {value() { return consume(this).then((b) => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.slice().buffer)); }, writable: true, configurable: true},
            bytes: {value() { return consume(this).then((b) => new Uint8Array(b)); }, writable: true, configurable: true},
            text: {value() { return consume(this).then((b) => new TextDecoder().decode(b)); }, writable: true, configurable: true},
            json: {value() { return consume(this).then((b) => JSON.parse(new TextDecoder().decode(b))); }, writable: true, configurable: true},
            blob: {value() { return consume(this).then((b) => new Blob([b], {type: this.headers.get('content-type') ?? ''})); }, writable: true, configurable: true}
        });
    };

    // ------------------------------------------------------------ Request
    const requests = new WeakMap();
    const METHODS = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'];
    class Request {
        constructor(input, init = {}) {
            let state;
            if (input instanceof Request) {
                const other = requests.get(input);
                if (bodies.get(input).used) throw new TypeError("Failed to construct 'Request': Cannot construct a Request with a Request object that has already been used.");
                state = {...other, headers: new Headers(other.headers)};
                bodies.set(this, {bytes: bodies.get(input).bytes, used: false});
            } else {
                const url = internal.parseURL(String(input), baseURL());
                if (!url) throw new TypeError(`Failed to construct 'Request': Failed to parse URL from ${input}`);
                if (url.username || url.password) throw new TypeError(`Failed to construct 'Request': Request cannot be constructed from a URL that includes credentials: ${input}`);
                state = {url: url.href, method: 'GET', headers: new Headers(), signal: null, credentials: 'same-origin', mode: 'cors', cache: 'default',
                    redirect: 'follow', referrer: 'about:client', referrerPolicy: '', integrity: '', keepalive: false};
                bodies.set(this, {bytes: null, used: false});
            }
            if (init.method !== undefined) {
                const method = String(init.method);
                if (!TOKEN.test(method)) throw new TypeError(`Failed to construct 'Request': '${method}' is not a valid HTTP method.`);
                const upper = method.toUpperCase();
                if (['CONNECT', 'TRACE', 'TRACK'].includes(upper)) throw new TypeError(`Failed to construct 'Request': '${method}' HTTP method is unsupported.`);
                state.method = METHODS.includes(upper) ? upper : method;
            }
            if (init.headers !== undefined) state.headers = new Headers(init.headers);
            for (const key of ['credentials', 'mode', 'cache', 'redirect', 'referrerPolicy', 'integrity']) if (init[key] !== undefined) state[key] = String(init[key]);
            if (init.keepalive !== undefined) state.keepalive = !!init.keepalive;
            if (init.referrer !== undefined) {
                const referrer = String(init.referrer);
                if (referrer === '') state.referrer = '';
                else {
                    const parsed = internal.parseURL(referrer, baseURL());
                    if (!parsed) throw new TypeError(`Failed to construct 'Request': Referrer '${referrer}' is not a valid URL.`);
                    state.referrer = parsed.href === 'about:client' ? 'about:client' : parsed.href;
                }
            }
            if (init.signal !== undefined) {
                if (init.signal !== null && !(init.signal instanceof AbortSignal)) throw new TypeError("Failed to construct 'Request': member signal is not of type AbortSignal.");
                state.signal = init.signal;
            }
            if (init.body !== undefined && init.body !== null) {
                if (state.method === 'GET' || state.method === 'HEAD') throw new TypeError("Failed to construct 'Request': Request with GET/HEAD method cannot have body.");
                const [bytes, type] = extractBody(init.body);
                bodies.set(this, {bytes, used: false});
                if (type && !state.headers.has('content-type')) state.headers.set('content-type', type);
            }
            // Every request has a signal; one that follows the given signal, if any.
            state.signal = state.signal ? AbortSignal.any([state.signal]) : new AbortController().signal;
            requests.set(this, state);
        }
        get url() { return requests.get(this).url; }
        get method() { return requests.get(this).method; }
        get headers() { return requests.get(this).headers; }
        get signal() { return requests.get(this).signal; }
        get credentials() { return requests.get(this).credentials; }
        get mode() { return requests.get(this).mode; }
        get cache() { return requests.get(this).cache; }
        get redirect() { return requests.get(this).redirect; }
        get referrer() { return requests.get(this).referrer; }
        get referrerPolicy() { return requests.get(this).referrerPolicy; }
        get integrity() { return requests.get(this).integrity; }
        get keepalive() { return requests.get(this).keepalive; }
        get destination() { return ''; }
        clone() { return new Request(this); }
    }
    bodyMixin(Request);

    // ----------------------------------------------------------- Response
    const responses = new WeakMap();
    const NULL_BODY = [101, 103, 204, 205, 304];
    class Response {
        constructor(body = null, init = {}) {
            const status = init.status === undefined ? 200 : Number(init.status);
            if (!Number.isInteger(status) || status < 200 || status > 599) throw new RangeError(`Failed to construct 'Response': The status provided (${init.status}) is outside the range [200, 599].`);
            const headers = new Headers(init.headers);
            const [bytes, type] = extractBody(body);
            if (bytes !== null && NULL_BODY.includes(status)) throw new TypeError("Failed to construct 'Response': Response with null body status cannot have body");
            if (type && !headers.has('content-type')) headers.set('content-type', type);
            responses.set(this, {status, statusText: init.statusText === undefined ? '' : String(init.statusText), headers, url: '', redirected: false, type: 'default'});
            bodies.set(this, {bytes, used: false});
        }
        static error() {
            const response = new Response(null, {status: 200});
            Object.assign(responses.get(response), {status: 0, type: 'error'});
            return response;
        }
        static json(data, init = {}) {
            const headers = new Headers(init.headers);
            if (!headers.has('content-type')) headers.set('content-type', 'application/json');
            return new Response(JSON.stringify(data), {...init, headers});
        }
        get status() { return responses.get(this).status; }
        get ok() { const s = responses.get(this).status; return s >= 200 && s <= 299; }
        get statusText() { return responses.get(this).statusText; }
        get headers() { return responses.get(this).headers; }
        get url() { return responses.get(this).url; }
        get redirected() { return responses.get(this).redirected; }
        get type() { return responses.get(this).type; }
        clone() {
            if (bodies.get(this).used) throw new TypeError("Failed to execute 'clone' on 'Response': Response body is already used");
            const copy = new Response(null, {status: 200});
            responses.set(copy, {...responses.get(this), headers: new Headers(responses.get(this).headers)});
            bodies.set(copy, {bytes: bodies.get(this).bytes, used: false});
            return copy;
        }
    }
    bodyMixin(Response);
    const makeResponse = (status, statusText, url, redirected, headers, bytes) => {
        const response = new Response(null, {status: 200});
        responses.set(response, {status, statusText, headers, url, redirected, type: 'basic'});
        bodies.set(response, {bytes: NULL_BODY.includes(status) ? null : bytes, used: false});
        return response;
    };

    // -------------------------------------------------------------- fetch
    // The Referer for a request, under the default policy (strict-origin-when-cross-origin)
    // or the request's own.  Mapbox's servers check it against a token's URL restrictions.
    const refererFor = (state, target) => {
        const policy = state.referrerPolicy || 'strict-origin-when-cross-origin';
        if (policy === 'no-referrer' || state.referrer === '') return null;
        const source = internal.parseURL(state.referrer === 'about:client' ? pageURL() : state.referrer);
        if (!source || !/^https?:$/.test(source.protocol)) return null;
        const full = `${source.origin}${source.pathname}${source.search}`, origin = `${source.origin}/`;
        const sameOrigin = source.origin === target.origin, downgrade = source.protocol === 'https:' && target.protocol === 'http:';
        switch (policy) {
        case 'unsafe-url': return full;
        case 'origin': return origin;
        case 'same-origin': return sameOrigin ? full : null;
        case 'origin-when-cross-origin': return sameOrigin ? full : origin;
        case 'strict-origin': return downgrade ? null : origin;
        case 'no-referrer-when-downgrade': return downgrade ? null : full;
        default: return sameOrigin ? full : downgrade ? null : origin;
        }
    };
    const pageOrigin = () => internal.parseURL(pageURL())?.origin ?? 'null';

    const dataResponse = (url) => {
        const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(url.href.replace(/#.*$/, ''));
        if (!m) throw new TypeError('Failed to fetch');
        const bytes = m[2] ? Uint8Array.from(atob(decodeURIComponent(m[3])), (c) => c.charCodeAt(0)) : internal.utf8Encode(decodeURIComponent(m[3]));
        return makeResponse(200, 'OK', url.href, false, new Headers({'content-type': m[1] || 'text/plain;charset=US-ASCII'}), bytes);
    };

    const fetch = (input, init) => new Promise((resolve, reject) => {
        const request = new Request(input, init);
        const state = requests.get(request);
        const signal = state.signal;
        if (signal.aborted) { reject(signal.reason); return; }
        const url = internal.parseURL(state.url);

        if (url.protocol === 'blob:') {
            const blob = internal.resolveObjectURL(url.href);
            if (!blob || state.method !== 'GET') { reject(new TypeError('Failed to fetch')); return; }
            const bytes = new Uint8Array(blob.bytes);
            resolve(makeResponse(200, 'OK', url.href, false, new Headers({'content-type': blob.type, 'content-length': String(bytes.length)}), bytes));
            return;
        }
        if (url.protocol === 'data:') {
            try { resolve(dataResponse(url)); } catch (error) { reject(error); }
            return;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            reject(new TypeError(`Failed to fetch: URL scheme "${url.protocol.slice(0, -1)}" is not supported.`));
            return;
        }
        if (!internal.httpSend) { reject(new TypeError('Failed to fetch: this runtime was started without a network.')); return; }

        const headers = new Headers(state.headers);
        if (!headers.has('accept')) headers.set('accept', '*/*');
        if (!headers.has('user-agent')) headers.set('user-agent', env.userAgent);
        const referer = refererFor(state, url);
        if (referer) headers.set('referer', referer);
        if (url.origin !== pageOrigin()) headers.set('origin', pageOrigin());
        const body = bodies.get(request);
        if (body.bytes !== null) body.used = true;

        let settled = false;
        const id = internal.httpSend(state.method, `${url.origin}${url.pathname}${url.search}`, [...headers].map(([k, v]) => `${k}:${v}`).join('\n'), body.bytes,
            (error, aborted, status, statusText, finalUrl, redirected, headerText, buffer) => {
                settled = true;
                signal.removeEventListener('abort', onAbort);
                if (error !== null) {
                    reject(aborted ? signal.reason ?? new DOMException('The user aborted a request.', 'AbortError') : new TypeError(`Failed to fetch: ${error}`));
                    return;
                }
                const responseHeaders = new Headers();
                for (const line of headerText.split('\n')) {
                    const i = line.indexOf(':');
                    if (i > 0) { try { responseHeaders.append(line.slice(0, i), line.slice(i + 1)); } catch (e) { /* skip a malformed header */ } }
                }
                // The platform has already decoded the content encoding.
                resolve(makeResponse(status, statusText, finalUrl, redirected, responseHeaders, new Uint8Array(buffer)));
            });
        const onAbort = () => {
            if (settled) return;
            settled = true;
            internal.httpAbort(id);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, {once: true});
    });

    // V8 compiles from a stream only when the embedder feeds it one.  Until the
    // runtime does, these take the whole response.
    if (typeof WebAssembly === 'object') {
        const bytesOf = async (source) => {
            const response = await source;
            if (!(response instanceof Response)) throw new TypeError('WebAssembly: Argument 0 must be a Response or a Promise of one');
            if (!response.ok) throw new TypeError(`WebAssembly: HTTP status code is not ok (${response.status})`);
            return response.arrayBuffer();
        };
        WebAssembly.instantiateStreaming = async (source, imports) => WebAssembly.instantiate(await bytesOf(source), imports);
        WebAssembly.compileStreaming = async (source) => WebAssembly.compile(await bytesOf(source));
    }

    Object.assign(globalThis, {Headers, Request, Response, fetch});
    Object.assign(internal, {Headers, Request, Response});
})
