// Evaluates files in a bare V8 context
// (node:vm, which exposes ECMAScript built-ins only - no Web or Node APIs),
// stubbing globals reported as "not defined", and measures compile time, the
// code cache and the heap.
//
// Usage: node [--jitless] --expose-gc load.mjs [--print EXPR]... PRELUDE FILE...

import {readFileSync} from 'node:fs';
import {basename} from 'node:path';
import vm from 'node:vm';
import v8 from 'node:v8';

const args = process.argv.slice(2);
const prints = [];
while (args[0] === '--print') { args.shift(); prints.push(args.shift()); }
const [preludePath, ...files] = args;
const prelude = readFileSync(preludePath, 'utf8');
const used = () => { globalThis.gc?.(); return v8.getHeapStatistics().used_heap_size; };
const ms = (f) => { const t = performance.now(); const r = f(); return [performance.now() - t, r]; };

for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const stubs = [];
    let context, failure, compileMs, runMs, heapBefore, heapAfter, script;
    for (;;) {
        failure = undefined;
        context = vm.createContext({});
        context.__stubNames = vm.runInContext(JSON.stringify(stubs), context);
        vm.runInContext('var console = {log() {}, warn() {}, error() {}}; var performance = {now() { return 0; }};', context);
        vm.runInContext(prelude, context, {filename: 'prelude'});
        heapBefore = used();
        try {
            [compileMs, script] = ms(() => new vm.Script(source, {filename: basename(file)}));
            [runMs] = ms(() => script.runInContext(context));
        } catch (e) {
            failure = e;
        }
        heapAfter = used();
        const m = failure && failure.name === 'ReferenceError' && /^([\w$]+) is not defined$/.exec(failure.message);
        if (!m || stubs.includes(m[1])) break;
        stubs.push(m[1]);
    }
    console.log(`${basename(file)}: ${failure ? 'FAIL ' + failure.name + ': ' + failure.message : 'OK'}`);
    if (failure) continue;
    console.log(`  compile ${compileMs.toFixed(1)} ms, run ${runMs.toFixed(1)} ms, heap +${((heapAfter - heapBefore) / 1024).toFixed(0)} KB`);
    console.log(`  stubbed globals (${stubs.length}): ${stubs.join(' ')}`);

    // Code cache: produced after execution so that it holds the functions that ran.
    const [writeMs, cache] = ms(() => script.createCachedData());
    const context2 = vm.createContext({});
    context2.__stubNames = vm.runInContext(JSON.stringify(stubs), context2);
    vm.runInContext('var console = {log() {}, warn() {}, error() {}}; var performance = {now() { return 0; }};', context2);
    vm.runInContext(prelude, context2);
    const [readMs, cached] = ms(() => new vm.Script(source, {filename: basename(file), cachedData: cache}));
    const [run2Ms] = ms(() => cached.runInContext(context2));
    console.log(`  code cache ${(cache.length / 1024).toFixed(0)} KB (write ${writeMs.toFixed(1)} ms), ` +
        `compile with cache ${readMs.toFixed(1)} ms (rejected: ${cached.cachedDataRejected}), run ${run2Ms.toFixed(1)} ms`);
    for (const expression of prints) {
        let value;
        try { value = String(vm.runInContext(expression, context2)); } catch (e) { value = 'threw ' + e; }
        console.log(`  ${expression} = ${value}`);
    }
}
