// Stand-ins for the image and Canvas 2D objects, and the message packing used
// between threads.  Nothing here draws: paths, text and image decoding are
// no-ops, because this host only establishes which members Mapbox GL JS needs
// before it reaches `load` and `idle`.  Real rendering is covered by
// tests/canvas (Canvas 2D) and tests/gl (WebGL 2).
'use strict';

const {record, traced} = require('./record.cjs');

class ImageData {
    constructor(a, b, c) {
        if (typeof a === 'number') {
            this.width = a;
            this.height = b;
            this.data = new Uint8ClampedArray(a * b * 4);
        } else {
            this.data = a;
            this.width = b;
            this.height = c ?? a.length / 4 / b;
        }
        this.colorSpace = 'srgb';
    }
}

class ImageBitmap {
    constructor(width, height) {
        this.width = width;
        this.height = height;
    }
    close() { record('ImageBitmap', 'close', 'call'); }
}

// Reads the pixel size from the header of a PNG, JPEG or WebP file.
function imageSize(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (v.getUint32(0) === 0x89504e47) return [v.getUint32(16), v.getUint32(20)];
    if (v.getUint32(0) === 0x52494646 && v.getUint32(8) === 0x57454250) {
        const chunk = String.fromCharCode(...bytes.subarray(12, 16));
        if (chunk === 'VP8 ') return [v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff];
        if (chunk === 'VP8L') {
            const b = v.getUint32(21, true);
            return [(b & 0x3fff) + 1, ((b >> 14) & 0x3fff) + 1];
        }
        if (chunk === 'VP8X') return [(v.getUint32(24, true) & 0xffffff) + 1, (v.getUint32(27, true) & 0xffffff) + 1];
    }
    if (v.getUint16(0) === 0xffd8) {
        let i = 2;
        while (i < bytes.length) {
            const marker = v.getUint16(i);
            if (marker >= 0xffc0 && marker <= 0xffcf && marker !== 0xffc4 && marker !== 0xffc8 && marker !== 0xffcc) {
                return [v.getUint16(i + 7), v.getUint16(i + 5)];
            }
            i += 2 + v.getUint16(i + 2);
        }
    }
    throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
}

async function createImageBitmap(source, ...rest) {
    record('createImageBitmap', source?.constructor?.name ?? typeof source, 'call');
    if (source instanceof Blob) {
        const [w, h] = imageSize(new Uint8Array(await source.arrayBuffer()));
        return new ImageBitmap(w, h);
    }
    if (source instanceof ImageData || source instanceof ImageBitmap) return new ImageBitmap(source.width, source.height);
    throw new TypeError('createImageBitmap: unsupported source');
}

class Context2D {
    constructor(canvas) {
        this.canvas = canvas;
        this.fillStyle = '#000000';
        this.strokeStyle = '#000000';
        this.font = '10px sans-serif';
        this.textBaseline = 'alphabetic';
        this.textAlign = 'start';
        this.globalAlpha = 1;
        this.globalCompositeOperation = 'source-over';
        this.lineWidth = 1;
        this._pixels = null;
    }
    _buffer() {
        const {width, height} = this.canvas;
        if (!this._pixels || this._pixels.length !== width * height * 4) this._pixels = new Uint8ClampedArray(width * height * 4);
        return this._pixels;
    }
    // Solid colours only: enough for the fingerprint-noise probe in util/browser.ts.
    fillRect(x, y, w, h) {
        const m = /^rgba?\(([^)]+)\)$/.exec(String(this.fillStyle).replace(/\s/g, ''));
        if (!m) return;
        const [r, g, b, a = 1] = m[1].split(',').map(Number);
        const alpha = a > 1 ? 255 : Math.round(a * 255);
        const px = this._buffer(), W = this.canvas.width, H = this.canvas.height;
        for (let j = Math.max(0, y); j < Math.min(H, y + h); j++) {
            for (let i = Math.max(0, x); i < Math.min(W, x + w); i++) px.set([r, g, b, alpha], (j * W + i) * 4);
        }
    }
    clearRect() { if (this._pixels) this._pixels.fill(0); }
    getImageData(x, y, w, h) {
        const out = new ImageData(w, h);
        const px = this._buffer(), W = this.canvas.width, H = this.canvas.height;
        for (let j = 0; j < h; j++) {
            const sy = y + j;
            if (sy < 0 || sy >= H) continue;
            for (let i = 0; i < w; i++) {
                const sx = x + i;
                if (sx < 0 || sx >= W) continue;
                const s = (sy * W + sx) * 4;
                out.data.set(px.subarray(s, s + 4), (j * w + i) * 4);
            }
        }
        return out;
    }
    measureText(text) {
        const size = parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? '10');
        return traced({width: size * text.length, actualBoundingBoxAscent: Math.round(size * 0.85), actualBoundingBoxDescent: Math.round(size * 0.1),
            actualBoundingBoxLeft: 0, actualBoundingBoxRight: Math.round(size * text.length * 0.95)}, 'TextMetrics');
    }
    getTransform() { return new DOMMatrix(); }
    createLinearGradient() { return {addColorStop() {}}; }
    createRadialGradient() { return {addColorStop() {}}; }
}

