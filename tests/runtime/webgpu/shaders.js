// GPUShaderModule: WGSL, and what getCompilationInfo() says of an error.
'use strict';

test('a good shader has no messages', async () => {
    const device = await newDevice();
    let module;
    await valid(device, () => {
        module = device.createShaderModule({label: 'good', code: '@vertex fn main() -> @builtin(position) vec4f { return vec4f(0, 0, 0, 1); }'});
    });
    assert(module instanceof GPUShaderModule, 'a GPUShaderModule');
    assertEqual(module.label, 'good');
    const info = await module.getCompilationInfo();
    assert(info instanceof GPUCompilationInfo, 'a GPUCompilationInfo');
    assertEqual(info.messages.length, 0);
    assert(Object.isFrozen(info.messages), 'frozen');
});

test('a syntax error is a validation error, with its place in getCompilationInfo()', async () => {
    const device = await newDevice();
    // The error is the unknown name on line 3, which starts at column 12.
    const code = '@fragment fn main() -> @location(0) vec4f {\n    let a = 1.0;\n    return nothing;\n}\n';
    let module;
    const error = await scoped(device, () => { module = device.createShaderModule({code}); });
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
    const info = await module.getCompilationInfo();
    assertEqual(info.messages.length, 1);
    const message = info.messages[0];
    assert(message instanceof GPUCompilationMessage, 'a GPUCompilationMessage');
    assertEqual(message.type, 'error');
    assert(message.message.includes('nothing'), `the message names the problem: ${message.message}`);
    assertEqual([message.lineNum, message.linePos], [3, 12]);
    assertEqual([message.offset, message.length], [code.indexOf('nothing'), 'nothing'.length]);
});

test('the place of an error counts UTF-16 units', async () => {
    const device = await newDevice();
    // The comment holds a character outside the basic plane (2 units) and one of 3 bytes in UTF-8.
    const code = '/* \u{1F600} あ */ fn f() -> f32 { return missing; }';
    let module;
    await scoped(device, () => { module = device.createShaderModule({code}); });
    const message = (await module.getCompilationInfo()).messages[0];
    assertEqual([message.lineNum, message.linePos, message.offset, message.length], [1, code.indexOf('missing') + 1, code.indexOf('missing'), 7]);
});

test('an error of the type checker has a place too', async () => {
    const device = await newDevice();
    const code = 'fn f() -> f32 {\n  return 1u;\n}';
    let module;
    const error = await scoped(device, () => { module = device.createShaderModule({code}); });
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
    const messages = (await module.getCompilationInfo()).messages;
    assertEqual(messages.length, 1);
    assertEqual([messages[0].type, messages[0].lineNum], ['error', 2]);
});

test('a pipeline from a broken shader is a validation error, not a crash', async () => {
    const device = await newDevice();
    let module;
    await scoped(device, () => { module = device.createShaderModule({code: 'this is not WGSL'}); });
    const error = await scoped(device, () => device.createComputePipeline({layout: 'auto', compute: {module}}));
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
});
