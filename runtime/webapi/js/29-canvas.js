// Canvas 2D, OffscreenCanvas, Path2D, DOMMatrix, DOMPoint and
// createImageBitmap().  Installed in every global scope when the platform
// has a graphics part (platform/platform.h, Graphics); the drawing itself is
// native.
//
// What Mapbox GL JS uses is implemented in full (docs/research/canvas2d.md).
// Not implemented: shadows, filters, patterns, arcTo, hit testing,
// Path2D from SVG path data, text direction and spacing.  Their properties
// keep what is assigned and have no effect; their methods do not exist.
(function (native, internal) {
    'use strict';
    const n = internal.canvas2d;
    if (!n) return;
    const {DOMException, EventTarget, ImageData, ImageBitmap, Blob} = internal;
    const define = (target, values) => {
        for (const key of Object.keys(values)) Object.defineProperty(target, key, {value: values[key], writable: true, configurable: true});
    };

    // ------------------------------------------------------------ matrices
    // Two-dimensional only: a matrix is [a, b, c, d, e, f].

    const identity = () => [1, 0, 0, 1, 0, 0];
    // A × B: B is applied to a point first.
    const mul = (A, B) => [
        A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1],
        A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
        A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
    const invert = (m) => {
        const det = m[0] * m[3] - m[1] * m[2];
        if (!det || !Number.isFinite(det)) return [NaN, NaN, NaN, NaN, NaN, NaN];
        return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
    };
    const matrices = new WeakMap(); // DOMMatrixReadOnly -> [a, b, c, d, e, f]
    const from16 = (v) => {
        if (v[2] || v[3] || v[6] || v[7] || v[8] || v[9] || v[10] !== 1 || v[11] || v[14] || v[15] !== 1) {
            throw new DOMException('Only two-dimensional matrices are supported.', 'NotSupportedError');
        }
        return [v[0], v[1], v[4], v[5], v[12], v[13]];
    };
    // A DOMMatrixInit-like value (a DOMMatrix, or an object with a..f or m11..m42) as an array.
    const toMatrix = (value) => {
        if (value === undefined || value === null) return identity();
        if (Array.isArray(value)) return value;
        const own = matrices.get(value);
        if (own) return own.slice();
        const pick = (short, long, fallback) => Number(value[short] ?? value[long] ?? fallback);
        return [pick('a', 'm11', 1), pick('b', 'm12', 0), pick('c', 'm21', 0), pick('d', 'm22', 1), pick('e', 'm41', 0), pick('f', 'm42', 0)];
    };
    class DOMMatrixReadOnly {
        constructor(init) {
            let m = identity();
            if (typeof init === 'string') throw new DOMException('A matrix from a CSS transform is not supported.', 'NotSupportedError');
            if (init !== undefined) {
                const values = Array.from(init, Number);
                if (values.length === 6) m = values;
                else if (values.length === 16) m = from16(values);
                else throw new TypeError("Failed to construct 'DOMMatrix': The sequence must contain 6 elements for a 2D matrix or 16 elements for a 3D matrix.");
            }
            matrices.set(this, m);
        }
        static fromMatrix(other) { return new this(toMatrix(other)); }
        static fromFloat32Array(array) { return new this(array); }
        static fromFloat64Array(array) { return new this(array); }
        get is2D() { return true; }
        get isIdentity() { const m = matrices.get(this); return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0; }
        multiply(other) { return new DOMMatrix(mul(matrices.get(this), toMatrix(other))); }
        translate(tx = 0, ty = 0) { return new DOMMatrix(matrices.get(this)).translateSelf(tx, ty); }
        scale(sx = 1, sy, sz, ox = 0, oy = 0) { return new DOMMatrix(matrices.get(this)).scaleSelf(sx, sy, sz, ox, oy); }
        rotate(x = 0, y, z) { return new DOMMatrix(matrices.get(this)).rotateSelf(x, y, z); }
        inverse() { return new DOMMatrix(invert(matrices.get(this))); }
        flipX() { return new DOMMatrix(mul(matrices.get(this), [-1, 0, 0, 1, 0, 0])); }
        flipY() { return new DOMMatrix(mul(matrices.get(this), [1, 0, 0, -1, 0, 0])); }
        transformPoint(point) {
            const m = matrices.get(this);
            const x = Number(point?.x ?? 0), y = Number(point?.y ?? 0), z = Number(point?.z ?? 0), w = Number(point?.w ?? 1);
            return new DOMPoint(m[0] * x + m[2] * y + m[4] * w, m[1] * x + m[3] * y + m[5] * w, z, w);
        }
        #all() { const m = matrices.get(this); return [m[0], m[1], 0, 0, m[2], m[3], 0, 0, 0, 0, 1, 0, m[4], m[5], 0, 1]; }
        toFloat32Array() { return new Float32Array(this.#all()); }
        toFloat64Array() { return new Float64Array(this.#all()); }
        toJSON() {
            const out = {is2D: true, isIdentity: this.isIdentity};
            for (const name of names) out[name] = this[name];
            return out;
        }
        toString() { return `matrix(${matrices.get(this).join(', ')})`; }
    }
    class DOMMatrix extends DOMMatrixReadOnly {
        multiplySelf(other) { matrices.set(this, mul(matrices.get(this), toMatrix(other))); return this; }
        preMultiplySelf(other) { matrices.set(this, mul(toMatrix(other), matrices.get(this))); return this; }
        translateSelf(tx = 0, ty = 0) { return this.multiplySelf([1, 0, 0, 1, Number(tx), Number(ty)]); }
        scaleSelf(sx = 1, sy, sz, ox = 0, oy = 0) {
            sx = Number(sx); sy = sy === undefined ? sx : Number(sy); ox = Number(ox); oy = Number(oy);
            return this.multiplySelf([sx, 0, 0, sy, ox - sx * ox, oy - sy * oy]);
        }
        // rotate(angle) turns about the z axis, in degrees.
        rotateSelf(x = 0, y, z) {
            if (y !== undefined || z !== undefined) {
                if (Number(x) || Number(y)) throw new DOMException('Only two-dimensional matrices are supported.', 'NotSupportedError');
                x = z ?? 0;
            }
            const angle = Number(x) * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
            return this.multiplySelf([cos, sin, -sin, cos, 0, 0]);
        }
        invertSelf() { matrices.set(this, invert(matrices.get(this))); return this; }
    }
    // a..f with their long names; the other elements are those of the identity.
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'm11', 'm12', 'm13', 'm14', 'm21', 'm22', 'm23', 'm24', 'm31', 'm32', 'm33', 'm34', 'm41', 'm42', 'm43', 'm44'];
    const slots = {a: 0, b: 1, c: 2, d: 3, e: 4, f: 5, m11: 0, m12: 1, m21: 2, m22: 3, m41: 4, m42: 5};
    for (const name of names) {
        const slot = slots[name];
        const fixed = name === 'm33' || name === 'm44' ? 1 : 0;
        Object.defineProperty(DOMMatrixReadOnly.prototype, name, {
            get() { return slot === undefined ? fixed : matrices.get(this)[slot]; }, configurable: true, enumerable: true});
        Object.defineProperty(DOMMatrix.prototype, name, {
            get() { return slot === undefined ? fixed : matrices.get(this)[slot]; },
            set(value) {
                if (slot !== undefined) matrices.get(this)[slot] = Number(value);
                else if (Number(value) !== fixed) throw new DOMException('Only two-dimensional matrices are supported.', 'NotSupportedError');
            },
            configurable: true, enumerable: true});
    }
    class DOMPointReadOnly {
        #x; #y; #z; #w;
        constructor(x = 0, y = 0, z = 0, w = 1) { this.#x = Number(x); this.#y = Number(y); this.#z = Number(z); this.#w = Number(w); }
        static fromPoint(other) { return new this(other?.x, other?.y, other?.z, other?.w); }
        get x() { return this.#x; }
        get y() { return this.#y; }
        get z() { return this.#z; }
        get w() { return this.#w; }
        matrixTransform(matrix) { return DOMMatrixReadOnly.fromMatrix(matrix).transformPoint(this); }
        toJSON() { return {x: this.x, y: this.y, z: this.z, w: this.w}; }
    }
    class DOMPoint extends DOMPointReadOnly {
        constructor(x = 0, y = 0, z = 0, w = 1) { super(); this.x = Number(x); this.y = Number(y); this.z = Number(z); this.w = Number(w); }
    }
    for (const name of ['x', 'y', 'z', 'w']) Object.defineProperty(DOMPoint.prototype, name, {value: 0, writable: true, configurable: true, enumerable: true});

    // --------------------------------------------------------------- paths

    const MOVE = 0, LINE = 1, QUAD = 2, CUBIC = 3, CLOSE = 4, RECT = 5, ARC = 6, ELLIPSE = 7;
    const radius = (ok, name) => {
        if (!ok) throw new DOMException(`Failed to execute '${name}': The radius provided is negative.`, 'IndexSizeError');
    };
    // The path methods, for a context (its current path) and for a Path2D.
    const pathMethods = (target) => ({
        moveTo(x, y) { n.path(target(this), MOVE, x, y); },
        lineTo(x, y) { n.path(target(this), LINE, x, y); },
        quadraticCurveTo(cpx, cpy, x, y) { n.path(target(this), QUAD, cpx, cpy, x, y); },
        bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y) { n.path(target(this), CUBIC, cp1x, cp1y, cp2x, cp2y, x, y); },
        closePath() { n.path(target(this), CLOSE); },
        rect(x, y, w, h) { n.path(target(this), RECT, x, y, w, h); },
        arc(x, y, r, start, end, counterclockwise = false) { radius(n.path(target(this), ARC, x, y, r, start, end, counterclockwise ? 1 : 0), 'arc'); },
        ellipse(x, y, rx, ry, rotation, start, end, counterclockwise = false) {
            radius(n.path(target(this), ELLIPSE, x, y, rx, ry, rotation, start, end, counterclockwise ? 1 : 0), 'ellipse');
        },
        // A rectangle with rounded corners, made of lines and quarter
        // ellipses.  `radii`: one radius or a list of one to four (top left,
        // top right, bottom right, bottom left, as CSS has it); a radius is
        // a number or a point {x, y}.
        roundRect(x, y, w, h, radii = 0) {
            const list = typeof radii === 'object' && radii !== null && typeof radii[Symbol.iterator] === 'function' ? [...radii] : [radii];
            if (list.length < 1 || list.length > 4) throw new RangeError(`Failed to execute 'roundRect': ${list.length} radii provided. Between one and four radii are necessary.`);
            [x, y, w, h] = [Number(x), Number(y), Number(w), Number(h)];
            const corners = [];
            let finite = [x, y, w, h].every(Number.isFinite);
            for (const r of list) {
                const corner = typeof r === 'object' && r !== null ? {x: Number(r.x ?? 0), y: Number(r.y ?? 0)} : {x: Number(r), y: Number(r)};
                if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y)) finite = false;
                else if (corner.x < 0 || corner.y < 0) throw new RangeError(`Failed to execute 'roundRect': Radius value ${r} is negative.`);
                corners.push(corner);
            }
            if (!finite) return; // as the other path methods: nothing is added
            let [topLeft, topRight, bottomRight, bottomLeft] =
                corners.length === 1 ? [corners[0], corners[0], corners[0], corners[0]] :
                corners.length === 2 ? [corners[0], corners[1], corners[0], corners[1]] :
                corners.length === 3 ? [corners[0], corners[1], corners[2], corners[1]] : corners;
            // A negative size is the same rectangle drawn from its other side.
            if (w < 0) { x += w; w = -w; [topLeft, topRight, bottomRight, bottomLeft] = [topRight, topLeft, bottomLeft, bottomRight]; }
            if (h < 0) { y += h; h = -h; [topLeft, topRight, bottomRight, bottomLeft] = [bottomLeft, bottomRight, topRight, topLeft]; }
            // Radii that do not fit are all scaled down by the same factor.
            const room = (size, sum) => sum > 0 ? size / sum : 1;
            const scale = Math.min(1, room(w, topLeft.x + topRight.x), room(h, topRight.y + bottomRight.y), room(w, bottomRight.x + bottomLeft.x), room(h, topLeft.y + bottomLeft.y));
            const fit = (c) => ({x: c.x * scale, y: c.y * scale});
            if (scale < 1) [topLeft, topRight, bottomRight, bottomLeft] = [fit(topLeft), fit(topRight), fit(bottomRight), fit(bottomLeft)];
            const t = target(this), quarter = Math.PI / 2;
            // A corner without a radius is the corner of the two lines.
            const corner = (cx, cy, c, start) => { if (c.x > 0 && c.y > 0) n.path(t, ELLIPSE, cx, cy, c.x, c.y, 0, start, start + quarter, 0); };
            n.path(t, MOVE, x + topLeft.x, y);
            n.path(t, LINE, x + w - topRight.x, y);
            corner(x + w - topRight.x, y + topRight.y, topRight, -quarter);
            n.path(t, LINE, x + w, y + h - bottomRight.y);
            corner(x + w - bottomRight.x, y + h - bottomRight.y, bottomRight, 0);
            n.path(t, LINE, x + bottomLeft.x, y + h);
            corner(x + bottomLeft.x, y + h - bottomLeft.y, bottomLeft, quarter);
            n.path(t, LINE, x, y + topLeft.y);
            corner(x + topLeft.x, y + topLeft.y, topLeft, 2 * quarter);
            n.path(t, CLOSE);
            n.path(t, MOVE, x, y);
        }
    });
    const paths = new WeakMap(); // Path2D -> native path
    class Path2D {
        constructor(init) {
            if (typeof init === 'string') throw new DOMException('A Path2D from SVG path data is not supported.', 'NotSupportedError');
            paths.set(this, n.newPath(paths.get(init)));
        }
        addPath(path, transform) {
            if (!paths.has(path)) throw new TypeError("Failed to execute 'addPath' on 'Path2D': parameter 1 is not of type 'Path2D'.");
            n.addPath(paths.get(this), paths.get(path), ...toMatrix(transform));
        }
    }
    define(Path2D.prototype, pathMethods((path) => paths.get(path)));

    // ----------------------------------------------------------- gradients

    const gradients = new WeakMap(); // CanvasGradient -> native gradient
    let constructing = false;
    const construct = (Class) => {
        constructing = true;
        try { return new Class(); } finally { constructing = false; }
    };
    class CanvasGradient {
        constructor() { if (!constructing) throw new TypeError('Illegal constructor'); }
        addColorStop(offset, color) {
            offset = Number(offset);
            if (!(offset >= 0 && offset <= 1)) throw new DOMException(`Failed to execute 'addColorStop' on 'CanvasGradient': The provided value (${offset}) is outside the range (0.0, 1.0).`, 'IndexSizeError');
            if (!n.addColorStop(gradients.get(this), offset, String(color))) {
                throw new DOMException(`Failed to execute 'addColorStop' on 'CanvasGradient': The value provided ('${color}') could not be parsed as a color.`, 'SyntaxError');
            }
        }
    }
    const newGradient = (radial, values) => {
        if (!values.every(Number.isFinite)) throw new TypeError('The provided double value is non-finite.');
        const gradient = construct(CanvasGradient);
        gradients.set(gradient, n.gradient(radial, ...values));
        return gradient;
    };

    class TextMetrics {
        constructor() { if (!constructing) throw new TypeError('Illegal constructor'); }
    }

    // ------------------------------------------------------------ contexts

    const contexts = new WeakMap(); // context -> {handle, canvas, state, stack}
    const byCanvas = new WeakMap(); // canvas -> the same
    const S = (context) => {
        const s = contexts.get(context);
        if (!s) throw new TypeError('Illegal invocation');
        return s;
    };
    const defaults = () => ({
        // drawn with
        fillStyle: '#000000', strokeStyle: '#000000', globalAlpha: 1, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10,
        lineDashOffset: 0, globalCompositeOperation: 'source-over', font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic',
        imageSmoothingEnabled: true,
        // kept only
        imageSmoothingQuality: 'low', shadowBlur: 0, shadowColor: 'rgba(0, 0, 0, 0)', shadowOffsetX: 0, shadowOffsetY: 0, filter: 'none',
        direction: 'ltr', letterSpacing: '0px', wordSpacing: '0px', fontKerning: 'auto', fontStretch: 'normal', fontVariantCaps: 'normal',
        textRendering: 'auto',
        lineDash: [], transform: identity()
    });
    const drawnWith = ['fillStyle', 'strokeStyle', 'globalAlpha', 'lineWidth', 'lineCap', 'lineJoin', 'miterLimit', 'lineDashOffset',
        'globalCompositeOperation', 'font', 'textAlign', 'textBaseline', 'imageSmoothingEnabled'];
    const keptOnly = ['imageSmoothingQuality', 'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY', 'filter', 'direction',
        'letterSpacing', 'wordSpacing', 'fontKerning', 'fontStretch', 'fontVariantCaps', 'textRendering'];

    const setTransform = (s, m) => {
        if (!m.every(Number.isFinite)) return;
        s.state.transform = m;
        n.setTransform(s.handle, ...m);
    };

    // An image to draw or to copy: {handle, canvas, width, height}.  `canvas`
    // says which of the two kinds of native object the handle is.  Null for
    // an image with nothing in it yet.
    const sourceOf = (source) => {
        const info = n.bitmapInfo(source);
        if (info) return {handle: source, canvas: false, width: info.width, height: info.height};
        if (source instanceof ImageBitmap) throw new DOMException('The image source is detached.', 'InvalidStateError');
        const s = byCanvas.get(source);
        if (s) return source.width && source.height ? {handle: s.handle, canvas: true, width: source.width, height: source.height} : null;
        // An <img>: its bitmap once loaded (js/34-image-element.js).
        const loaded = internal.imageElementBitmap?.(source);
        if (loaded) return sourceOf(loaded);
        if (loaded === null) return null;
        // A canvas without a 2D context has nothing this part of the runtime can read.
        if (source instanceof OffscreenCanvas || (internal.HTMLCanvasElement && source instanceof internal.HTMLCanvasElement)) return null;
        throw new TypeError('The provided value is not an image source this runtime supports.');
    };

    const methods = {
        save() { const s = S(this); n.save(s.handle); s.stack.push({...s.state}); },
        restore() { const s = S(this); if (s.stack.length) { n.restore(s.handle); s.state = s.stack.pop(); } },
        reset() { const s = S(this); resized(this, s.canvas.width, s.canvas.height); },
        isContextLost() { return false; },
        getContextAttributes() { return {alpha: true, colorSpace: 'srgb', desynchronized: false, willReadFrequently: S(this).willReadFrequently}; },

        getTransform() { return new DOMMatrix(S(this).state.transform); },
        setTransform(a, b, c, d, e, f) {
            const s = S(this);
            setTransform(s, arguments.length <= 1 ? toMatrix(a) : [a, b, c, d, e, f].map(Number));
        },
        resetTransform() { setTransform(S(this), identity()); },
        transform(a, b, c, d, e, f) { const s = S(this); setTransform(s, mul(s.state.transform, [a, b, c, d, e, f].map(Number))); },
        translate(x, y) { const s = S(this); setTransform(s, mul(s.state.transform, [1, 0, 0, 1, Number(x), Number(y)])); },
        scale(x, y) { const s = S(this); setTransform(s, mul(s.state.transform, [Number(x), 0, 0, Number(y), 0, 0])); },
        rotate(angle) {
            const s = S(this), cos = Math.cos(angle), sin = Math.sin(angle);
            setTransform(s, mul(s.state.transform, [cos, sin, -sin, cos, 0, 0]));
        },

        beginPath() { n.beginPath(S(this).handle); },
        fill(first, second) {
            const s = S(this);
            if (paths.has(first)) n.fill(s.handle, paths.get(first), second === 'evenodd');
            else n.fill(s.handle, null, first === 'evenodd');
        },
        stroke(path) { n.stroke(S(this).handle, paths.get(path) ?? null); },
        clip(first, second) {
            const s = S(this);
            if (paths.has(first)) n.clip(s.handle, paths.get(first), second === 'evenodd');
            else n.clip(s.handle, null, first === 'evenodd');
        },
        fillRect(x, y, w, h) { n.rect(S(this).handle, 0, x, y, w, h); },
        strokeRect(x, y, w, h) { n.rect(S(this).handle, 1, x, y, w, h); },
        clearRect(x, y, w, h) { n.rect(S(this).handle, 2, x, y, w, h); },

        setLineDash(segments) {
            const s = S(this), list = Array.from(segments, Number);
            if (n.set(s.handle, 'lineDash', list)) s.state.lineDash = list.length % 2 ? list.concat(list) : list;
        },
        getLineDash() { return S(this).state.lineDash.slice(); },

        createLinearGradient(x0, y0, x1, y1) { return newGradient(false, [x0, y0, x1, y1].map(Number)); },
        createRadialGradient(x0, y0, r0, x1, y1, r1) {
            const values = [x0, y0, r0, x1, y1, r1].map(Number);
            if (values[2] < 0 || values[5] < 0) throw new DOMException("Failed to execute 'createRadialGradient': The radius provided is negative.", 'IndexSizeError');
            return newGradient(true, values);
        },

        // drawImage(image, dx, dy), (image, dx, dy, dw, dh), (image, sx, sy, sw, sh, dx, dy, dw, dh)
        drawImage(image, ...v) {
            const s = S(this);
            if (v.length !== 2 && v.length !== 4 && v.length !== 8) throw new TypeError("Failed to execute 'drawImage': Valid arities are: [3, 5, 9].");
            const source = sourceOf(image);
            if (!source) return;
            if (v.length === 2) n.drawImage(s.handle, source.handle, 0, 0, source.width, source.height, v[0], v[1], source.width, source.height);
            else if (v.length === 4) n.drawImage(s.handle, source.handle, 0, 0, source.width, source.height, ...v);
            else n.drawImage(s.handle, source.handle, ...v);
        },
        getImageData(sx, sy, sw, sh) {
            const s = S(this);
            sx = Math.trunc(sx); sy = Math.trunc(sy); sw = Math.trunc(sw); sh = Math.trunc(sh);
            if (![sx, sy, sw, sh].every(Number.isFinite)) throw new TypeError("Failed to execute 'getImageData': The provided value is non-finite.");
            if (sw === 0 || sh === 0) throw new DOMException("Failed to execute 'getImageData': The source width or height is 0.", 'IndexSizeError');
            if (sw < 0) { sx += sw; sw = -sw; }
            if (sh < 0) { sy += sh; sh = -sh; }
            return new ImageData(new Uint8ClampedArray(n.getImageData(s.handle, sx, sy, sw, sh)), sw, sh);
        },
        createImageData(first, second) {
            S(this);
            if (first instanceof ImageData) return new ImageData(first.width, first.height);
            return new ImageData(Math.abs(Math.trunc(first)), Math.abs(Math.trunc(second)));
        },
        putImageData(imageData, dx, dy, dirtyX, dirtyY, dirtyWidth, dirtyHeight) {
            const s = S(this);
            if (!(imageData instanceof ImageData)) throw new TypeError("Failed to execute 'putImageData': parameter 1 is not of type 'ImageData'.");
            const dirty = dirtyX === undefined ? [] : [dirtyX, dirtyY, dirtyWidth, dirtyHeight].map(Math.trunc);
            n.putImageData(s.handle, imageData.data, imageData.width, imageData.height, Math.trunc(dx), Math.trunc(dy), ...dirty);
        },

        // The ink is measured from the text's origin, whatever textAlign and textBaseline are.
        measureText(text) {
            const m = n.measureText(S(this).handle, String(text));
            const metrics = construct(TextMetrics);
            for (const [name, value] of Object.entries({
                width: m.width, actualBoundingBoxLeft: m.left, actualBoundingBoxRight: m.right, actualBoundingBoxAscent: m.ascent,
                actualBoundingBoxDescent: m.descent, fontBoundingBoxAscent: m.fontAscent, fontBoundingBoxDescent: m.fontDescent,
                emHeightAscent: m.fontAscent, emHeightDescent: m.fontDescent, alphabeticBaseline: 0, hangingBaseline: m.fontAscent * 0.8,
                ideographicBaseline: -m.fontDescent})) {
                Object.defineProperty(metrics, name, {value, enumerable: true, configurable: true});
            }
            return metrics;
        },
        fillText(text, x, y, maxWidth) { n.text(S(this).handle, false, String(text), x, y, maxWidth); },
        strokeText(text, x, y, maxWidth) { n.text(S(this).handle, true, String(text), x, y, maxWidth); },

        ...pathMethods((context) => S(context).handle)
    };
    const accessors = {canvas: {get() { return S(this).canvas; }}};
    for (const key of drawnWith) {
        const style = key === 'fillStyle' || key === 'strokeStyle';
        accessors[key] = {
            get() { return S(this).state[key]; },
            set(value) {
                const s = S(this);
                const gradient = style ? gradients.get(value) : undefined;
                // A value the context does not accept leaves the property as it was.
                const accepted = n.set(s.handle, key, gradient ?? (style && typeof value !== 'string' ? undefined : value));
                if (accepted !== undefined) s.state[key] = gradient ? value : accepted;
            }
        };
    }
    for (const key of keptOnly) accessors[key] = {get() { return S(this).state[key]; }, set(value) { S(this).state[key] = value; }};

    class CanvasRenderingContext2D {
        constructor() { if (!constructing) throw new TypeError('Illegal constructor'); }
    }
    class OffscreenCanvasRenderingContext2D {
        constructor() { if (!constructing) throw new TypeError('Illegal constructor'); }
    }
    for (const Class of [CanvasRenderingContext2D, OffscreenCanvasRenderingContext2D]) {
        define(Class.prototype, methods);
        for (const key of Object.keys(accessors)) Object.defineProperty(Class.prototype, key, {...accessors[key], configurable: true, enumerable: true});
    }

    const createContext = (canvas, offscreen, attributes) => {
        const context = construct(offscreen ? OffscreenCanvasRenderingContext2D : CanvasRenderingContext2D);
        const s = {handle: n.create(canvas.width, canvas.height), canvas, state: defaults(), stack: [], willReadFrequently: !!attributes?.willReadFrequently};
        contexts.set(context, s);
        byCanvas.set(canvas, s);
        return context;
    };
    // Assigning a size clears the canvas and resets the state, even to the same size.
    const resized = (context, width, height) => {
        const s = contexts.get(context);
        n.resize(s.handle, width, height);
        s.state = defaults();
        s.stack = [];
    };

    const toSize = (value, name) => {
        const size = Math.trunc(Number(value));
        if (!(size >= 0) || size > 0xffffffff) throw new TypeError(`Failed to set '${name}' on 'OffscreenCanvas': Value is outside the 'unsigned long long' value range.`);
        return size;
    };
    class OffscreenCanvas extends EventTarget {
        #width; #height; #context = null;
        constructor(width, height) {
            if (arguments.length < 2) throw new TypeError("Failed to construct 'OffscreenCanvas': 2 arguments required.");
            super();
            this.#width = toSize(width, 'width');
            this.#height = toSize(height, 'height');
        }
        get width() { return this.#width; }
        set width(value) { this.#width = toSize(value, 'width'); if (this.#context) resized(this.#context, this.#width, this.#height); }
        get height() { return this.#height; }
        set height(value) { this.#height = toSize(value, 'height'); if (this.#context) resized(this.#context, this.#width, this.#height); }
        // Only '2d': a map draws with WebGL on the canvas element of its window.
        getContext(type, attributes) {
            if (String(type) !== '2d') return null;
            this.#context ??= createContext(this, true, attributes);
            return this.#context;
        }
        transferToImageBitmap() {
            if (!this.#context) throw new DOMException("Failed to execute 'transferToImageBitmap' on 'OffscreenCanvas': Cannot transfer an ImageBitmap from an OffscreenCanvas with no context", 'InvalidStateError');
            const handle = n.bitmapFromCanvas(contexts.get(this.#context).handle, false);
            if (!handle) throw new DOMException("Failed to execute 'transferToImageBitmap' on 'OffscreenCanvas': The canvas has no pixels.", 'InvalidStateError');
            resized(this.#context, this.#width, this.#height);
            return internal.newImageBitmap(handle);
        }
    }

    // -------------------------------------------------------------- images

    internal.imageBitmapInfo = n.bitmapInfo;
    internal.imageBitmapClose = n.close;
    internal.imageSources.push((source) => {
        let found;
        try { found = sourceOf(source); } catch { return null; }
        if (!found) return null;
        const buffer = found.canvas ? n.canvasPixels(found.handle) : n.bitmapPixels(found.handle);
        if (!buffer) return null;
        const pixels = {width: found.width, height: found.height, data: new Uint8Array(buffer), premultiplied: found.canvas, owned: true};
        // An ImageBitmap says by itself how a texture gets it (createImageBitmap's
        // premultiplyAlpha); an <img> does not, though it holds a bitmap.
        if (source instanceof ImageBitmap) pixels.bitmapPremultiply = !n.bitmapInfo(source).straightAlpha;
        return pixels;
    });

    // createImageBitmap(image, options) and (image, sx, sy, sw, sh, options).
    // Of the options, imageOrientation and premultiplyAlpha are honoured.  A
    // bitmap is always kept without premultiplying; it remembers whether a
    // texture gets it premultiplied ("default", "premultiply") or as it is ("none").
    const createImageBitmap = function (image, ...rest) {
        return new Promise((resolve, reject) => {
            let crop = [], options = rest[0];
            if (rest.length >= 4) {
                let [sx, sy, sw, sh] = rest.slice(0, 4).map(Math.trunc);
                options = rest[4];
                if (![sx, sy, sw, sh].every(Number.isFinite) || sw === 0 || sh === 0) throw new RangeError("Failed to execute 'createImageBitmap': The crop rect width or height is 0.");
                if (sw < 0) { sx += sw; sw = -sw; }
                if (sh < 0) { sy += sh; sh = -sh; }
                crop = [sx, sy, sw, sh];
            }
            const flipY = options?.imageOrientation === 'flipY';
            const alpha = options?.premultiplyAlpha === undefined ? 'default' : String(options.premultiplyAlpha);
            if (!['none', 'premultiply', 'default'].includes(alpha)) {
                throw new TypeError(`Failed to execute 'createImageBitmap': The provided value '${alpha}' is not a valid enum value of type PremultiplyAlpha.`);
            }
            // "default" keeps what a source ImageBitmap has, and premultiplies anything else.
            const straight = alpha === 'none' || (alpha === 'default' && image instanceof ImageBitmap && !!n.bitmapInfo(image)?.straightAlpha);
            const finish = (handle) => {
                if (!handle) return reject(new DOMException('The source image could not be decoded.', 'InvalidStateError'));
                n.bitmapSetStraightAlpha(handle, straight);
                resolve(internal.newImageBitmap(handle));
            };
            if (image instanceof Blob) {
                n.decode(internal.blobBytes(image), (error, bitmap) => {
                    if (error) reject(new DOMException(`The source image could not be decoded. ${error}`, 'InvalidStateError'));
                    else finish(crop.length || flipY ? n.bitmapCrop(bitmap, flipY, ...crop) : bitmap);
                });
                return;
            }
            if (image instanceof ImageData) {
                finish(n.bitmapFromPixels(image.data, image.width, image.height, flipY, ...crop));
                return;
            }
            const source = sourceOf(image);
            if (!source) finish(null);
            else finish(source.canvas ? n.bitmapFromCanvas(source.handle, flipY, ...crop) : n.bitmapCrop(source.handle, flipY, ...crop));
        });
    };

    // ------------------------------------------------- a canvas as an image file

    // What toBlob, toDataURL and convertToBlob write: {bytes, type}, or null
    // for a canvas without pixels (a width or height of 0).  A type this
    // platform cannot write becomes image/png, as the standard says.
    const formats = {'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp'};
    const encode = (canvas, type, quality) => {
        const width = canvas.width, height = canvas.height;
        if (!width || !height) return null;
        let pixels = null;
        for (const read of internal.imageSources) {
            pixels = read(canvas);
            if (pixels) break;
        }
        // A canvas nothing was drawn on is transparent black.
        pixels ??= {width, height, data: new Uint8Array(width * height * 4), premultiplied: true};
        type = type === undefined ? 'image/png' : String(type).toLowerCase();
        const q = typeof quality === 'number' && quality >= 0 && quality <= 1 ? quality : -1;
        const write = (format) => n.encode(pixels.data, pixels.width, pixels.height, pixels.premultiplied, format, q);
        let file = type in formats && type !== 'image/png' ? write(formats[type]) : null;
        if (!file) {
            type = 'image/png';
            file = write('png');
        }
        internal.releasePixels(pixels);
        if (!file) throw new DOMException('The canvas could not be written as an image.', 'EncodingError');
        return {bytes: new Uint8Array(file), type};
    };
    OffscreenCanvas.prototype.convertToBlob = function convertToBlob(options) {
        return new Promise((resolve, reject) => {
            const file = encode(this, options?.type, options?.quality);
            if (file) resolve(new Blob([file.bytes], {type: file.type}));
            else reject(new DOMException("Failed to execute 'convertToBlob' on 'OffscreenCanvas': The canvas has a width or height of 0.", 'IndexSizeError'));
        });
    };

    define(globalThis, {OffscreenCanvas, OffscreenCanvasRenderingContext2D, Path2D, CanvasGradient, TextMetrics, DOMMatrix, DOMMatrixReadOnly,
        DOMPoint, DOMPointReadOnly, createImageBitmap});
    // The window's canvas element uses these (js/30-dom.js, js/34-image-element.js).
    internal.canvas2d = {createContext, resized, encode, CanvasRenderingContext2D};
})
