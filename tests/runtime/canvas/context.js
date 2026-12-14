'use strict';
// Canvas 2D on QPainter.  Runs in a window and, with --worker, in a worker.

const pixel = (ctx, x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
const near = (actual, expected, tolerance, message) => {
    const ok = actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
    if (!ok) throw new Error(`${message ?? ''} expected ${JSON.stringify(expected)} ±${tolerance}, got ${JSON.stringify(actual)}`);
};
const make = (width = 32, height = 32) => new OffscreenCanvas(width, height).getContext('2d', {willReadFrequently: true});

test('an OffscreenCanvas gives one 2D context, and nothing else', () => {
    const canvas = new OffscreenCanvas(255 / 3, 1);
    assertEqual([canvas.width, canvas.height], [85, 1]);
    const ctx = canvas.getContext('2d');
    assert(ctx instanceof OffscreenCanvasRenderingContext2D && ctx.canvas === canvas && canvas.getContext('2d') === ctx, 'context');
    assertEqual(canvas.getContext('webgl2'), null);
    let threw = false;
    try { new OffscreenCanvasRenderingContext2D(); } catch { threw = true; }
    assert(threw, 'illegal constructor');
});

test('opaque colours read back exactly (the check Mapbox GL JS makes for fingerprint noise)', () => {
    const canvas = new OffscreenCanvas(85, 1), ctx = canvas.getContext('2d', {willReadFrequently: true});
    let inc = 0;
    for (let i = 0; i < canvas.width; ++i) {
        ctx.fillStyle = `rgba(${inc++},${inc++},${inc++}, 255)`;
        ctx.fillRect(i, 0, 1, 1);
    }
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    inc = 0;
    for (let i = 0; i < data.length; ++i) {
        if (i % 4 === 3) assertEqual(data[i], 255);
        else assertEqual(data[i], inc++, `byte ${i}`);
    }
});

test('fillStyle parses CSS colours and reports them as a browser does', () => {
    const ctx = make();
    const cases = [['red', '#ff0000'], ['#0f0', '#00ff00'], ['#0000ff80', 'rgba(0, 0, 255, 0.502)'], ['rgb(10, 20, 30)', '#0a141e'],
        ['rgba(10,20,30,0.5)', 'rgba(10, 20, 30, 0.5)'], ['rgb(10 20 30 / 50%)', 'rgba(10, 20, 30, 0.5)'], ['hsl(120, 100%, 50%)', '#00ff00'],
        ['transparent', 'rgba(0, 0, 0, 0)'], ['  Black ', '#000000']];
    for (const [input, expected] of cases) {
        ctx.fillStyle = input;
        assertEqual(ctx.fillStyle, expected, input);
    }
    ctx.fillStyle = '#123456';
    for (const bad of ['no-such-colour', '#12', 'rgb(1,2)', '', 5, null]) ctx.fillStyle = bad;
    assertEqual(ctx.fillStyle, '#123456', 'an invalid value is ignored');
});

test('translucent fills blend, and getImageData un-premultiplies', () => {
    const ctx = make();
    ctx.fillStyle = 'rgba(255, 0, 0, 0.5)';
    ctx.fillRect(0, 0, 8, 8);
    near(pixel(ctx, 2, 2), [255, 0, 0, 128], 1);
    ctx.fillStyle = 'rgba(0, 0, 255, 0.5)';
    ctx.fillRect(0, 0, 8, 8);
    near(pixel(ctx, 2, 2), [85, 0, 170, 191], 2);
    assertEqual(pixel(ctx, 20, 20), [0, 0, 0, 0]);
});

test('getImageData pads what lies outside the canvas with transparent pixels', () => {
    const ctx = make(4, 4);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 4, 4);
    const image = ctx.getImageData(-2, -2, 8, 8);
    assert(image instanceof ImageData && image.data instanceof Uint8ClampedArray, 'ImageData');
    assertEqual([image.width, image.height, image.data.length], [8, 8, 256]);
    const at = (x, y) => Array.from(image.data.slice((y * 8 + x) * 4, (y * 8 + x) * 4 + 4));
    assertEqual([at(0, 0), at(1, 5), at(2, 2), at(5, 5), at(6, 6)], [[0, 0, 0, 0], [0, 0, 0, 0], [255, 255, 255, 255], [255, 255, 255, 255], [0, 0, 0, 0]]);
    let name = '';
    try { ctx.getImageData(0, 0, 0, 1); } catch (e) { name = e.name; }
    assertEqual(name, 'IndexSizeError');
});

