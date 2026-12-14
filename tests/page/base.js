'use strict';
// tests/page/base.html: <base href> changes what relative addresses mean, and not the address of the page.

const directory = location.href.replace(/[^/]*$/, '');

test('document.baseURI follows the first <base href>', () => {
    assertEqual(seen.before, true, 'before the element, the base is the address of the document');
    assertEqual(document.baseURI, `${directory}files/lib/`);
    assert(location.href.endsWith('/base.html'), location.href);
    assertEqual(document.URL, location.href);
});

test('scripts, modules, images and links are relative to the base', async () => {
    assertEqual(seen.log, ['classic'], 'files/log.js ran');
    assertEqual(seen.module, {name: 'lib/shapes', meta: `${directory}files/lib/`});
    assertEqual(await seen.inline, 'lib/shapes', 'import() in a classic script of the document');
    assertEqual(await seen.image, '3x2');
    assertEqual(document.getElementById('image').src, `${directory}files/dot.png`);
    assertEqual(document.getElementById('link').href, `${directory}files/lib/user.js`);
});

test('fetch is relative to the base', async () => {
    if (location.protocol === 'file:') return; // fetch does not read files
    assert((await seen.fetched).includes("import {name} from 'shapes'"), 'files/lib/user.js');
    assertEqual(new Request('x').url, `${directory}files/lib/x`);
});
