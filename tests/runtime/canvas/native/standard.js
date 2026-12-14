'use strict';
// Rules of the Canvas standard that the adapter without Qt keeps and the Qt
// adapter does not (measured on Qt 6.11; the numbers are beside each test).
// That is why this file is run by ewgl-run-native only: the tests in the
// directory above run on both adapters.  When the Qt adapter is corrected,
// a test moves up.
//
// The pixels compared here are far from any edge, so anti-aliasing has no
// part in them.

const make = (width, height) => new OffscreenCanvas(width, height).getContext('2d', {willReadFrequently: true});
const pixel = (ctx, x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
const alphaSum = (ctx) => ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data.reduce((sum, v, i) => (i % 4 === 3 ? sum + v : sum), 0);

// Qt: the rectangle is filled, from black to white.
test('a gradient without colour stops paints nothing', () => {
    const ctx = make(32, 32);
    ctx.fillStyle = ctx.createLinearGradient(0, 0, 32, 0);
    ctx.fillRect(0, 0, 32, 32);
    ctx.strokeStyle = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
    ctx.lineWidth = 8;
    ctx.strokeRect(8, 8, 16, 16);
    assertEqual(alphaSum(ctx), 0);
});

// Qt: the later stop replaces the earlier one, so there is no green at all.
test('two colour stops at one offset make a hard edge, in the order they were added', () => {
    const ctx = make(100, 10);
    const gradient = ctx.createLinearGradient(0, 0, 100, 0);
    gradient.addColorStop(0, '#ff0000');
    gradient.addColorStop(0.5, '#00ff00');
    gradient.addColorStop(0.5, '#0000ff');
    gradient.addColorStop(1, '#0000ff');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 100, 10);
    // Just before the middle: nearly green.  After it: blue.
    const before = pixel(ctx, 47, 5), after = pixel(ctx, 52, 5);
    assert(before[1] > 230 && before[2] === 0, `before the edge: ${before}`);
    assertEqual(after, [0, 0, 255, 255], 'after the edge');
});

// Qt: an empty dirty rectangle writes the whole image.
test('putImageData with an empty dirty rectangle, or one outside the image, writes nothing', () => {
    const ctx = make(16, 16);
    const image = new ImageData(new Uint8ClampedArray(8 * 8 * 4).fill(255), 8, 8);
    ctx.putImageData(image, 0, 0, 2, 2, 0, 5);
    ctx.putImageData(image, 0, 0, 2, 2, 5, 0);
    ctx.putImageData(image, 8, 8, 20, 20, 3, 3);
    ctx.putImageData(image, 8, 8, -5, -5, 3, 3);
    assertEqual(alphaSum(ctx), 0);
    // A dirty rectangle that is partly inside writes that part only: 2 x 2 pixels.
    ctx.putImageData(image, 0, 0, 6, 6, 10, 10);
    assertEqual(alphaSum(ctx), 4 * 255);
});

// Qt: the gradient starts where the text starts, so the text begins pure red.
test('a gradient that fills text is placed in the canvas, like for any other shape', () => {
    const ctx = make(200, 60);
    const gradient = ctx.createLinearGradient(0, 0, 200, 0);
    gradient.addColorStop(0, '#ff0000');
    gradient.addColorStop(1, '#0000ff');
    ctx.fillStyle = gradient;
    ctx.font = 'bold 48px sans-serif';
    ctx.textBaseline = 'middle';
    // A row of full blocks would be best; the stem of an "I" is nearly one.
    ctx.fillText('IIII', 100, 30);
    const data = ctx.getImageData(0, 0, 200, 60).data;
    let checked = 0;
    for (let x = 100; x < 200; x++) {
        const i = (30 * 200 + x) * 4;
        if (data[i + 3] !== 255) continue;
        // The colour of the gradient at this x; drawing rounds, so 3 steps.
        const blue = 255 * (x + 0.5) / 200;
        assert(Math.abs(data[i + 2] - blue) <= 3 && Math.abs(data[i] - (255 - blue)) <= 3, `at x = ${x}: ${[data[i], data[i + 1], data[i + 2]]}, expected blue ${blue.toFixed(1)}`);
        checked++;
    }
    assert(checked >= 8, `opaque pixels of the text on the row: ${checked}`);
});

// Qt keeps this rule too; it is here because tiny-skia alone does not, and
// the adapter has code for it (CanvasPath::to_skia_stroke).
test('a subpath of length zero is not stroked, with any cap', () => {
    const ctx = make(64, 64);
    ctx.lineWidth = 10;
    for (const cap of ['round', 'square', 'butt']) {
        ctx.lineCap = cap;
        ctx.beginPath();
        ctx.moveTo(16, 16);
        ctx.lineTo(16, 16);
        ctx.moveTo(44, 16);
        ctx.closePath();
        ctx.moveTo(16, 44);
        ctx.quadraticCurveTo(16, 44, 16, 44);
        ctx.bezierCurveTo(16, 44, 16, 44, 16, 44);
        ctx.stroke();
    }
    assertEqual(alphaSum(ctx), 0);
    // A dash of length zero is another thing: its caps are drawn.
    ctx.lineCap = 'round';
    ctx.setLineDash([0, 20]);
    ctx.beginPath();
    ctx.moveTo(12, 32);
    ctx.lineTo(52, 32);
    ctx.stroke();
    assertEqual([pixel(ctx, 12, 32)[3], pixel(ctx, 32, 32)[3], pixel(ctx, 22, 32)[3]], [255, 255, 0], 'dots at the dashes of length zero');
});

// Qt rounds the size to whole pixels: 13.5px is drawn and measured as 14px.
test('a font size with a fraction is used as it is', () => {
    const ctx = make(8, 8);
    const width = (font) => { ctx.font = font; return ctx.measureText('MMMMMMMMMM').width; };
    const [low, middle, high] = [width('13px sans-serif'), width('13.5px sans-serif'), width('14px sans-serif')];
    assert(Math.abs(middle - (low + high) / 2) < 0.01 && middle > low, `13px ${low}, 13.5px ${middle}, 14px ${high}`);
});
