// Minimal test harness for scripts run by mbgl-run.  A test file calls
// test(name, fn) any number of times; fn may be async.  The process exits
// with 0 when every test passes.
'use strict';
(function () {
    const tests = [];
    globalThis.test = (name, fn) => { tests.push({name, fn}); };
    globalThis.assert = (condition, message) => { if (!condition) throw new Error(`assertion failed: ${message || ''}`); };
    globalThis.assertEqual = (actual, expected, message) => {
        const a = JSON.stringify(actual), e = JSON.stringify(expected);
        if (a !== e) throw new Error(`${message ? message + ': ' : ''}expected ${e}, got ${a}`);
    };
    globalThis.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Runs after the test file has been evaluated.
    setTimeout(async () => {
        let failed = 0;
        for (const {name, fn} of tests) {
            try {
                await fn();
                console.log(`ok - ${name}`);
            } catch (error) {
                failed++;
                console.error(`not ok - ${name}\n${error.stack || error}`);
            }
        }
        console.log(`${tests.length - failed}/${tests.length} passed`);
        __runner.quit(failed || tests.length === 0 ? 1 : 0);
    }, 0);
})();
