'use strict';
// UTF-16 with a byte order mark.

test('the text is decoded as UTF-16LE', () => {
    assertEqual(document.characterSet, 'UTF-16LE');
    assertEqual(document.title, 'UTF-16');
    assertEqual(document.getElementById('text').textContent, 'café € 日本語 \u{1F600}');
});