test('putImageData writes pixels as they are, ignoring the state', () => {
    const ctx = make(8, 8);
    ctx.fillStyle = '#00f';
    ctx.fillRect(0, 0, 8, 8);
    ctx.globalAlpha = 0.5;
    ctx.translate(100, 100);
    const image = new ImageData(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 0, 0, 9, 9, 9, 255]), 2, 2);
    ctx.putImageData(image, 3, 3);
    assertEqual(pixel(ctx, 3, 3), [255, 0, 0, 255]);
    near(pixel(ctx, 4, 3), [0, 255, 0, 128], 1);
    assertEqual([pixel(ctx, 3, 4), pixel(ctx, 4, 4), pixel(ctx, 5, 5)], [[0, 0, 0, 0], [9, 9, 9, 255], [0, 0, 255, 255]]);
});

test('assigning a size clears the canvas and resets the state', () => {
    const ctx = make(8, 8);
    ctx.fillStyle = '#f00';
    ctx.lineWidth = 5;
    ctx.translate(3, 3);
    ctx.save();
    ctx.fillRect(0, 0, 2, 2);
    ctx.canvas.width = 8;
    assertEqual([ctx.fillStyle, ctx.lineWidth, ctx.getTransform().e, pixel(ctx, 4, 4)], ['#000000', 1, 0, [0, 0, 0, 0]]);
    ctx.canvas.width = 16;
    assertEqual(ctx.getImageData(0, 0, 16, 8).data.length, 16 * 8 * 4);
});

test('save and restore keep the whole state', () => {
    const ctx = make();
    ctx.fillStyle = '#ff0000';
    ctx.globalAlpha = 0.25;
    ctx.lineWidth = 3;
    ctx.setLineDash([1, 2, 3]);
    ctx.setTransform(2, 0, 0, 2, 5, 6);
    ctx.save();
    ctx.fillStyle = '#00ff00';
    ctx.globalAlpha = 1;
    ctx.lineWidth = 7;
    ctx.setLineDash([]);
    ctx.resetTransform();
    ctx.globalCompositeOperation = 'destination-in';
    ctx.restore();
    const m = ctx.getTransform();
    assertEqual([ctx.fillStyle, ctx.globalAlpha, ctx.lineWidth, ctx.getLineDash(), [m.a, m.b, m.c, m.d, m.e, m.f], ctx.globalCompositeOperation],
        ['#ff0000', 0.25, 3, [1, 2, 3, 1, 2, 3], [2, 0, 0, 2, 5, 6], 'source-over']);
    ctx.fillRect(0, 0, 1, 1); // drawn at (5, 6) to (7, 8) with alpha 0.25
    near(pixel(ctx, 6, 7), [255, 0, 0, 64], 1);
    assertEqual(pixel(ctx, 1, 1), [0, 0, 0, 0]);
    ctx.restore(); // nothing left to restore
});

test('properties ignore values they do not accept', () => {
    const ctx = make();
    ctx.lineWidth = 0; ctx.lineWidth = -1; ctx.lineWidth = NaN; ctx.lineWidth = Infinity;
    ctx.globalAlpha = 2; ctx.globalAlpha = -0.1;
    ctx.lineCap = 'pointy'; ctx.lineJoin = 'sharp'; ctx.globalCompositeOperation = 'nonsense'; ctx.textAlign = 'middle';
    ctx.textBaseline = 'center'; ctx.font = 'not a font'; ctx.miterLimit = 0;
    assertEqual([ctx.lineWidth, ctx.globalAlpha, ctx.lineCap, ctx.lineJoin, ctx.globalCompositeOperation, ctx.textAlign, ctx.textBaseline, ctx.font, ctx.miterLimit],
        [1, 1, 'butt', 'miter', 'source-over', 'start', 'alphabetic', '10px sans-serif', 10]);
    ctx.setLineDash([1, -1]);
    assertEqual(ctx.getLineDash(), []);
});

