// Compares Qt's output (tests/canvas) with Chrome's (capture.mjs).
//
// Usage: node compare.mjs [--dir <build/canvas>] [--csv <dir>]
// uSVG renders are judged the way Mapbox's own test does: pixelmatch with
// threshold 0.2, failing when more than 0.1% of the pixels differ (or the
// per-icon tolerance from test/usvg/utils.ts).

import {readFileSync, writeFileSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import pixelmatch from 'pixelmatch';
import {PNG} from 'pngjs';
import TinySDF from '../../third_party/mapbox-gl-js/src/node_modules/@mapbox/tiny-sdf/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const argv = process.argv.slice(2);
const option = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
};
const dir = resolve(option('--dir', resolve(root, 'build/canvas')));
const csvDir = resolve(option('--csv', resolve(root, 'docs/research/data')));

const readRgba = (path) => {
    const b = readFileSync(path);
    return {width: b.readUInt32LE(0), height: b.readUInt32LE(4), data: b.subarray(8)};
};
const fixture = (name) => {
    for (const suite of ['test-suite', 'mapbox_usvg_pb_test_suite']) {
        const path = resolve(dir, 'suite', suite, `${name}.png`);
        if (existsSync(path)) return PNG.sync.read(readFileSync(path));
    }
    return null;
};
const mismatch = (a, b) => {
    if (a.width !== b.width || a.height !== b.height) return 1;
    return pixelmatch(a.data, b.data, null, a.width, a.height, {threshold: 0.2}) / (a.width * a.height);
};
const channelStats = (a, b) => {
    let max = 0, differing = 0;
    for (let i = 0; i < a.data.length; i += 4) {
        let d = 0;
        for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(a.data[i + c] - b.data[i + c]));
        if (d > 0) differing++;
        if (d > max) max = d;
    }
    return {max, differing: differing / (a.data.length / 4)};
};

// ------------------------------------------------------------------ uSVG
const meta = JSON.parse(readFileSync(resolve(dir, 'usvg.json'), 'utf8'));
const rows = [['name', 'category', 'width', 'height', 'allowed', 'qt_vs_chrome', 'chrome_vs_expected', 'qt_vs_expected',
    'max_channel_diff', 'differing_pixels', 'qt_passes', 'chrome_passes']];
const categories = new Map();
const total = {n: 0, qtChrome: 0, qtExpected: 0, chromeExpected: 0, identical: 0, bothFail: 0};
const failures = [];
for (const name of meta.names) {
    const chrome = readRgba(resolve(dir, 'chrome', `${name}.rgba`));
    const qt = readRgba(resolve(dir, 'qt', `${name}.rgba`));
    const expected = fixture(name);
    const [, icon, scale] = name.match(/^(.*)_scale_(\d_\d)$/);
    const allowed = meta.allowed[icon]?.[Number(scale.replace('_', '.'))] ?? 0.001;
    const qc = mismatch(qt, chrome);
    const ce = expected ? mismatch(chrome, expected) : NaN;
    const qe = expected ? mismatch(qt, expected) : NaN;
    const stats = channelStats(qt, chrome);
    const category = icon.split('_').slice(0, 2).join('_');
    const qtPass = qe <= allowed, chromePass = ce <= allowed;
    rows.push([name, category, qt.width, qt.height, allowed, qc.toFixed(5), ce.toFixed(5), qe.toFixed(5),
        stats.max, stats.differing.toFixed(5), qtPass ? 1 : 0, chromePass ? 1 : 0]);
    const c = categories.get(category) ?? {n: 0, qtChrome: 0, qtExpected: 0, chromeExpected: 0, worst: 0};
    c.n++;
    total.n++;
    if (qc <= allowed) { c.qtChrome++; total.qtChrome++; }
    if (qtPass) { c.qtExpected++; total.qtExpected++; }
    if (chromePass) { c.chromeExpected++; total.chromeExpected++; }
    if (stats.max === 0) total.identical++;
    if (!qtPass && !chromePass) total.bothFail++;
    c.worst = Math.max(c.worst, qc);
    categories.set(category, c);
    if (qc > allowed) failures.push([name, qc, stats.max]);
}
writeFileSync(resolve(csvDir, 'canvas-usvg.csv'), rows.map((r) => r.join(',')).join('\n') + '\n');

console.log(`uSVG renders: ${total.n} (Chrome ${meta.chrome})`);
console.log(`  Qt within tolerance of Chrome:            ${total.qtChrome}`);
console.log(`  Qt within tolerance of expected PNG:      ${total.qtExpected}`);
console.log(`  Chrome within tolerance of expected PNG:  ${total.chromeExpected}`);
console.log(`  neither Qt nor Chrome within tolerance:   ${total.bothFail}`);
console.log(`  Qt bit-identical to Chrome:               ${total.identical}`);
console.log('categories where Qt differs from Chrome beyond tolerance:');
for (const [name, c] of [...categories].sort()) {
    if (c.qtChrome < c.n) console.log(`  ${name.padEnd(36)} ${c.n - c.qtChrome}/${c.n} worst ${(c.worst * 100).toFixed(2)}%`);
}
failures.sort((a, b) => b[1] - a[1]);
console.log('largest differences:');
for (const [name, qc, max] of failures.slice(0, 15)) console.log(`  ${(qc * 100).toFixed(2).padStart(6)}%  max ${String(max).padStart(3)}  ${name}`);

