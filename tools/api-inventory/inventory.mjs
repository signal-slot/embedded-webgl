// Browser/JS API inventory of the Mapbox GL JS TypeScript source.
//
// Uses the TypeScript type checker (the version pinned by the Mapbox source
// tree) to resolve every value-position identifier in the modules reachable
// from the two bundle entry points, and records those whose declaration lives
// in a TypeScript default library (lib.dom, lib.es*, ...) or in
// @types/offscreencanvas. Because resolution is type based, `gl.bindBuffer`
// is attributed to WebGL even though `gl` is a local name.
//
// What this cannot see (reviewed separately, see docs/research/api-inventory.md):
//   - code in node_modules dependencies (only their .d.ts are in the program)
//   - accesses through `any`, computed keys, or strings; these are listed in
//     the "dynamic" output for manual review
//
// Usage: node inventory.mjs [--src <mapbox-gl-js source dir>] [--out <dir>]
// Prerequisite: `npm ci --ignore-scripts` in the source dir.

import {createRequire} from 'node:module';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const argv = process.argv.slice(2);
const option = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? resolve(argv[i + 1]) : fallback;
};
const srcDir = option('--src', resolve(root, 'third_party/mapbox-gl-js/src'));
const outDir = option('--out', resolve(root, 'docs/research/data'));

const ts = createRequire(resolve(srcDir, 'package.json'))('typescript');

const ENTRIES = {main: 'src/index.ts', worker: 'src/source/worker.ts'};

// ---------------------------------------------------------------------------
// Program

const configPath = resolve(srcDir, 'tsconfig.browser.json');
const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {noEmit: true, composite: false, emitDeclarationOnly: false}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
});
const program = ts.createProgram({rootNames: parsed.fileNames, options: parsed.options});
const checker = program.getTypeChecker();
const rel = (fileName) => relative(srcDir, fileName);

// ---------------------------------------------------------------------------
// Reachability from the bundle entry points (value imports only)