test('the current path is transformed as it is built', () => {
    const ctx = make(40, 40);
    ctx.translate(10, 10);
    ctx.beginPath();
    ctx.rect(0, 0, 10, 10); // device (10,10)-(20,20)
    ctx.resetTransform();
    ctx.translate(100, 100); // must not move the path
    ctx.fillStyle = '#f00';
    ctx.fill();
    assertEqual([pixel(ctx, 15, 15), pixel(ctx, 5, 5), pixel(ctx, 25, 25)], [[255, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0]]);
});

test('fill rules: nonzero fills a hole that evenodd leaves', () => {
    const draw = (rule) => {
        const ctx = make(30, 30);
        ctx.beginPath();
        ctx.rect(0, 0, 30, 30);
        ctx.rect(10, 10, 10, 10);
        ctx.fill(rule);
        return pixel(ctx, 15, 15)[3];
    };
    assertEqual([draw(), draw('nonzero'), draw('evenodd')], [255, 255, 0]);
});

test('curves and arcs', () => {
    const ctx = make(40, 40);
    ctx.fillStyle = '#00f';
    ctx.beginPath();
    ctx.arc(20, 20, 10, 0, Math.PI * 2);
    ctx.fill();
    assertEqual([pixel(ctx, 20, 20), pixel(ctx, 20, 12), pixel(ctx, 28, 28)[3], pixel(ctx, 5, 5)], [[0, 0, 255, 255], [0, 0, 255, 255], 0, [0, 0, 0, 0]]);
    const edge = pixel(ctx, 30, 20)[3]; // on the outline: antialiased
    assert(edge > 0 && edge < 255 || pixel(ctx, 29, 20)[3] > 0, `edge ${edge}`);

    const half = make(40, 40);
    half.beginPath();
    half.arc(20, 20, 10, 0, Math.PI); // lower half: y grows downwards
    half.fill();
    assertEqual([half.getImageData(20, 25, 1, 1).data[3], half.getImageData(20, 15, 1, 1).data[3]], [255, 0]);

    const curve = make(40, 40);
    curve.beginPath();
    curve.moveTo(0, 0);
    curve.quadraticCurveTo(40, 0, 40, 40);
    curve.bezierCurveTo(30, 40, 10, 40, 0, 40);
    curve.closePath();
    curve.fill();
    assertEqual([curve.getImageData(10, 30, 1, 1).data[3], curve.getImageData(35, 3, 1, 1).data[3]], [255, 0]);

    let name = '';
    try { ctx.arc(0, 0, -1, 0, 1); } catch (e) { name = e.name; }
    assertEqual(name, 'IndexSizeError');
});

test('roundRect: rounded corners, radii per corner, radii that do not fit', () => {
    const filled = (ctx, x, y) => pixel(ctx, x, y)[3] === 255;
    const draw = (...args) => {
        const ctx = make(40, 40);
        ctx.fillStyle = '#f00';
        ctx.beginPath();
        ctx.roundRect(...args);
        ctx.fill();
        return ctx;
    };
    // One radius: every corner is cut, the middle and the edges are filled.
    let ctx = draw(4, 4, 32, 32, 10);
    assert(filled(ctx, 20, 20) && filled(ctx, 20, 5) && filled(ctx, 5, 20) && filled(ctx, 34, 20) && filled(ctx, 20, 34), 'inside');
    for (const [x, y] of [[5, 5], [34, 5], [34, 34], [5, 34]]) assert(!filled(ctx, x, y), `the corner at ${x},${y} is cut`);
    assert(filled(ctx, 8, 8), 'inside the arc of the corner');
    // No radius is a rectangle.
    ctx = draw(4, 4, 32, 32);
    assert(filled(ctx, 5, 5) && filled(ctx, 34, 34) && !filled(ctx, 2, 2), 'a rectangle');
    // Four radii: top left, top right, bottom right, bottom left.
    ctx = draw(4, 4, 32, 32, [10, 0, 0, 0]);
    assert(!filled(ctx, 5, 5) && filled(ctx, 34, 5) && filled(ctx, 34, 34) && filled(ctx, 5, 34), 'only the top left corner is cut');
    // Two radii: (top left, bottom right) and (top right, bottom left).
    ctx = draw(4, 4, 32, 32, [0, 10]);
    assert(filled(ctx, 5, 5) && !filled(ctx, 34, 5) && filled(ctx, 34, 34) && !filled(ctx, 5, 34), 'two radii');
    // A point gives an elliptical corner.
    ctx = draw(4, 4, 32, 32, [{x: 14, y: 4}]);
    assert(!filled(ctx, 7, 4) && filled(ctx, 7, 8) && filled(ctx, 4, 10), 'an elliptical corner');
    // Radii that do not fit are scaled down: 100 becomes half of the size, a circle.
    ctx = draw(4, 4, 32, 32, 100);
    assert(filled(ctx, 20, 20) && filled(ctx, 20, 5) && !filled(ctx, 7, 7) && filled(ctx, 11, 11), 'a circle');
    // A negative size is the same rectangle from its other side.
    ctx = draw(36, 36, -32, -32, [10, 0, 0, 0]);
    assert(filled(ctx, 5, 5) && filled(ctx, 34, 5) && !filled(ctx, 34, 34) && filled(ctx, 5, 34), 'a negative size mirrors the corners');
    // Path2D has it too; errors are as in a browser.
    const path = new Path2D();
    path.roundRect(4, 4, 32, 32, 10);
    ctx = make(40, 40);
    ctx.fill(path);
    assert(filled(ctx, 20, 20) && !filled(ctx, 5, 5), 'Path2D');
    for (const bad of [-1, [], [1, 2, 3, 4, 5], [{x: -1, y: 1}]]) {
        let error;
        try { make().roundRect(0, 0, 10, 10, bad); } catch (e) { error = e; }
        assert(error instanceof RangeError, `radii ${JSON.stringify(bad)}: ${error}`);
    }
    ctx = make();
    ctx.beginPath();
    ctx.roundRect(0, 0, Infinity, 10, 4);
    ctx.fill();
    assert(!filled(ctx, 5, 5), 'a size that is not finite adds nothing');
});

