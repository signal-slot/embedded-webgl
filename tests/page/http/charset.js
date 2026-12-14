// page: /pages/charset-meta.html?charset=utf-8
'use strict';
// The Content-Type of the answer wins over the <meta> of the document.
// The document is windows-1252; read as UTF-8, its bytes above 0x7F are errors.

test('the encoding of the answer is used', () => {
    assertEqual(document.characterSet, 'UTF-8');
    assertEqual(document.getElementById('text').textContent, 'caf\uFFFD \uFFFD \uFFFDquoted\uFFFD');
    assertEqual(document.title, 'windows-1252, by a meta element');
});
