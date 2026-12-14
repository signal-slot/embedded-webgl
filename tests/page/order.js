'use strict';
// tests/page/order.html: when each kind of script runs.

test('scripts run in the order of the HTML standard', () => {
    // An async script runs when it has arrived: where that is in the log is not fixed.
    assert(log.includes('async'), 'the async script ran');
    assert(log.indexOf('async') < log.indexOf('readystatechange complete'), 'the load event waits for the async script');
    assertEqual(log.filter((entry) => entry !== 'async'), [
        'inline 1',
        'blocking 1',
        'inline 2',
        'inline 3: defer means nothing without src',
        'blocking 2',
        'inline 4',
        'readystatechange interactive',
        'deferred 1',
        'module external',
        'module imported',
        'module inline, with imported',
        'deferred 2',
        'DOMContentLoaded',
        'readystatechange complete',
        'load',
    ]);
});

test('the document is complete', () => {
    assertEqual(document.readyState, 'complete');
    assertEqual(document.title, 'The order of scripts');
    assertEqual(document.currentScript, null);
});