test('strokes: width, caps, dashes, and no join without closePath', () => {
    const ctx = make(40, 40);
    ctx.strokeStyle = '#f00';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(10, 10);
    ctx.lineTo(30, 10);
    ctx.stroke();
    assertEqual([pixel(ctx, 20, 9), pixel(ctx, 20, 11), pixel(ctx, 20, 13)[3], pixel(ctx, 8, 10)[3]], [[255, 0, 0, 255], [255, 0, 0, 255], 0, 0]);
    ctx.lineCap = 'square';
    ctx.stroke();
    assertEqual(pixel(ctx, 8, 10)[3], 255);

    const dashed = make(40, 10);
    dashed.lineWidth = 2;
    dashed.setLineDash([4, 4]);
    dashed.beginPath();
    dashed.moveTo(0, 5);
    dashed.lineTo(40, 5);
    dashed.stroke();
    assertEqual([0, 2, 5, 6, 9, 13].map((x) => dashed.getImageData(x, 5, 1, 1).data[3]), [255, 255, 0, 0, 255, 0]);
    dashed.lineDashOffset = 4;
    dashed.clearRect(0, 0, 40, 10);
    dashed.stroke();
    assertEqual([1, 5].map((x) => dashed.getImageData(x, 5, 1, 1).data[3]), [0, 255]);

    // A stroke in a scaled space is scaled with it.
    const scaled = make(40, 40);
    scaled.scale(4, 4);
    scaled.beginPath();
    scaled.moveTo(1, 5);
    scaled.lineTo(9, 5);
    scaled.stroke(); // 1 unit wide = 4 pixels
    assertEqual([18, 21, 23].map((y) => scaled.getImageData(20, y, 1, 1).data[3]), [255, 255, 0]);
});

test('Path2D: build, copy, addPath with a matrix, fill, stroke, clip', () => {
    const square = new Path2D();
    square.rect(0, 0, 10, 10);
    const both = new Path2D(square);
    both.addPath(square, new DOMMatrix([1, 0, 0, 1, 20, 20]));
    const ctx = make(40, 40);
    ctx.fillStyle = '#0f0';
    ctx.fill(both);
    assertEqual([pixel(ctx, 5, 5)[3], pixel(ctx, 25, 25)[3], pixel(ctx, 15, 15)[3]], [255, 255, 0]);
    // A Path2D is in user space: the transform at the time of the fill applies.
    const moved = make(40, 40);
    moved.translate(5, 0);
    moved.fill(square, 'evenodd');
    assertEqual([moved.getImageData(12, 5, 1, 1).data[3], moved.getImageData(2, 5, 1, 1).data[3]], [255, 0]);

    const clipped = make(40, 40);
    clipped.clip(square);
    clipped.fillRect(0, 0, 40, 40);
    assertEqual([clipped.getImageData(5, 5, 1, 1).data[3], clipped.getImageData(15, 15, 1, 1).data[3]], [255, 0]);
    clipped.save();
    const bar = new Path2D();
    bar.rect(0, 0, 40, 3);
    clipped.clip(bar);
    clipped.clearRect(0, 0, 40, 40); // only inside both clips
    clipped.restore();
    assertEqual([clipped.getImageData(5, 1, 1, 1).data[3], clipped.getImageData(5, 5, 1, 1).data[3]], [0, 255]);

    let threw = false;
    try { square.addPath({}); } catch { threw = true; }
    assert(threw, 'addPath needs a Path2D');
});