for (const name of meta.extras) {
    const chrome = readRgba(resolve(dir, 'chrome', `${name}.rgba`));
    const qt = readRgba(resolve(dir, 'qt', `${name}.rgba`));
    const stats = channelStats(qt, chrome);
    console.log(`${name}: ${chrome.width}x${chrome.height}, max channel difference ${stats.max}, differing pixels ${(stats.differing * 100).toFixed(2)}%`);
}

// ---------------------------------------------------------------- glyphs
const chromeGlyphs = JSON.parse(readFileSync(resolve(dir, 'glyphs-chrome.json'), 'utf8')).filter((g) => g.char);
const qtGlyphs = JSON.parse(readFileSync(resolve(dir, 'glyphs-qt.json'), 'utf8'));
const bytes = (s) => Uint8Array.from(Buffer.from(s, 'base64'));

// Runs the unmodified TinySDF.draw() on the metrics and alpha channel Qt produced.
class ReplaySDF extends TinySDF {
    _createCanvas() {
        const self = this;
        return {getContext: () => ({
            measureText: () => {
                const [width, ascent, descent, left, right] = self.glyph.measure;
                return {width, actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent, actualBoundingBoxLeft: left, actualBoundingBoxRight: right};
            },
            clearRect() {},
            fillText() {},
            getImageData: (x, y, w, h) => {
                const alpha = bytes(self.glyph.alpha);
                const data = new Uint8ClampedArray(w * h * 4);
                for (let i = 0; i < w * h; i++) data[i * 4 + 3] = alpha[i];
                return {data};
            }
        })};
    }
}
const sdf = new ReplaySDF({fontSize: 48, buffer: 6, radius: 16});

const glyphRows = [['strategy', 'family', 'weight', 'char', 'qt_family', 'same_box', 'advance_diff', 'alpha_mean_diff', 'alpha_max_diff', 'sdf_mean_diff', 'sdf_max_diff']];
console.log('\nglyphs (48 px, as LocalGlyphRasterizer draws them):');
console.log('  strategy             family            n   same box  advance>0.01  alpha mean/max   SDF mean/max  SDF px >8  edge mean  edge px >8');
for (const [strategy, list] of Object.entries(qtGlyphs)) {
    for (const family of ['sans-serif', '"Noto Sans CJK JP"']) {
        const acc = {n: 0, sameBox: 0, advance: 0, alphaSum: 0, alphaMax: 0, alphaN: 0, sdfSum: 0, sdfMax: 0, sdfN: 0, sdfBig: 0, edgeN: 0, edgeSum: 0, edgeBig: 0};
        chromeGlyphs.forEach((ref, i) => {
            if (ref.fontFamily !== family) return;
            const q = list[i];
            sdf.glyph = q;
            const out = sdf.draw(ref.char);
            const mine = [out.width, out.height, out.glyphWidth, out.glyphHeight, out.glyphTop, out.glyphLeft];
            const sameBox = mine.every((v, k) => v === ref.glyph[k]);
            const advanceDiff = Math.abs(out.glyphAdvance - ref.glyph[6]);
            acc.n++;
            if (sameBox) acc.sameBox++;
            if (advanceDiff > 0.01) acc.advance++;
            let alphaMean = '', alphaMax = '', sdfMean = '', sdfMax = '';
            if (sameBox) {
                const a = bytes(q.alpha), b = bytes(ref.alpha);
                let sum = 0, max = 0;
                for (let k = 0; k < a.length; k++) { const d = Math.abs(a[k] - b[k]); sum += d; if (d > max) max = d; }
                acc.alphaSum += sum; acc.alphaN += a.length; acc.alphaMax = Math.max(acc.alphaMax, max);
                alphaMean = (sum / Math.max(1, a.length)).toFixed(3); alphaMax = max;
                const s = bytes(ref.sdf);
                sum = 0; max = 0;
                for (let k = 0; k < s.length; k++) { const d = Math.abs(out.data[k] - s[k]); sum += d; if (d > max) max = d; if (d > 8) acc.sdfBig++;
                    // Within one raster pixel of the glyph outline (the edge is at 255 * 0.75).
                    if (Math.abs(s[k] - 191) <= 16) { acc.edgeN++; acc.edgeSum += d; if (d > 8) acc.edgeBig++; } }
                acc.sdfSum += sum; acc.sdfN += s.length; acc.sdfMax = Math.max(acc.sdfMax, max);
                sdfMean = (sum / s.length).toFixed(3); sdfMax = max;
            }
            glyphRows.push([strategy, family.replaceAll('"', ''), ref.fontWeight, ref.char, q.family, sameBox ? 1 : 0, advanceDiff.toFixed(4), alphaMean, alphaMax, sdfMean, sdfMax]);
        });
        console.log(`  ${strategy.padEnd(20)} ${family.replaceAll('"', '').padEnd(16)} ${String(acc.n).padStart(4)}  ${String(acc.sameBox).padStart(8)}  ${String(acc.advance).padStart(12)}  ` +
            `${(acc.alphaSum / Math.max(1, acc.alphaN)).toFixed(2).padStart(6)} / ${String(acc.alphaMax).padStart(3)}  ` +
            `${(acc.sdfSum / Math.max(1, acc.sdfN)).toFixed(2).padStart(6)} / ${String(acc.sdfMax).padStart(3)}  ${(acc.sdfBig / Math.max(1, acc.sdfN) * 100).toFixed(3)}%  ${(acc.edgeSum / Math.max(1, acc.edgeN)).toFixed(2).padStart(6)}  ${(acc.edgeBig / Math.max(1, acc.edgeN) * 100).toFixed(3)}%`);
    }
}
writeFileSync(resolve(csvDir, 'canvas-glyphs.csv'), glyphRows.map((r) => r.join(',')).join('\n') + '\n');
