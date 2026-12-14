'use strict';
// tests/page/importmap.html: <script type="importmap"> of the document.

test('the modules of the document resolve by its import map', () => {
    assertEqual(seen.static, {name: 'shapes', which: 'lib/shapes', sameModule: true, meta: true});
});

test('import() in a classic script uses the map too', async () => {
    assertEqual(await seen.dynamic, 'shapes');
});

test('a second map adds its rules and does not change the first', () => {
    assertEqual(seen.second, {shapes: 'shapes', second: 'lib/shapes'});
});

test('a map that cannot be parsed is reported, and the scripts after it run', () => {
    assertEqual(seen.errors.length, 1, JSON.stringify(seen.errors));
    assert(/SyntaxError|JSON/.test(seen.errors[0]), seen.errors[0]);
    assertEqual(seen.unknown, 'TypeError');
});