test('gradients interpolate between their stops', () => {
    const ctx = make(100, 10);
    const linear = ctx.createLinearGradient(0, 0, 100, 0);
    assert(linear instanceof CanvasGradient, 'CanvasGradient');
    linear.addColorStop(0, '#ff0000');
    linear.addColorStop(1, '#0000ff');
    ctx.fillStyle = linear;
    assert(ctx.fillStyle === linear, 'the getter returns the gradient');
    ctx.fillRect(0, 0, 100, 10);
    near(pixel(ctx, 0, 5), [254, 0, 1, 255], 3);
    near(pixel(ctx, 50, 5), [127, 0, 128, 255], 3);
    near(pixel(ctx, 99, 5), [1, 0, 254, 255], 3);

    const radial = ctx.createRadialGradient(50, 5, 0, 50, 5, 50);
    radial.addColorStop(0, 'white');
    radial.addColorStop(1, 'rgba(255, 255, 255, 0)');
    const r = make(100, 10);
    r.fillStyle = radial;
    r.fillRect(0, 0, 100, 10);
    assert(r.getImageData(50, 5, 1, 1).data[3] > 240 && r.getImageData(2, 5, 1, 1).data[3] < 20, 'radial');
    near([r.getImageData(25, 5, 1, 1).data[3]], [128], 6);

    const errors = [];
    for (const call of [() => linear.addColorStop(2, 'red'), () => linear.addColorStop(0.5, 'nonsense'), () => ctx.createRadialGradient(0, 0, -1, 0, 0, 1)]) {
        try { call(); } catch (e) { errors.push(e.name); }
    }
    assertEqual(errors, ['IndexSizeError', 'SyntaxError', 'IndexSizeError']);
});

test('drawImage from another canvas, with alpha, scaling and destination-in', () => {
    const source = make(10, 10);
    source.fillStyle = '#f00';
    source.fillRect(0, 0, 5, 10);
    const ctx = make(40, 40);
    ctx.drawImage(source.canvas, 0, 0);
    assertEqual([pixel(ctx, 2, 5), pixel(ctx, 7, 5)], [[255, 0, 0, 255], [0, 0, 0, 0]]);
    ctx.globalAlpha = 0.5;
    ctx.drawImage(source.canvas, 20, 20);
    // Half of 255 is 127.5.  Qt draws an image with an opacity a little
    // differently from one build to another: 127 on x86-64 (Qt 6.11), 126
    // on a Raspberry Pi 4 (Qt 6.8, Arm), where a rectangle filled with the
    // same alpha is 127 on both.
    near(pixel(ctx, 22, 25), [255, 0, 0, 127.5], 1.5);
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source.canvas, 0, 0, 5, 10, 0, 20, 20, 20); // the red half, four times as wide
    assertEqual([pixel(ctx, 1, 30)[3], pixel(ctx, 18, 30)[3]], [255, 255]);

    // The mask of a vector icon: keep the destination where the source is opaque.
    const mask = make(40, 40);
    mask.fillRect(0, 0, 20, 40);
    const target = make(40, 40);
    target.fillStyle = '#00f';
    target.fillRect(0, 0, 40, 40);
    target.globalCompositeOperation = 'destination-in';
    target.drawImage(mask.canvas, 0, 0);
    assertEqual([pixel(target, 10, 10), pixel(target, 30, 10)], [[0, 0, 255, 255], [0, 0, 0, 0]]);

    // A canvas drawn onto itself.
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(ctx.canvas, 30, 0);
    assertEqual(pixel(ctx, 32, 5), [255, 0, 0, 255]);
    let threw = false;
    try { ctx.drawImage({}, 0, 0); } catch { threw = true; }
    assert(threw, 'not an image');
});

