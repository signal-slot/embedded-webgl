'use strict';
// The document is windows-1252, as its <meta> says.  (The file is not UTF-8.)

test('the text is decoded as windows-1252', () => {
    assertEqual(document.characterSet, 'windows-1252');
    assertEqual(document.getElementById('text').textContent, 'café € “quoted”');
});

test('a classic script without a charset of its own is decoded as the document', () => {
    assertEqual(fromScript, 'déjà vu');
});
