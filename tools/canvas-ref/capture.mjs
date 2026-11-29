// Produces Chrome's reference output for the Canvas 2D calls Mapbox GL JS makes.
//
// Usage: node capture.mjs [--chrome <path>] [--out <dir>]
// Writes to <out> (default build/canvas):
//   commands/<name>.json  recorded Canvas 2D calls of one uSVG render
//   chrome/<name>.rgba    Chrome's pixels (u32 width, u32 height, RGBA)
//   usvg.json             test names, tolerances and renderer failures
//   glyphs-chrome.json    tiny-sdf input and output per glyph
// No Mapbox service is contacted and no access token is used.

import http from 'node:http';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {chromium} from 'playwright-core';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const argv = process.argv.slice(2);
const option = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
};
const chrome = option('--chrome', '/usr/bin/google-chrome-stable');
const out = resolve(option('--out', resolve(root, 'build/canvas')));
const suiteDir = resolve(out, 'suite');
mkdirSync(resolve(out, 'commands'), {recursive: true});
mkdirSync(resolve(out, 'chrome'), {recursive: true});

const src = resolve(root, 'third_party/mapbox-gl-js/src');
const bundle = await build({
    entryPoints: [resolve(here, 'page.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2022',
    nodePaths: [resolve(src, 'node_modules')],
    logLevel: 'warning',
});

const iconsets = {
    'test-suite': readFileSync(resolve(suiteDir, 'test-suite/test-suite.iconset')).toString('base64'),
    'mapbox_usvg_pb_test_suite': readFileSync(resolve(suiteDir, 'mapbox_usvg_pb_test_suite/test-suite.iconset')).toString('base64'),
};

const fileName = (name) => name.replace(/[^A-Za-z0-9_.=+-]/g, '_');
const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/') {
        response.writeHead(200, {'content-type': 'text/html'}).end('<!DOCTYPE html><meta charset="utf-8"><script src="/page.js"></script>');
    } else if (request.method === 'GET' && url.pathname === '/page.js') {
        response.writeHead(200, {'content-type': 'text/javascript'}).end(bundle.outputFiles[0].contents);
    } else if (request.method === 'POST' && (url.pathname === '/pixels' || url.pathname === '/commands')) {
        const chunks = [];
        request.on('data', (c) => chunks.push(c));
        request.on('end', () => {
            const name = fileName(url.searchParams.get('name'));
            const path = url.pathname === '/pixels' ? `chrome/${name}.rgba` : `commands/${name}.json`;
            writeFileSync(resolve(out, path), Buffer.concat(chunks));
            response.writeHead(200).end();
        });
    } else {
        response.writeHead(404).end();
    }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({executablePath: chrome, headless: true});
const context = await browser.newContext({deviceScaleFactor: 1, locale: 'ja-JP'});
const tab = await context.newPage();
tab.on('pageerror', (e) => console.error(`pageerror: ${e.message}`));
tab.setDefaultTimeout(600000);
await tab.goto(origin + '/');

const usvg = await tab.evaluate((sets) => canvasRef.usvg(sets), iconsets);
const extras = await tab.evaluate(() => canvasRef.extras());
const meta = await tab.evaluate(() => ({allowed: canvasRef.allowed, scales: canvasRef.scales, ignores: canvasRef.ignores.length}));
writeFileSync(resolve(out, 'usvg.json'), JSON.stringify({
    names: usvg.names.map(fileName), extras, failures: usvg.failures, ...meta,
    chrome: browser.version(),
}, null, 1));
console.log(`usvg: ${usvg.names.length} renders, ${usvg.failures.length} renderer failures, ${extras.length} extra cases`);

// Hiragana, katakana, CJK punctuation, kanji from Tokyo place names, Hangul and Latin.
const text = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんがぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽぁぃぅぇぉっゃゅょ' +
    'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲンガギグゲゴザジズゼゾダヂヅデドバビブベボパピプペポァィゥェォッャュョー' +
    '、。「」『』〒々〜・' +
    '東京都千代田区丸の内皇居外苑日比谷公園銀座新橋有楽町大手町神田秋葉原上野浅草両国錦糸町渋谷新宿池袋品川目黒恵比寿原宿代々木駅前通線橋川山谷町村市県道路国際空港病院学校高等中小郵便局警察署消防神社寺教会図書館美術博物劇場ホテル銀行一二三四五六七八九十百千万丁目番地号鷹龍麺鬱' +
    '서울특별시한국어' + 'AgjyMW019';
const glyphs = await tab.evaluate(([families, weights, t]) => canvasRef.glyphs(families, weights, t),
    [['sans-serif', '"Noto Sans CJK JP"'], ['200', '400', '500', '900'], text]);
writeFileSync(resolve(out, 'glyphs-chrome.json'), JSON.stringify(glyphs));
console.log(`glyphs: ${glyphs.filter((x) => x.char).length}`);
for (const t of glyphs.filter((x) => x.timing)) console.log(`  ${t.fontFamily} ${t.fontWeight}: ${t.timing.toFixed(3)} ms/glyph`);

await browser.close();
server.close();