test('text: font parsing, measuring and drawing', () => {
    const ctx = make(72, 72);
    assertEqual(ctx.font, '10px sans-serif');
    ctx.font = 'normal 400 48px sans-serif';
    assertEqual(ctx.font, '48px sans-serif');
    ctx.font = 'italic bold 20px "Noto Sans", serif';
    assertEqual(ctx.font, 'italic bold 20px "Noto Sans", serif');
    ctx.font = '500 48px sans-serif';
    assertEqual(ctx.font, '500 48px sans-serif');

    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    const m = ctx.measureText('A');
    assert(m instanceof TextMetrics, 'TextMetrics');
    assert(m.width > 20 && m.width < 48, `advance ${m.width}`);
    assert(m.actualBoundingBoxAscent > 25 && m.actualBoundingBoxAscent < 48, `ascent ${m.actualBoundingBoxAscent}`);
    assert(m.actualBoundingBoxDescent <= 1 && m.actualBoundingBoxRight > 20 && m.actualBoundingBoxLeft <= 2, 'ink box');
    for (const key of ['actualBoundingBoxAscent', 'actualBoundingBoxDescent', 'actualBoundingBoxLeft', 'actualBoundingBoxRight']) {
        assert(Number.isInteger(m[key]), `${key} is a whole number of pixels: ${m[key]}`);
    }
    assert(ctx.measureText('AA').width > m.width * 1.8, 'two characters');
    assertEqual(ctx.measureText('').width, 0);

    // As tiny-sdf draws a glyph: ink inside the measured box, nothing outside it.
    const buffer = 6, top = Math.ceil(m.actualBoundingBoxAscent), left = Math.floor(-m.actualBoundingBoxLeft);
    ctx.fillStyle = 'black';
    ctx.fillText('A', buffer - left, buffer + top);
    const data = ctx.getImageData(0, 0, 72, 72).data;
    let inside = 0, outside = 0;
    const right = buffer + Math.ceil(m.actualBoundingBoxRight) - left, bottom = buffer + top + Math.ceil(m.actualBoundingBoxDescent);
    for (let y = 0; y < 72; y++) {
        for (let x = 0; x < 72; x++) {
            const alpha = data[(y * 72 + x) * 4 + 3];
            if (x >= buffer && x < right && y >= buffer && y < bottom) inside += alpha; else outside += alpha;
        }
    }
    assert(inside > 255 * 100, `ink inside ${inside}`);
    assertEqual(outside, 0, 'ink outside the measured box');

    // Japanese text is drawn too (local glyphs for CJK).
    const cjk = make(72, 72);
    cjk.font = '400 48px sans-serif';
    assert(cjk.measureText('東').width > 40, 'CJK advance');
    cjk.fillText('東', 6, 54);
    assert(cjk.getImageData(0, 0, 72, 72).data.some((v, i) => i % 4 === 3 && v === 255), 'CJK ink');

    const aligned = make(100, 40);
    aligned.font = '20px sans-serif';
    aligned.textAlign = 'right';
    aligned.textBaseline = 'top';
    aligned.fillText('M', 50, 0);
    const a = aligned.getImageData(0, 0, 100, 40).data;
    let leftInk = 0, rightInk = 0;
    for (let i = 3; i < a.length; i += 4) { if (((i - 3) / 4) % 100 < 50) leftInk += a[i]; else rightInk += a[i]; }
    assert(leftInk > 0 && rightInk === 0, `right aligned: ${leftInk} ${rightInk}`);
    aligned.strokeStyle = '#f00';
    aligned.strokeText('M', 95, 0);
    assert(aligned.getImageData(50, 0, 50, 40).data.some((v, i) => i % 4 === 0 && v > 0), 'strokeText');
});

