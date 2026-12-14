'use strict';
// An encoding this runtime does not decode: the document is read as UTF-8 (docs/compatibility.md).

test('the document loads, as UTF-8', () => {
    assertEqual(document.characterSet, 'UTF-8');
    assertEqual(document.title, 'Shift_JIS');
    assert(document.getElementById('text').textContent.startsWith('ascii '), 'the ASCII part is right');
});
