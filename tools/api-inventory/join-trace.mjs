// Joins the static inventory (api-inventory.csv) with the runtime traces
// (runtime-trace-*.csv) into one row per API: where the source references it
// and in which phase a real browser session first called it.
//
// The two sides name owners differently (TypeScript mixin interfaces such as
// CanvasPath or ParentNode vs. the prototype that carries the member in
// Chrome), so the join key is the member name within an API category. A
// member name shared by two interfaces of one category is therefore matched
// together; the "matched" column shows the runtime names behind each match.
//
// Usage: node join-trace.mjs [--data <dir>]

import {readFileSync, writeFileSync, readdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const dataDir = argv.includes('--data') ? resolve(argv[argv.indexOf('--data') + 1]) : resolve(here, '../../docs/research/data');

function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
            else if (c === '"') quoted = false;
            else cell += c;
        } else if (c === '"') quoted = true;
        else if (c === ',') { row.push(cell); cell = ''; }
        else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
        else cell += c;
    }
    const [header, ...body] = rows;
    return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

const PHASES = ['script', 'init', 'idle', 'pan', 'zoom', 'rotate', 'keyboard', 'resize', 'methods', 'remove'];
const STAGE = {script: '初回描画', init: '初回描画', idle: '初回描画', pan: '操作', zoom: '操作', rotate: '操作', keyboard: '操作',
    resize: '操作', methods: '操作', remove: '破棄'};

// Runtime category of an owner name as it appears on Chrome prototypes.
function runtimeCategory(owner, member) {
    // Constructors are recorded without an owner ("new Headers"); classify them by their own name.
    if (owner === '' && /^[A-Z]/.test(member)) owner = member;
    if (/^(WebGL|WEBGL_|EXT_|OES_|KHR_)/.test(owner)) return 'WebGL 2';
    if (/^(OffscreenCanvasRenderingContext2D|CanvasRenderingContext2D|Path2D|ImageData|TextMetrics|CanvasGradient|CanvasPattern)$/.test(owner)) return 'Canvas 2D';
    if (/^(Worker|MessagePort|MessageChannel|MessageEvent)$/.test(owner) || /^(postMessage|structuredClone)$/.test(member)) return 'Worker';
    if (/^(Request|Response|Headers|XMLHttpRequest\w*|Blob|URL|URLSearchParams|ImageBitmap|AbortController|AbortSignal|Cache|CacheStorage|TextDecoder|TextEncoder|ReadableStream\w*)$/.test(owner) ||
        (owner === '' && /^(fetch|createImageBitmap|atob|btoa|caches)$/.test(member))) return 'I/O';
    if (/^(Performance\w*|IdleDeadline)$/.test(owner) ||
        (owner === '' && /^(setTimeout|clearTimeout|setInterval|clearInterval|requestAnimationFrame|cancelAnimationFrame|requestIdleCallback|cancelIdleCallback|queueMicrotask|performance)$/.test(member))) return 'Scheduling';
    if (/^(WebAssembly\b.*|Storage|Navigator|NetworkInformation|Screen|MediaQueryList|Geolocation\w*|Location|WorkerLocation|History|console|Intl\b.*)$/.test(owner) ||
        (owner === '' && /^(localStorage|navigator|screen|matchMedia|location|history|console)$/.test(member))) return 'その他';
    if (/^(WeakRef|FinalizationRegistry)$/.test(owner)) return 'JavaScript組み込み';
    return 'DOM';
}

// "new Foo/2", "Foo.bar(arg) [get]", "fetch(url)" -> {owner, member}
function parseRuntimeApi(api) {
    let s = api;
    const isNew = s.startsWith('new ');
    if (isNew) s = s.slice(4);
    s = s.replace(/\s*\[(get|set|transfer:[^\]]*|no transfer)\]$/, '').replace(/\(.*\)(\/\d+)?$/, '').replace(/\/\d+(:.*)?$/, '').replace(/\(\)$/, '');
    const dot = s.lastIndexOf('.');
    if (isNew) return {owner: '', member: s};
    return dot < 0 ? {owner: '', member: s} : {owner: s.slice(0, dot), member: s.slice(dot + 1)};
}

const traces = readdirSync(dataDir).filter((f) => /^runtime-trace-.*\.csv$/.test(f)).sort();
const styles = traces.map((f) => f.replace(/^runtime-trace-|\.csv$/g, ''));
const runtime = new Map(); // "category\tmember" -> {style: {thread: firstPhase}, names:Set}
const runtimeRows = [];
traces.forEach((file, index) => {
    for (const row of parseCsv(readFileSync(resolve(dataDir, file), 'utf8'))) {
        const {owner, member} = parseRuntimeApi(row.api);
        const category = runtimeCategory(owner, member);
        const first = PHASES.find((p) => Number(row[p]) > 0);
        const key = `${category}\t${member}`;
        const entry = runtime.get(key) ?? {styles: {}, names: new Set()};
        const perStyle = entry.styles[styles[index]] ?? {};
        if (!(row.thread in perStyle) || PHASES.indexOf(first) < PHASES.indexOf(perStyle[row.thread])) perStyle[row.thread] = first;
        entry.styles[styles[index]] = perStyle;
        entry.names.add(owner ? `${owner}.${member}` : member);
        runtime.set(key, entry);
        runtimeRows.push({style: styles[index], thread: row.thread, category, owner, member, api: row.api});
    }
});

