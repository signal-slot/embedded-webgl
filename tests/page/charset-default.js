'use strict';
// A document that names no encoding is UTF-8.

test('the text is decoded as UTF-8', () => {
    assertEqual([document.characterSet, document.charset, document.inputEncoding], ['UTF-8', 'UTF-8', 'UTF-8']);
    assertEqual(document.getElementById('text').textContent, 'café € 日本語 \u{1F600}');
});