const noop = () => undefined;
function context2d(canvas) {
    return traced(new Context2D(canvas), 'CanvasRenderingContext2D', {fallback: (p) => {
        record('CanvasRenderingContext2D', p, 'call');
        return noop;
    }});
}

class OffscreenCanvas {
    constructor(width, height) {
        this.width = Math.trunc(width);
        this.height = Math.trunc(height);
        this._context = null;
    }
    getContext(type) {
        record('OffscreenCanvas', `getContext(${type})`, 'call');
        if (type !== '2d') return null;
        this._context ??= context2d(this);
        return this._context;
    }
}

// 2D affine part only, which is all the icon renderer (src/data/usvg) uses.
class DOMMatrix {
    constructor(v = [1, 0, 0, 1, 0, 0]) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = v;
        return traced(this, 'DOMMatrix');
    }
    preMultiplySelf(o) {
        const {a, b, c, d, e, f} = this;
        this.a = o.a * a + o.c * b; this.b = o.b * a + o.d * b;
        this.c = o.a * c + o.c * d; this.d = o.b * c + o.d * d;
        this.e = o.a * e + o.c * f + o.e; this.f = o.b * e + o.d * f + o.f;
        return this;
    }
}

class Path2D {
    constructor() {
        return traced(this, 'Path2D', {fallback: (p) => { record('Path2D', p, 'call'); return noop; }});
    }
}

// ---------------------------------------------------------------- messages
// Node's postMessage implements the HTML structured clone algorithm, but it
// does not know this host's ImageBitmap and ImageData.  pack() replaces them
// by tagged objects and counts what the message contains; unpack() restores
// them on the other side.
const isPlain = (v) => { const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; };

function pack(value, tally) {
    if (value === null || typeof value !== 'object') {
        if (tally) tally(typeof value === 'object' ? 'null' : typeof value);
        return value;
    }
    if (Array.isArray(value)) {
        if (tally) tally('Array');
        return value.map((v) => pack(v, tally));
    }
    if (value instanceof ImageBitmap) {
        if (tally) tally('ImageBitmap');
        return {$host: 'ImageBitmap', width: value.width, height: value.height};
    }
    if (value instanceof ImageData) {
        if (tally) tally('ImageData');
        return {$host: 'ImageData', width: value.width, height: value.height, data: value.data};
    }
    if (isPlain(value)) {
        if (tally) tally('Object');
        const out = {};
        for (const key of Object.keys(value)) out[key] = pack(value[key], tally);
        return out;
    }
    if (tally) tally(value.constructor?.name ?? 'unknown');
    return value;
}

function unpack(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = unpack(value[i]);
        return value;
    }
    if (!isPlain(value)) return value;
    if (value.$host === 'ImageBitmap') return new ImageBitmap(value.width, value.height);
    if (value.$host === 'ImageData') return new ImageData(value.data, value.width, value.height);
    for (const key of Object.keys(value)) value[key] = unpack(value[key]);
    return value;
}

// Splits a transfer list into what Node can transfer and a per-type count.
function transferList(list, tally) {
    const out = [];
    for (const item of list ?? []) {
        const name = item?.constructor?.name ?? typeof item;
        if (tally) tally(name, item.byteLength ?? 0);
        if (item instanceof ArrayBuffer) out.push(item);
    }
    return out;
}

module.exports = {DOMMatrix, ImageData, ImageBitmap, OffscreenCanvas, Path2D, createImageBitmap, context2d, pack, unpack, transferList};
