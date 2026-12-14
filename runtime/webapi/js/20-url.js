// URL, URLSearchParams, Blob, object URLs, atob and btoa.
// Installed in every global scope.
(function (native, internal) {
    'use strict';

    const special = {'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443, 'ftp:': 21, 'file:': null};
    // Percent-encodes C0 controls, space, non-ASCII and the characters of `set`.  Existing %XX sequences are kept.
    const encodeSet = (set) => (text) => {
        let out = '';
        for (const ch of text) {
            const c = ch.codePointAt(0);
            out += c <= 0x20 || c >= 0x7f || set.includes(ch) ? pct(ch) : ch;
        }
        return out;
    };
    const pct = (c) => Array.from(new TextEncoderLite().encode(c), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
    class TextEncoderLite {
        encode(s) {
            const out = [];
            for (const ch of s) {
                const c = ch.codePointAt(0);
                if (c < 0x80) out.push(c);
                else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
                else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
                else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
            }
            return Uint8Array.from(out);
        }
    }
    internal.utf8Encode = (s) => new Uint8Array(internal.utf8EncodeNative(String(s)));
    class TextEncoder {
        get encoding() { return 'utf-8'; }
        encode(input = '') { return internal.utf8Encode(input); }
        encodeInto(source, destination) {
            if (!(destination instanceof Uint8Array)) throw new TypeError("Failed to execute 'encodeInto' on 'TextEncoder': parameter 2 is not of type 'Uint8Array'.");
            // Whole characters only, as many as fit.
            let read = 0, written = 0;
            for (const ch of String(source)) {
                const bytes = internal.utf8Encode(ch);
                if (written + bytes.length > destination.length) break;
                destination.set(bytes, written);
                written += bytes.length;
                read += ch.length;
            }
            return {read, written};
        }
    }
    const encodeFragment = encodeSet('"<>`'), encodeQuery = encodeSet('"#<>\''), encodePath = encodeSet('"#<>?`{}'),
        encodeUserinfo = encodeSet('"#<>?`{}/:;=@[\\]^|');

    const normalizePath = (segments) => {
        const out = [];
        for (const s of segments) {
            const lower = s.toLowerCase();
            if (s === '..' || lower === '%2e%2e' || lower === '.%2e' || lower === '%2e.') out.pop();
            else if (s !== '.' && lower !== '%2e') out.push(s);
        }
        return out;
    };

    // Parses `input` against the record `base` (or null).  Returns a record or null.
    // Special schemes follow the URL Standard for the inputs a map application
    // produces; IDNA host processing and IPv6 normalisation are not implemented.
    const parse = (input, base) => {
        input = String(input).replace(/^[\u0000- ]+|[\u0000- ]+$/g, '').replace(/[\t\n\r]/g, '');
        const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(input);
        let scheme = m ? `${m[1].toLowerCase()}:` : null;
        let rest = m ? input.slice(m[0].length) : input;
        if (!scheme && !base) return null;
        const url = {scheme: '', username: '', password: '', host: null, port: '', path: [], opaque: null, query: null, fragment: null};

        const hash = rest.indexOf('#');
        if (hash >= 0) { url.fragment = encodeFragment(rest.slice(hash + 1)); rest = rest.slice(0, hash); }

        if (scheme && !(scheme in special)) {
            // blob:, data:, mapbox:, about: and other schemes.
            url.scheme = scheme;
            const q = rest.indexOf('?');
            if (q >= 0) { url.query = encodeQuery(rest.slice(q + 1)); rest = rest.slice(0, q); }
            if (rest.startsWith('//')) {
                const end = rest.indexOf('/', 2);
                url.host = (end < 0 ? rest.slice(2) : rest.slice(2, end));
                url.path = end < 0 ? [] : rest.slice(end + 1).split('/').map(encodePath);
                url.hasPath = end >= 0;
            } else {
                url.opaque = rest;
            }
            return url;
        }

        const q = rest.indexOf('?');
        let query = null;
        if (q >= 0) { query = encodeQuery(rest.slice(q + 1)); rest = rest.slice(0, q); }
        rest = rest.replace(/\\/g, '/');

        if (!scheme || (base && scheme === base.scheme && !rest.startsWith('/') && base.opaque === null)) {
            // Relative reference.
            if (!base || base.opaque !== null) return null;
            url.scheme = base.scheme;
            if (rest.startsWith('//') && !scheme) {
                scheme = base.scheme; // scheme-relative: fall through to the authority parser
            } else {
                url.username = base.username; url.password = base.password; url.host = base.host; url.port = base.port;
                if (rest === '') {
                    url.path = base.path.slice();
                    url.query = query !== null ? query : base.query;
                } else {
                    const segments = rest.split('/').map(encodePath);
                    url.path = rest.startsWith('/') ? normalizePath(segments.slice(1)) : normalizePath(base.path.slice(0, -1).concat(segments));
                    if (/(^|\/)\.{1,2}$/.test(rest)) url.path.push('');
                    url.query = query;
                }
                return url;
            }
        }

        url.scheme = scheme;
        rest = rest.replace(/^\/*/, '');
        if (scheme === 'file:') rest = input.slice(m ? m[0].length : 0).replace(/\\/g, '/').replace(/[?#].*$/, '').replace(/^\/\//, '');
        const slash = rest.indexOf('/');
        let authority = slash < 0 ? rest : rest.slice(0, slash);
        const pathText = slash < 0 ? '' : rest.slice(slash);
        const at = authority.lastIndexOf('@');
        if (at >= 0) {
            const info = authority.slice(0, at), colon = info.indexOf(':');
            url.username = encodeUserinfo(colon < 0 ? info : info.slice(0, colon));
            url.password = colon < 0 ? '' : encodeUserinfo(info.slice(colon + 1));
            authority = authority.slice(at + 1);
        }
        const pm = /:(\d*)$/.exec(authority);
        if (pm && !authority.endsWith(']')) {
            authority = authority.slice(0, pm.index);
            if (pm[1] !== '') {
                const port = Number(pm[1]);
                if (port > 65535) return null;
                url.port = port === special[scheme] ? '' : String(port);
            }
        }
        if (scheme !== 'file:' && authority === '') return null;
        if (/[\s<>^|%#/?@\\]/.test(authority) && !authority.startsWith('[')) return null;
        url.host = authority.toLowerCase();
        url.path = normalizePath(pathText.split('/').slice(1).map(encodePath));
        if (/(^|\/)\.{1,2}$/.test(pathText)) url.path.push('');
        url.query = query;
        return url;
    };

    const serialize = (u, noFragment) => {
        let out = u.scheme;
        if (u.host !== null) {
            out += '//';
            if (u.username || u.password) out += `${u.username}${u.password ? ':' + u.password : ''}@`;
            out += u.host + (u.port ? `:${u.port}` : '');
        }
        out += pathname(u);
        if (u.query !== null) out += `?${u.query}`;
        if (!noFragment && u.fragment !== null) out += `#${u.fragment}`;
        return out;
    };
    const pathname = (u) => (u.opaque !== null ? u.opaque : (u.scheme in special || u.hasPath || u.path.length) ? `/${u.path.join('/')}` : '');
    const origin = (u) => {
        if (u.scheme === 'blob:') { const inner = parse(u.opaque, null); return inner && inner.scheme in special ? origin(inner) : 'null'; }
        return u.scheme in special && u.scheme !== 'file:' ? `${u.scheme}//${u.host}${u.port ? ':' + u.port : ''}` : 'null';
    };

    const decode = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) { return s.replace(/\+/g, ' '); } };
    const encode = (s) => encodeURIComponent(s).replace(/%20/g, '+').replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const paramsState = new WeakMap(); // URLSearchParams -> {list, url}
    class URLSearchParams {
        constructor(init = '') {
            const list = [];
            if (init !== null && typeof init === 'object') {
                if (typeof init[Symbol.iterator] === 'function') for (const [k, v] of init) list.push([String(k), String(v)]);
                else for (const k of Object.keys(init)) list.push([k, String(init[k])]);
            } else {
                const text = String(init).replace(/^\?/, '');
                if (text) for (const part of text.split('&')) {
                    if (!part) continue;
                    const i = part.indexOf('=');
                    list.push(i < 0 ? [decode(part), ''] : [decode(part.slice(0, i)), decode(part.slice(i + 1))]);
                }
            }
            paramsState.set(this, {list, url: null});
        }
        #update() { const s = paramsState.get(this); if (s.url) { const text = this.toString(); s.url.query = text === '' ? null : text; } }
        append(name, value) { paramsState.get(this).list.push([String(name), String(value)]); this.#update(); }
        delete(name) { const s = paramsState.get(this); s.list = s.list.filter(([k]) => k !== String(name)); this.#update(); }
        get(name) { const hit = paramsState.get(this).list.find(([k]) => k === String(name)); return hit ? hit[1] : null; }
        getAll(name) { return paramsState.get(this).list.filter(([k]) => k === String(name)).map(([, v]) => v); }
        has(name) { return paramsState.get(this).list.some(([k]) => k === String(name)); }
        set(name, value) {
            const s = paramsState.get(this);
            name = String(name);
            const i = s.list.findIndex(([k]) => k === name);
            if (i < 0) s.list.push([name, String(value)]);
            else { s.list[i][1] = String(value); s.list = s.list.filter(([k], j) => k !== name || j === i); }
            this.#update();
        }
        sort() { paramsState.get(this).list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)); this.#update(); }
        forEach(callback, thisArg) { for (const [k, v] of paramsState.get(this).list.slice()) callback.call(thisArg, v, k, this); }
        keys() { return paramsState.get(this).list.map(([k]) => k)[Symbol.iterator](); }
        values() { return paramsState.get(this).list.map(([, v]) => v)[Symbol.iterator](); }
        entries() { return paramsState.get(this).list.map((e) => e.slice())[Symbol.iterator](); }
        [Symbol.iterator]() { return this.entries(); }
        get size() { return paramsState.get(this).list.length; }
        toString() { return paramsState.get(this).list.map(([k, v]) => `${encode(k)}=${encode(v)}`).join('&'); }
    }

    const records = new WeakMap(); // URL -> record
    let objectUrlCount = 0;
    class URL {
        #params = null;
        constructor(input, base) {
            let baseRecord = null;
            if (base !== undefined) {
                baseRecord = parse(base instanceof URL ? base.href : base, null);
                if (!baseRecord) throw new TypeError(`Failed to construct 'URL': Invalid base URL`);
            }
            const record = parse(input instanceof URL ? input.href : input, baseRecord);
            if (!record) throw new TypeError(`Failed to construct 'URL': Invalid URL`);
            records.set(this, record);
        }
        static canParse(input, base) { try { new URL(input, base); return true; } catch (e) { return false; } }
        static parse(input, base) { try { return new URL(input, base); } catch (e) { return null; } }
        static createObjectURL(blob) {
            if (!(blob instanceof Blob)) throw new TypeError("Failed to execute 'createObjectURL' on 'URL': parameter 1 is not of type 'Blob'.");
            const url = `blob:${internal.origin()}/${(++objectUrlCount).toString(16).padStart(8, '0')}-${Math.random().toString(16).slice(2, 14)}`;
            // Kept natively, where the window and its workers all find it.
            const record = blobs.get(blob);
            internal.objectUrlAdd(url, record.bytes, record.type);
            return url;
        }
        static revokeObjectURL(url) { internal.objectUrlRevoke(String(url)); }
        get href() { return serialize(records.get(this)); }
        set href(v) { const r = parse(v, null); if (!r) throw new TypeError('Invalid URL'); records.set(this, r); this.#params = null; }
        get origin() { return origin(records.get(this)); }
        get protocol() { return records.get(this).scheme; }
        set protocol(v) { const s = `${String(v).replace(/:.*$/, '').toLowerCase()}:`; const r = records.get(this); if ((s in special) === (r.scheme in special)) r.scheme = s; }
        get username() { return records.get(this).username; }
        set username(v) { records.get(this).username = encodeUserinfo(String(v)); }
        get password() { return records.get(this).password; }
        set password(v) { records.get(this).password = encodeUserinfo(String(v)); }
        get host() { const r = records.get(this); return r.host === null ? '' : r.host + (r.port ? `:${r.port}` : ''); }
        set host(v) { const r = parse(`${records.get(this).scheme}//${v}`, null); if (r) { records.get(this).host = r.host; records.get(this).port = r.port; } }
        get hostname() { return records.get(this).host ?? ''; }
        set hostname(v) { const r = parse(`${records.get(this).scheme}//${v}`, null); if (r) records.get(this).host = r.host; }
        get port() { return records.get(this).port; }
        set port(v) { const r = records.get(this); const n = String(v); r.port = n === '' || Number(n) === special[r.scheme] ? '' : String(Number(n)); }
        get pathname() { return pathname(records.get(this)); }
        set pathname(v) { const r = records.get(this); if (r.opaque === null) r.path = normalizePath(String(v).replace(/^\//, '').split('/').map(encodePath)); }
        get search() { const q = records.get(this).query; return q ? `?${q}` : ''; }
        set search(v) {
            const text = String(v).replace(/^\?/, '');
            records.get(this).query = text === '' ? null : encodeQuery(text);
            this.#params = null;
        }
        get searchParams() {
            if (!this.#params) {
                this.#params = new URLSearchParams(records.get(this).query ?? '');
                paramsState.get(this.#params).url = records.get(this);
            }
            return this.#params;
        }
        get hash() { const f = records.get(this).fragment; return f ? `#${f}` : ''; }
        set hash(v) { const text = String(v).replace(/^#/, ''); records.get(this).fragment = text === '' ? null : encodeFragment(text); }
        toString() { return this.href; }
        toJSON() { return this.href; }
    }
    // -> {bytes: ArrayBuffer of its own, type}, or null; in any scope of the window.
    internal.resolveObjectURL = (url) => internal.objectUrlFind(String(url));
    internal.parseURL = (input, base) => { try { return new URL(input, base); } catch (e) { return null; } };
    // The origin object URLs are minted for.  The window replaces this.
    internal.origin = () => 'null';

    const blobs = new WeakMap(); // Blob -> {bytes: Uint8Array, type}
    const toBytes = (part) => {
        if (part instanceof Blob) return blobs.get(part).bytes;
        if (part instanceof ArrayBuffer) return new Uint8Array(part);
        if (ArrayBuffer.isView(part)) return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
        return internal.utf8Encode(part);
    };
    // A Blob is a host object, so that a structured clone keeps it a Blob
    // (the hooks in js/25-image.js).  Its state is therefore kept beside it.
    class Blob {
        constructor(parts = [], options = {}) {
            const self = Object.setPrototypeOf(internal.hostObject(), new.target.prototype);
            const chunks = Array.from(parts, toBytes);
            const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
            let offset = 0;
            for (const c of chunks) { bytes.set(c, offset); offset += c.length; }
            const type = options.type === undefined ? '' : String(options.type);
            blobs.set(self, {bytes, type: /[^\x20-\x7e]/.test(type) ? '' : type.toLowerCase()});
            return self;
        }
        get size() { return blobs.get(this).bytes.length; }
        get type() { return blobs.get(this).type; }
        slice(start = 0, end = this.size, type = '') {
            const out = new Blob([], {type});
            blobs.get(out).bytes = blobs.get(this).bytes.slice(start, end);
            return out;
        }
        async arrayBuffer() { return blobs.get(this).bytes.slice().buffer; }
        async bytes() { return blobs.get(this).bytes.slice(); }
        async text() { return new TextDecoder().decode(blobs.get(this).bytes); }
    }
    internal.blobBytes = (blob) => blobs.get(blob).bytes;
    // For structured clone: what a Blob is made of, and a Blob made of it.
    // The bytes of a Blob never change, so the clone may share them.
    internal.blobParts = (blob) => { const b = blobs.get(blob); return [b.bytes, b.type]; };
    internal.blobRestore = (object, bytes, type) => {
        Object.setPrototypeOf(object, Blob.prototype);
        blobs.set(object, {bytes, type});
    };

    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const invalid = (what) => new internal.DOMException(`Failed to execute '${what}': The string contains invalid characters.`, 'InvalidCharacterError');
    const btoa = (data) => {
        const s = String(data);
        let out = '';
        for (let i = 0; i < s.length; i += 3) {
            const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
            if (a > 255 || b > 255 || c > 255) throw invalid('btoa');
            const n = (a << 16) | ((b || 0) << 8) | (c || 0);
            out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + (i + 1 < s.length ? alphabet[(n >> 6) & 63] : '=') + (i + 2 < s.length ? alphabet[n & 63] : '=');
        }
        return out;
    };
    const atob = (data) => {
        let s = String(data).replace(/[\t\n\f\r ]/g, '');
        if (s.length % 4 === 0) s = s.replace(/==?$/, '');
        if (s.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(s)) throw invalid('atob');
        let out = '', bits = 0, n = 0;
        for (const ch of s) {
            n = (n << 6) | alphabet.indexOf(ch);
            bits += 6;
            if (bits >= 8) { bits -= 8; out += String.fromCharCode((n >> bits) & 255); }
        }
        return out;
    };

    Object.assign(globalThis, {URL, URLSearchParams, Blob, atob, btoa, TextEncoder});
    Object.assign(internal, {URL, Blob});
})