test('DOMMatrix and DOMPoint, as the vector icon renderer uses them', () => {
    const m = new DOMMatrix([2, 0, 0, 3, 10, 20]);
    assertEqual([m.a, m.b, m.c, m.d, m.e, m.f, m.m11, m.m22, m.m41, m.m42, m.m33, m.is2D, m.isIdentity], [2, 0, 0, 3, 10, 20, 2, 3, 10, 20, 1, true, false]);
    assert(new DOMMatrix().isIdentity && m instanceof DOMMatrixReadOnly, 'identity');
    const p = m.transformPoint(new DOMPoint(1, 1));
    assertEqual([p.x, p.y, p.z, p.w], [12, 23, 0, 1]);
    // preMultiplySelf(other): other × this, so `this` is applied first.
    const pre = new DOMMatrix([1, 0, 0, 1, 5, 5]).preMultiplySelf(m);
    assertEqual([pre.a, pre.d, pre.e, pre.f], [2, 3, 20, 35]);
    const post = new DOMMatrix([1, 0, 0, 1, 5, 5]).multiplySelf(m);
    assertEqual([post.a, post.d, post.e, post.f], [2, 3, 15, 25]);
    const inverse = m.inverse().multiply(m);
    near([inverse.a, inverse.b, inverse.c, inverse.d, inverse.e, inverse.f], [1, 0, 0, 1, 0, 0], 1e-12);
    const turned = new DOMMatrix().rotate(90).transformPoint({x: 1, y: 0});
    near([turned.x, turned.y], [0, 1], 1e-12);
    const chained = new DOMMatrix().translate(10, 0).scale(2);
    assertEqual([chained.a, chained.d, chained.e], [2, 2, 10]);
    m.e = 1; m.m42 = 2;
    assertEqual([m.e, m.f, Array.from(m.toFloat32Array()).length, String(m)], [1, 2, 16, 'matrix(2, 0, 0, 3, 1, 2)']);

    // setTransform takes a matrix; the context returns its own copy.
    const ctx = make();
    ctx.setTransform(new DOMMatrix([1, 0, 0, 1, 3, 4]));
    ctx.setTransform(new DOMMatrix([2, 0, 0, 2, 0, 0]).preMultiplySelf(ctx.getTransform()));
    const t = ctx.getTransform();
    assertEqual([t.a, t.d, t.e, t.f], [2, 2, 3, 4]);
    ctx.scale(2, 2); ctx.translate(1, 1); ctx.rotate(Math.PI / 2); ctx.transform(1, 0, 0, 1, 0, 0);
    const u = ctx.getTransform();
    near([u.a, u.b, u.c, u.d, u.e, u.f], [0, 4, -4, 0, 7, 8], 1e-9);
});

test('a canvas as an image file: convertToBlob, and the file read back', async () => {
    const canvas = new OffscreenCanvas(8, 4);
    const context = canvas.getContext('2d');
    context.fillStyle = '#ff0000';
    context.fillRect(0, 0, 4, 4);
    context.fillStyle = 'rgba(0, 0, 255, 0.5)';
    context.fillRect(4, 0, 4, 4);
    const png = await canvas.convertToBlob();
    assertEqual(png.type, 'image/png');
    assertEqual([...new Uint8Array(await png.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'the PNG signature');
    const bitmap = await createImageBitmap(png);
    assertEqual([bitmap.width, bitmap.height], [8, 4]);
    const back = new OffscreenCanvas(8, 4).getContext('2d');
    back.drawImage(bitmap, 0, 0);
    const pixels = back.getImageData(0, 0, 8, 4).data;
    assertEqual([...pixels.slice(0, 4)], [255, 0, 0, 255], 'an opaque pixel');
    const [r, g, b, a] = pixels.slice(4 * 4, 4 * 4 + 4);
    assert(r === 0 && g === 0 && b >= 253 && Math.abs(a - 128) <= 1, `a half transparent pixel keeps its colour: ${[r, g, b, a]}`);

    // JPEG has no alpha; a type that cannot be written becomes PNG.
    const jpeg = await canvas.convertToBlob({type: 'image/jpeg', quality: 0.9});
    assertEqual(jpeg.type, 'image/jpeg');
    assertEqual([...new Uint8Array(await jpeg.arrayBuffer()).slice(0, 2)], [0xff, 0xd8], 'the JPEG signature');
    assertEqual((await canvas.convertToBlob({type: 'image/x-unknown'})).type, 'image/png');

    let error;
    try { await new OffscreenCanvas(0, 4).convertToBlob(); } catch (e) { error = e; }
    assert(error instanceof DOMException && error.name === 'IndexSizeError', String(error));
});