const inventory = parseCsv(readFileSync(resolve(dataDir, 'api-inventory.csv'), 'utf8'));
const apis = new Map(); // "category\tapi" -> {uses, bundles:Set, guards:Set, files:Set}
for (const row of inventory) {
    const key = `${row.category}\t${row.api}`;
    const entry = apis.get(key) ?? {uses: 0, bundles: new Set(), guards: new Set(), files: new Set()};
    entry.uses++;
    row.bundle.split('+').forEach((b) => entry.bundles.add(b));
    row.guard.split(' ').filter(Boolean).forEach((g) => entry.guards.add(g));
    entry.files.add(row.file);
    apis.set(key, entry);
}

const stageOf = (perStyle) => {
    if (!perStyle) return '';
    const phases = Object.values(perStyle);
    const earliest = phases.sort((a, b) => PHASES.indexOf(a) - PHASES.indexOf(b))[0];
    return STAGE[earliest];
};

const csvCell = (v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const header = ['category', 'api', 'uses', 'bundle', 'guard', ...styles.flatMap((s) => [`${s}_stage`, `${s}_threads`]), 'matched', 'files'];
const lines = [header.join(',')];
const matchedRuntime = new Set();
const summary = new Map();
for (const key of [...apis.keys()].sort()) {
    const [category, api] = key.split('\t');
    const entry = apis.get(key);
    const member = api.slice(api.lastIndexOf('.') + 1);
    const isConstant = category === 'WebGL 2' && /^[A-Z0-9_]+$/.test(member);
    const hit = isConstant ? undefined : runtime.get(`${category}\t${member}`);
    if (hit) matchedRuntime.add(`${category}\t${member}`);
    const cells = [category, api, entry.uses, [...entry.bundles].sort().join('+'), [...entry.guards].sort().join(' ')];
    for (const style of styles) {
        const perStyle = hit?.styles[style];
        cells.push(isConstant ? '定数' : stageOf(perStyle) || '未呼び出し', perStyle ? Object.keys(perStyle).sort().join('+') : '');
    }
    cells.push(hit ? [...hit.names].sort().join(' ') : '', [...entry.files].sort().slice(0, 4).join(' ') + (entry.files.size > 4 ? ` (+${entry.files.size - 4})` : ''));
    lines.push(cells.map(csvCell).join(','));

    if (category !== 'JavaScript組み込み') {
        const s = summary.get(category) ?? {};
        for (const style of styles) {
            const stage = isConstant ? '定数' : stageOf(hit?.styles[style]) || '未呼び出し';
            s[`${style}\t${stage}`] = (s[`${style}\t${stage}`] ?? 0) + 1;
        }
        summary.set(category, s);
    }
}
writeFileSync(resolve(dataDir, 'api-usage-matrix.csv'), lines.join('\n') + '\n');

// Runtime calls that the static inventory does not explain.
const unmatched = new Map();
for (const row of runtimeRows) {
    if (matchedRuntime.has(`${row.category}\t${row.member}`)) continue;
    const key = `${row.category}\t${row.owner ? row.owner + '.' : ''}${row.member}`;
    const entry = unmatched.get(key) ?? {styles: new Set(), threads: new Set()};
    entry.styles.add(row.style);
    entry.threads.add(row.thread);
    unmatched.set(key, entry);
}
const unmatchedLines = ['category,api,styles,threads'];
for (const key of [...unmatched.keys()].sort()) {
    const [category, api] = key.split('\t');
    const entry = unmatched.get(key);
    unmatchedLines.push([category, api, [...entry.styles].sort().join('+'), [...entry.threads].sort().join('+')].map(csvCell).join(','));
}
writeFileSync(resolve(dataDir, 'api-usage-unmatched.csv'), unmatchedLines.join('\n') + '\n');

for (const style of styles) {
    console.log(`\n${style}`);
    for (const [category, s] of [...summary].sort()) {
        const get = (stage) => s[`${style}\t${stage}`] ?? 0;
        console.log(`  ${category.padEnd(12)} 初回描画 ${String(get('初回描画')).padStart(3)}  操作 ${String(get('操作')).padStart(3)}  破棄 ${String(get('破棄')).padStart(3)}  未呼び出し ${String(get('未呼び出し')).padStart(3)}  定数 ${String(get('定数')).padStart(3)}`);
    }
}
console.log(`\nruntime calls not explained by the static inventory: ${unmatched.size}`);