function importsOf(sourceFile) {
    const result = []; // {specifier, lazy}
    const visit = (node) => {
        if (ts.isImportDeclaration(node)) {
            const clause = node.importClause;
            let typeOnly = false;
            if (clause) {
                typeOnly = clause.isTypeOnly || clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
                if (!typeOnly && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
                    const elements = clause.namedBindings.elements;
                    typeOnly = elements.length > 0 && elements.every((e) => e.isTypeOnly);
                }
            }
            if (!typeOnly) result.push({specifier: node.moduleSpecifier.text, lazy: false});
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
            result.push({specifier: node.moduleSpecifier.text, lazy: false});
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
            result.push({specifier: node.arguments[0].text, lazy: true});
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return result;
}

// reach: fileName -> 'eager' | 'lazy' (lazy = only via dynamic import())
function reachableFrom(entry) {
    const reach = new Map();
    const queue = [[resolve(srcDir, entry), 'eager']];
    while (queue.length) {
        const [fileName, mode] = queue.pop();
        const previous = reach.get(fileName);
        if (previous === 'eager' || previous === mode) continue;
        reach.set(fileName, mode);
        const sourceFile = program.getSourceFile(fileName);
        if (!sourceFile || fileName.includes('/node_modules/')) continue;
        for (const {specifier, lazy} of importsOf(sourceFile)) {
            const resolved = ts.resolveModuleName(specifier, fileName, parsed.options, ts.sys).resolvedModule;
            if (!resolved) continue;
            queue.push([resolved.resolvedFileName, lazy || mode === 'lazy' ? 'lazy' : 'eager']);
        }
    }
    return reach;
}

const reach = {};
for (const [name, entry] of Object.entries(ENTRIES)) reach[name] = reachableFrom(entry);

const bundleOf = (fileName) => {
    const tags = [];
    for (const name of Object.keys(ENTRIES)) {
        const mode = reach[name].get(fileName);
        if (mode) tags.push(mode === 'lazy' ? `${name}(lazy)` : name);
    }
    return tags.join('+');
};

// ---------------------------------------------------------------------------
// Classification

const WINDOW_OWNERS = new Set(['', 'Window', 'WindowOrWorkerGlobalScope', 'WindowEventHandlers', 'GlobalEventHandlers',
    'AnimationFrameProvider', 'WindowLocalStorage', 'WindowSessionStorage', 'DedicatedWorkerGlobalScope', 'WorkerGlobalScope',
    'globalThis']);

const RULES = [
    ['WebGL 2', /^(WebGL|WEBGL_|EXT_|OES_|KHR_|OVR_)/],
    ['Canvas 2D', /^(CanvasRenderingContext2D|OffscreenCanvasRenderingContext2D|Canvas(?!CaptureMediaStreamTrack)[A-Z]\w*|ImageData|TextMetrics|Path2D|ImageBitmapRenderingContext)$/],
    ['Worker', /^(Worker|SharedWorker|AbstractWorker|MessagePort|MessageChannel|MessageEvent|MessageEventTarget|BroadcastChannel|importScripts|postMessage|structuredClone|Transferable|ServiceWorker\w*)$/],
    ['I/O', /^(fetch|Request|Response|Headers|Body|XMLHttpRequest\w*|Blob|File|FileReader|URL|URLSearchParams|ImageBitmap|createImageBitmap|AbortController|AbortSignal|Cache|CacheStorage|caches|ReadableStream\w*|WritableStream\w*|TextDecoder\w*|TextEncoder\w*|ImageDecoder|VideoFrame|DecompressionStream|CompressionStream|FormData|ProgressEvent|atob|btoa|ReferrerPolicy)$/],
    ['Scheduling', /^(setTimeout|clearTimeout|setInterval|clearInterval|requestAnimationFrame|cancelAnimationFrame|requestIdleCallback|cancelIdleCallback|queueMicrotask|performance|Performance\w*|scheduler|Scheduler)$/],
    ['その他', /^(WebAssembly|crypto|Crypto|SubtleCrypto|CryptoKey|Storage|localStorage|sessionStorage|indexedDB|IDB\w*|navigator|Navigator\w*|UserAgentData|NavigatorUAData|Geolocation\w*|Permissions|Screen\w*|screen|Notification|WakeLock\w*|DeviceOrientationEvent|DeviceMotionEvent|XR\w*|GPU\w*|console|Console|location|Location|History|history|matchMedia|MediaQueryList\w*)$/],
];

function classify(lib, owner, name) {
    if (/^lib\.(es\d|es5|esnext|decorators)/.test(lib)) return 'JavaScript組み込み';
    const key = WINDOW_OWNERS.has(owner) ? name : owner;
    for (const [category, pattern] of RULES) {
        if (pattern.test(key)) return category;
    }
    if (owner === 'WebAssembly' || /^WebAssembly\./.test(owner)) return 'その他';
    return 'DOM';
}

const editionOf = (lib) => {
    const m = /^lib\.(es5|es\d{4}|esnext)/.exec(lib);
    return m ? m[1].toUpperCase() : '';
};

// ---------------------------------------------------------------------------
// Walk

function libOf(declaration) {
    const sourceFile = declaration.getSourceFile();
    if (program.isSourceFileDefaultLibrary(sourceFile)) return sourceFile.fileName.replace(/^.*\//, '').replace(/\.d\.ts$/, '');
    if (sourceFile.fileName.includes('/@types/offscreencanvas/')) return 'types.offscreencanvas';
    return null;
}

function ownerOf(symbol) {
    const names = [];
    for (let p = symbol.parent; p; p = p.parent) {
        const n = p.getName();
        if (n === '__global' || n === 'globalThis' || n.startsWith('"')) break;
        names.unshift(n);
    }
    // Members declared in an anonymous type (`declare var X: { ... }`) or seen
    // through a union/intersection have no named parent symbol; fall back to
    // the syntactic container of the declaration.
    if (names.length === 0 || names[0] === '__type') {
        for (const d of symbol.declarations ?? []) {
            for (let n = d.parent; n; n = n.parent) {
                if ((ts.isInterfaceDeclaration(n) || ts.isVariableDeclaration(n) || ts.isClassDeclaration(n) ||
                    ts.isModuleDeclaration(n) || ts.isTypeAliasDeclaration(n)) && n.name) {
                    return n.name.getText();
                }
                if (ts.isSourceFile(n)) break;
            }
        }
        return '';
    }
    return names.join('.');
}

function enclosing(node) {
    const parts = [];
    for (let n = node.parent; n; n = n.parent) {
        if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n) ||
            ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
            if (n.name) parts.unshift(n.name.getText());
        } else if (ts.isConstructorDeclaration(n)) {
            parts.unshift('constructor');
        } else if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.parent &&
            (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent) || ts.isPropertyDeclaration(n.parent)) && n.parent.name) {
            parts.unshift(n.parent.name.getText());
        }
    }
    return parts.join('.') || '(module)';
}

