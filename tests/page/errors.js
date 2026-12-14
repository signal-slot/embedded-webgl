'use strict';
// tests/page/errors.html: a script that fails does not stop the scripts after it,
// and the scripts that must not run do not.

test('the scripts after a failed one run; nomodule and unknown types do not', () => {
    assertEqual(seen.ran, ['throws', 'after-throw', 'external-throws', 'typed', 'legacy', 'empty-type', 'for-window',
        'module-throws', 'nomodule-module', 'last']);
});

test('an exception or a syntax error is an error event of the window', () => {
    assertEqual(seen.windowErrors.map(({name, message}) => (name === 'SyntaxError' ? name : message)), [
        'Uncaught RangeError: thrown by an inline script',
        'SyntaxError',
        'Uncaught Error: thrown by an external script',
        'Uncaught TypeError: thrown by a module',
        'SyntaxError',
    ]);
    assertEqual(seen.rejections, []);
});

test('the stack of an error names the document and its line', () => {
    // The lines of <script id="throws"> and of the `throw` in <script id="module-throws"> in errors.html.
    const where = seen.windowErrors.filter(({name}) => name !== 'SyntaxError').map((error) => error.where);
    assertEqual(where, ['errors.html:17', 'throws.js:2', 'errors.html:23']);
});

test('no script failed to arrive', () => {
    assertEqual(seen.elementEvents, ['load external-throws']);
});
