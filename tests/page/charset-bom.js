'use strict';
// A byte order mark decides, whatever the <meta> says.

test('the byte order mark wins over the meta element', () => {
    assertEqual(document.characterSet, 'UTF-8');
    assertEqual(document.getElementById('text').textContent, 'café € 日本語 \u{1F600}');
    assertEqual(document.firstChild.nodeName, 'html', 'the mark is not part of the text');
    assertEqual(document.title, 'UTF-8 by its byte order mark');
});