// How the access is guarded, as a hint for the required/conditional review.
function guardOf(node, name) {
    const guards = new Set();
    let child = node;
    for (let n = node.parent; n; child = n, n = n.parent) {
        if (ts.isTypeOfExpression(n) && child === node) guards.add('typeof');
        if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isCallExpression(n)) && n.questionDotToken) guards.add('?.');
        if (ts.isTryStatement(n) && n.tryBlock === child) guards.add('try');
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword) guards.add('in');
        if ((ts.isIfStatement(n) || ts.isConditionalExpression(n)) && (n.expression ?? n.condition) !== child) {
            const condition = (n.expression ?? n.condition).getText();
            if (new RegExp(`\\b${name.replace(/[$]/g, '\\$')}\\b`).test(condition)) guards.add('if');
        }
        if (ts.isFunctionLike(n) || ts.isSourceFile(n)) break;
    }
    return [...guards].join(' ');
}

const isDeclarationName = (node) => {
    const p = node.parent;
    return p && p.name === node && !ts.isPropertyAccessExpression(p) && !ts.isQualifiedName(p) &&
        !ts.isShorthandPropertyAssignment(p);
};

const GLOBAL_OBJECTS = new Set(['window', 'self', 'globalThis', 'document', 'navigator']);
const rows = [];
const dynamic = [];

function rootIdentifier(expression) {
    let e = expression;
    while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e) ||
        ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) e = e.expression;
    return ts.isIdentifier(e) ? e.text : '';
}

function fromLib(type) {
    const symbol = type.aliasSymbol ?? type.getSymbol();
    if (!symbol || !symbol.declarations) return null;
    for (const d of symbol.declarations) {
        const lib = libOf(d);
        if (lib) return {lib, name: symbol.getName()};
    }
    return null;
}

function walk(sourceFile, bundle) {
    const file = rel(sourceFile.fileName);
    const position = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const visit = (node) => {
        // Types are erased at build time and create no runtime dependency.
        if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
            ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.isTypeOnly)) {
            if (!ts.isExpressionWithTypeArguments(node)) return;
        }
        if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) return;

        if (ts.isIdentifier(node) && !isDeclarationName(node)) {
            let symbol = checker.getSymbolAtLocation(node);
            if (symbol && ts.isShorthandPropertyAssignment(node.parent)) {
                symbol = checker.getShorthandAssignmentValueSymbol(node.parent) ?? symbol;
            }
            if (symbol && symbol.declarations) {
                let lib = null;
                for (const d of symbol.declarations) {
                    lib = libOf(d);
                    if (lib) break;
                }
                if (lib) {
                    const owner = ownerOf(symbol);
                    const name = symbol.getName();
                    rows.push({
                        category: classify(lib, owner, name),
                        api: owner ? `${owner}.${name}` : name,
                        lib,
                        edition: editionOf(lib),
                        bundle,
                        file,
                        line: position(node),
                        caller: enclosing(node),
                        guard: guardOf(node, name),
                    });
                }
            }
        }

        // Dynamic accesses that the symbol-based pass cannot attribute.
        if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression) &&
            !ts.isNumericLiteral(node.argumentExpression)) {
            const objectType = checker.getTypeAtLocation(node.expression);
            const lib = fromLib(objectType);
            const isArrayLike = lib && /Array$|^(String|Map|Set|Object|Function|Arguments|IArguments|NodeList\w*|HTMLCollection\w*|DOMTokenList|TouchList|FileList)$/.test(lib.name) &&
                !/^lib\.dom/.test(lib.lib) || (lib && /^(NodeList\w*|HTMLCollection\w*|TouchList|FileList|DOMTokenList|Uint8ClampedArray|ImageDataArray)$/.test(lib.name));
            if (lib && !isArrayLike && !/^lib\.es/.test(lib.lib)) {
                dynamic.push({kind: 'computed key on platform object', type: lib.name, bundle, file, line: position(node), caller: enclosing(node), text: node.getText(sourceFile).slice(0, 120)});
            } else if (GLOBAL_OBJECTS.has(rootIdentifier(node.expression)) && node.expression.kind === ts.SyntaxKind.Identifier) {
                dynamic.push({kind: 'computed key on global object', type: rootIdentifier(node.expression), bundle, file, line: position(node), caller: enclosing(node), text: node.getText(sourceFile).slice(0, 120)});
            }
        }
        if (ts.isPropertyAccessExpression(node) && GLOBAL_OBJECTS.has(rootIdentifier(node.expression))) {
            const objectType = checker.getTypeAtLocation(node.expression);
            if (objectType.flags & ts.TypeFlags.Any) {
                dynamic.push({kind: 'property of any-typed global chain', type: 'any', bundle, file, line: position(node), caller: enclosing(node), text: node.getText(sourceFile).slice(0, 120)});
            }
        }
        if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && node.type.kind === ts.SyntaxKind.AnyKeyword &&
            GLOBAL_OBJECTS.has(rootIdentifier(node.expression))) {
            dynamic.push({kind: 'global cast to any', type: 'any', bundle, file, line: position(node), caller: enclosing(node), text: node.getText(sourceFile).slice(0, 120)});
        }

        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
}

