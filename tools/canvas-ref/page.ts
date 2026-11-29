// Runs in Chrome. Renders the uSVG test suite with the unmodified Mapbox
// renderer while recording every Canvas 2D call, and rasterizes glyphs with
// the unmodified tiny-sdf. Results are POSTed to the local capture server.
import {PbfReader} from 'pbf';
import TinySDF from '@mapbox/tiny-sdf';
import {readIconSetLazy, decodePendingUsvgTree} from '../../third_party/mapbox-gl-js/src/src/data/usvg/usvg_pb_decoder';
import {renderIcon} from '../../third_party/mapbox-gl-js/src/src/data/usvg/usvg_pb_renderer';
import {allowed, ignores, scales, formatName} from '../../third_party/mapbox-gl-js/src/test/usvg/utils';

type Op = unknown[];
let log: Op[] = [];
let nextId = 1;
let lastRead = 0;

const RealCanvas = OffscreenCanvas;
const RealPath2D = Path2D;

function base64(bytes: Uint8Array | Uint8ClampedArray): string {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

function describe(v: unknown): unknown {
    if (v instanceof RecCanvas) return {canvas: v.id};
    if (v instanceof RecPath2D) return {path: v.id};
    if (v instanceof RecGradient) return {gradient: v.id};
    if (v instanceof DOMMatrix) return {matrix: [v.a, v.b, v.c, v.d, v.e, v.f]};
    if (v instanceof ImageData) return {image: [v.width, v.height, base64(v.data)]};
    if (v === undefined) return null;
    return v;
}

function unwrap(v: unknown): unknown {
    if (v instanceof RecCanvas || v instanceof RecGradient) return v.real;
    return v;
}

class RecGradient {
    id = nextId++;
    constructor(public real: CanvasGradient) {}
    addColorStop(offset: number, color: string) {
        log.push(['stop', this.id, offset, color]);
        this.real.addColorStop(offset, color);
    }
}

class RecPath2D extends RealPath2D {
    id: number;
    constructor() {
        super();
        this.id = nextId++;
        log.push(['newPath', this.id]);
    }
}
for (const name of ['moveTo', 'lineTo', 'quadraticCurveTo', 'bezierCurveTo', 'closePath', 'rect', 'addPath']) {
    (RecPath2D.prototype as unknown as Record<string, unknown>)[name] = function (this: RecPath2D, ...args: unknown[]) {
        log.push(['path', this.id, name, ...args.map(describe)]);
        return (RealPath2D.prototype as unknown as Record<string, (...a: unknown[]) => unknown>)[name].apply(this, args);
    };
}

class RecCanvas {
    id = nextId++;
    real: OffscreenCanvas;
    context: unknown;
    constructor(width: number, height: number) {
        this.real = new RealCanvas(width, height);
        log.push(['canvas', this.id, this.real.width, this.real.height]);
    }
    get width() { return this.real.width; }
    get height() { return this.real.height; }
    // Assigning a dimension resets the bitmap and the whole context state.
    set width(v: number) { this.real.width = v; log.push(['canvas', this.id, this.real.width, this.real.height]); }
    set height(v: number) { this.real.height = v; log.push(['canvas', this.id, this.real.width, this.real.height]); }
    getContext(type: string, options?: unknown) {
        if (type !== '2d') throw new Error(`unexpected context type ${type}`);
        if (this.context) return this.context;
        const real = this.real.getContext('2d', options as CanvasRenderingContext2DSettings)!;
        const id = this.id;
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const canvas = this;
        this.context = new Proxy(real, {
            get(target, key: string) {
                if (key === 'canvas') return canvas;
                const value = (target as unknown as Record<string, unknown>)[key];
                if (typeof value !== 'function') return value;
                return (...args: unknown[]) => {
                    if (key === 'getImageData') lastRead = id;
                    else if (key !== 'getTransform') log.push(['call', id, key, ...args.map(describe)]);
                    const result = (value as (...a: unknown[]) => unknown).apply(target, args.map(unwrap));
                    if (result instanceof CanvasGradient) {
                        const gradient = new RecGradient(result);
                        log.push(['gradient', gradient.id]);
                        return gradient;
                    }
                    return result;
                };
            },
            set(target, key: string, value) {
                log.push(['set', id, key, describe(value)]);
                (target as unknown as Record<string, unknown>)[key] = unwrap(value);
                return true;
            }
        });
        return this.context;
    }
}

const g = globalThis as unknown as Record<string, unknown>;
g.OffscreenCanvas = RecCanvas;
g.Path2D = RecPath2D;

async function post(path: string, body: BodyInit) {
    const response = await fetch(path, {method: 'POST', body});
    if (!response.ok) throw new Error(`POST ${path}: ${response.status}`);
}

async function save(name: string, canvasId: number, image: ImageData) {
    log.push(['result', canvasId, image.width, image.height]);
    const header = new Uint32Array([image.width, image.height]);
    await post(`/pixels?name=${encodeURIComponent(name)}`, new Blob([header, image.data]));
    await post(`/commands?name=${encodeURIComponent(name)}`, JSON.stringify(log));
    log = [];
}

async function usvg(iconsets: Record<string, string>) {
    const names: string[] = [];
    const failures: string[] = [];
    for (const suite of Object.keys(iconsets)) {
        const bytes = Uint8Array.from(atob(iconsets[suite]), (c) => c.charCodeAt(0));
        const iconSet = readIconSetLazy(new PbfReader(bytes));
        for (const icon of iconSet.icons) decodePendingUsvgTree(icon);
        for (const icon of iconSet.icons.sort((a, b) => a.name.localeCompare(b.name))) {
            if (ignores.some((ignore) => icon.name.startsWith(ignore))) continue;
            for (const scale of scales) {
                const name = formatName(icon.name, scale);
                try {
                    const image = renderIcon(icon, {sx: scale, sy: scale, params: {}});
                    await save(name, lastRead, image);
                    names.push(name);
                } catch (e) {
                    failures.push(`${name}: ${String(e)}`);
                    log = [];
                }
            }
        }
    }
    return {names, failures};
}

// Hand-written cases for behaviour the icon suite does not isolate.
async function extras() {
    const names: string[] = [];
    {
        // Every (colour, alpha) pair: storage is premultiplied, getImageData is not.
        const canvas = new RecCanvas(256, 256);
        const ctx = canvas.getContext('2d', {willReadFrequently: true}) as OffscreenCanvasRenderingContext2D;
        for (let a = 0; a < 256; a++) {
            for (let c = 0; c < 256; c++) {
                ctx.fillStyle = `rgba(${c},${255 - c},${(c * 7) % 256},${a / 255})`;
                ctx.fillRect(c, a, 1, 1);
            }
        }
        await save('extra_alpha-sweep', canvas.id, ctx.getImageData(0, 0, 256, 256));
        names.push('extra_alpha-sweep');
    }
    {
        // The probe in browser.hasCanvasFingerprintNoise(): opaque colours must read back exactly.
        const canvas = new RecCanvas(255 / 3, 1);
        const ctx = canvas.getContext('2d', {willReadFrequently: true}) as OffscreenCanvasRenderingContext2D;
        let inc = 0;
        for (let i = 0; i < canvas.width; ++i) {
            ctx.fillStyle = `rgba(${inc++},${inc++},${inc++}, 255)`;
            ctx.fillRect(i, 0, 1, 1);
        }
        await save('extra_noise-probe', canvas.id, ctx.getImageData(0, 0, canvas.width, canvas.height));
        names.push('extra_noise-probe');
    }
    return names;
}

function glyphs(families: string[], weights: string[], text: string) {
    g.OffscreenCanvas = RealCanvas;
    const out: unknown[] = [];
    const chars = Array.from(new Set(Array.from(text)));
    for (const fontFamily of families) {
        for (const fontWeight of weights) {
            // The same parameters as LocalGlyphRasterizer (SDF_SCALE = 2).
            const sdf = new TinySDF({fontFamily, fontWeight, fontSize: 48, buffer: 6, radius: 16});
            const ctx = (sdf as unknown as {ctx: OffscreenCanvasRenderingContext2D}).ctx;
            const realGet = ctx.getImageData.bind(ctx);
            const realMeasure = ctx.measureText.bind(ctx);
            let alpha: Uint8Array | null = null;
            let metrics: TextMetrics | null = null;
            ctx.getImageData = ((x: number, y: number, w: number, h: number) => {
                const image = realGet(x, y, w, h);
                alpha = new Uint8Array(w * h);
                for (let i = 0; i < alpha.length; i++) alpha[i] = image.data[i * 4 + 3];
                return image;
            }) as typeof ctx.getImageData;
            ctx.measureText = ((s: string) => (metrics = realMeasure(s))) as typeof ctx.measureText;
            const started = performance.now();
            for (const char of chars) {
                alpha = null;
                const glyph = sdf.draw(char);
                const m = metrics as unknown as TextMetrics;
                out.push({
                    fontFamily, fontWeight, char, font: ctx.font,
                    measure: [m.width, m.actualBoundingBoxAscent, m.actualBoundingBoxDescent, m.actualBoundingBoxLeft, m.actualBoundingBoxRight],
                    glyph: [glyph.width, glyph.height, glyph.glyphWidth, glyph.glyphHeight, glyph.glyphTop, glyph.glyphLeft, glyph.glyphAdvance],
                    alpha: alpha ? base64(alpha) : '',
                    sdf: base64(glyph.data)
                });
            }
            out.push({fontFamily, fontWeight, timing: (performance.now() - started) / chars.length});
        }
    }
    g.OffscreenCanvas = RecCanvas;
    return out;
}

g.canvasRef = {usvg, extras, glyphs, allowed, ignores, scales};
