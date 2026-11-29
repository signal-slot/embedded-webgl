// Bundle-level cross-check for the source-level inventory: lists every free
// (undeclared) identifier in the distributed bundles, i.e. every global the
// shipped code can reference, including code from node_modules dependencies
// that inventory.mjs does not analyse.
//
// Usage: node bundle-globals.mjs [--out <dir>] [bundle.js ...]

import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {basename, dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'acorn';
import detect from 'acorn-globals';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const argv = process.argv.slice(2);
let outDir = resolve(root, 'docs/research/data');
const outIndex = argv.indexOf('--out');
if (outIndex >= 0) outDir = resolve(argv.splice(outIndex, 2)[1]);
const dist = resolve(root, 'third_party/mapbox-gl-js/npm/dist');
const bundles = argv.length ? argv.map((a) => resolve(a)) : ['mapbox-gl.js', 'mapbox-gl-csp.js', 'mapbox-gl-csp-worker.js'].map((f) => resolve(dist, f));

const counts = new Map(); // name -> {bundle: count}
for (const path of bundles) {
    const ast = parse(readFileSync(path, 'utf8'), {ecmaVersion: 'latest', sourceType: 'script', locations: true});
    for (const {name, nodes} of detect(ast)) {
        const entry = counts.get(name) ?? {};
        entry[basename(path)] = nodes.length;
        counts.set(name, entry);
    }
}

const names = bundles.map((p) => basename(p));
const lines = [['global', ...names].join(',')];
for (const name of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
    lines.push([name, ...names.map((n) => counts.get(name)[n] ?? 0)].join(','));
}
mkdirSync(outDir, {recursive: true});
writeFileSync(resolve(outDir, 'bundle-globals.csv'), lines.join('\n') + '\n');
console.log(`${counts.size} free identifiers across ${names.length} bundles -> ${outDir}/bundle-globals.csv`);