const files = [];
for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile || sourceFile.fileName.includes('/node_modules/')) continue;
    const bundle = bundleOf(sourceFile.fileName);
    if (!bundle) continue;
    files.push({file: rel(sourceFile.fileName), bundle});
    walk(sourceFile, bundle);
}

// Dependencies that are bundled but not analysed (JS in node_modules).
const dependencies = new Map();
for (const name of Object.keys(ENTRIES)) {
    for (const [fileName, mode] of reach[name]) {
        const m = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(fileName);
        if (!m) continue;
        const entry = dependencies.get(m[1]) ?? new Set();
        entry.add(mode === 'lazy' ? `${name}(lazy)` : name);
        dependencies.set(m[1], entry);
    }
}

// ---------------------------------------------------------------------------
// Output

const csvCell = (v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const toCsv = (records, columns) => [columns.join(','), ...records.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n';

rows.sort((a, b) => a.category.localeCompare(b.category) || a.api.localeCompare(b.api) || a.file.localeCompare(b.file) || a.line - b.line);
dynamic.sort((a, b) => a.kind.localeCompare(b.kind) || a.file.localeCompare(b.file) || a.line - b.line);
files.sort((a, b) => a.file.localeCompare(b.file));

mkdirSync(outDir, {recursive: true});
writeFileSync(resolve(outDir, 'api-inventory.csv'), toCsv(rows, ['category', 'api', 'lib', 'edition', 'bundle', 'file', 'line', 'caller', 'guard']));
writeFileSync(resolve(outDir, 'api-inventory-dynamic.csv'), toCsv(dynamic, ['kind', 'type', 'bundle', 'file', 'line', 'caller', 'text']));
writeFileSync(resolve(outDir, 'api-inventory-files.csv'), toCsv(files, ['file', 'bundle']));
writeFileSync(resolve(outDir, 'api-inventory-dependencies.csv'),
    toCsv([...dependencies].sort().map(([name, tags]) => ({package: name, bundle: [...tags].sort().join('+')})), ['package', 'bundle']));

const byCategory = new Map();
for (const r of rows) {
    const entry = byCategory.get(r.category) ?? {uses: 0, apis: new Set()};
    entry.uses++;
    entry.apis.add(r.api);
    byCategory.set(r.category, entry);
}
console.log(`typescript ${ts.version}; analysed ${files.length} source files`);
for (const [category, {uses, apis}] of [...byCategory].sort()) {
    console.log(`  ${category.padEnd(20)} ${String(apis.size).padStart(5)} APIs ${String(uses).padStart(6)} uses`);
}
console.log(`  dynamic accesses for review: ${dynamic.length}`);
console.log(`  bundled dependencies not analysed: ${dependencies.size}`);
console.log(`written to ${outDir}`);
