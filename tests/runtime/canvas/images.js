'use strict';
// Image decoding, ImageBitmap and their way through structured clone.
// tests/runtime/canvas/data/images.js has the images (tools/make-test-images.py).

const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const blobOf = (name, type = `image/${name}`) => new Blob([bytesOf(testImages[name])], {type});
// The pixels of the 4 x 2 test image, not premultiplied.
const PIXELS = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 255, 0, 0, 128, 0, 0, 0, 0, 0, 0, 0, 255, 10, 20, 30, 255];
const read = (image, width = image.width, height = image.height) => {
    const ctx = new OffscreenCanvas(width, height).getContext('2d', {willReadFrequently: true});
    ctx.drawImage(image, 0, 0);
    return Array.from(ctx.getImageData(0, 0, width, height).data);
};
const near = (actual, expected, tolerance, message) => {
    const ok = actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
    if (!ok) throw new Error(`${message ?? ''} expected ${JSON.stringify(expected)} ±${tolerance}, got ${JSON.stringify(actual)}`);
};
const rejection = async (promise) => { try { await promise; return null; } catch (error) { return error; } };

test('createImageBitmap decodes PNG and lossless WebP to the exact pixels', async () => {
    for (const name of ['png', 'webp']) {
        const bitmap = await createImageBitmap(blobOf(name));
        assert(bitmap instanceof ImageBitmap, `${name}: ImageBitmap`);
        assertEqual([bitmap.width, bitmap.height], [4, 2], name);
        // Through a canvas the translucent pixel is premultiplied and back: within 1.
        near(read(bitmap), PIXELS, 1, name);
    }
});

test('createImageBitmap decodes JPEG and GIF; the type of the Blob does not matter', async () => {
    const jpeg = await createImageBitmap(blobOf('jpeg', ''));
    assertEqual([jpeg.width, jpeg.height], [8, 8]);
    near(read(jpeg).slice(0, 4), [200, 100, 50, 255], 3, 'jpeg');
    const gif = await createImageBitmap(blobOf('gif', 'image/png'));
    near(read(gif).slice(0, 4), [200, 100, 50, 255], 8, 'gif');
});

test('what is not an image, or not a format a map uses, is rejected', async () => {
    for (const blob of [blobOf('bmp'), new Blob(['not an image']), new Blob([]), new Blob([bytesOf(testImages.png).slice(0, 30)], {type: 'image/png'})]) {
        const error = await rejection(createImageBitmap(blob));
        assert(error && error.name === 'InvalidStateError', `rejected: ${error && error.name}`);
    }
    const error = await rejection(createImageBitmap({}));
    assert(error instanceof TypeError, 'not an image source');
    let threw = false;
    try { new ImageBitmap(); } catch { threw = true; }
    assert(threw, 'illegal constructor');
});

test('createImageBitmap from ImageData, a canvas and a bitmap; crop and flipY', async () => {
    const data = new ImageData(new Uint8ClampedArray(PIXELS), 4, 2);
    const whole = await createImageBitmap(data);
    near(read(whole), PIXELS, 1);
    const part = await createImageBitmap(data, 1, 0, 2, 1);
    assertEqual([part.width, part.height, read(part)], [2, 1, PIXELS.slice(4, 12)]);
    const flipped = await createImageBitmap(whole, {imageOrientation: 'flipY'});
    near(read(flipped), [...PIXELS.slice(16), ...PIXELS.slice(0, 16)], 1);
    // Outside the source there is transparent black.
    const beyond = await createImageBitmap(whole, 3, 1, 2, 2);
    assertEqual(read(beyond), [10, 20, 30, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    const canvas = new OffscreenCanvas(2, 2), ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0f0';
    ctx.fillRect(0, 0, 1, 2);
    const fromCanvas = await createImageBitmap(canvas);
    assertEqual(read(fromCanvas), [0, 255, 0, 255, 0, 0, 0, 0, 0, 255, 0, 255, 0, 0, 0, 0]);
    const transferred = canvas.transferToImageBitmap();
    assertEqual([read(transferred).slice(0, 4), Array.from(ctx.getImageData(0, 0, 1, 1).data)], [[0, 255, 0, 255], [0, 0, 0, 0]], 'the canvas is cleared');
});

test('close() releases a bitmap', async () => {
    const bitmap = await createImageBitmap(blobOf('png'));
    bitmap.close();
    assertEqual([bitmap.width, bitmap.height], [0, 0]);
    const ctx = new OffscreenCanvas(4, 2).getContext('2d');
    let name = '';
    try { ctx.drawImage(bitmap, 0, 0); } catch (e) { name = e.name; }
    assertEqual(name, 'InvalidStateError');
    bitmap.close();
});

test('drawImage scales a bitmap', async () => {
    const bitmap = await createImageBitmap(blobOf('png'));
    const ctx = new OffscreenCanvas(8, 4).getContext('2d', {willReadFrequently: true});
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, 0, 0, 8, 4);
    assertEqual([Array.from(ctx.getImageData(1, 1, 1, 1).data), Array.from(ctx.getImageData(7, 3, 1, 1).data)], [[255, 0, 0, 255], [10, 20, 30, 255]]);
    ctx.clearRect(0, 0, 8, 4);
    ctx.drawImage(bitmap, 2, 0, 1, 1, 0, 0, 8, 4); // the blue pixel everywhere
    assertEqual(Array.from(ctx.getImageData(5, 2, 1, 1).data), [0, 0, 255, 255]);
});

test('structuredClone keeps ImageData and ImageBitmap what they are', async () => {
    const data = new ImageData(new Uint8ClampedArray(PIXELS), 4, 2);
    const copy = structuredClone({nested: [data]}).nested[0];
    assert(copy instanceof ImageData && copy !== data && copy.data !== data.data, 'ImageData');
    assertEqual([copy.width, copy.height, copy.colorSpace, Array.from(copy.data)], [4, 2, 'srgb', PIXELS]);
    // Mapbox GL JS transfers the buffer of an ImageData.
    const moved = structuredClone(data, {transfer: [data.data.buffer]});
    assertEqual([data.data.length, moved.data.length, moved.width], [0, 32, 4]);

    const bitmap = await createImageBitmap(blobOf('png'));
    const clone = structuredClone(bitmap);
    assert(clone instanceof ImageBitmap && clone !== bitmap, 'ImageBitmap');
    assertEqual([clone.width, bitmap.width], [4, 4]);
    const transferred = structuredClone({bitmap}, {transfer: [bitmap]}).bitmap;
    assertEqual([transferred.width, bitmap.width], [4, 0], 'a transferred bitmap is detached');
    near(read(transferred), PIXELS, 1);
    let name = '';
    try { structuredClone(bitmap); } catch (e) { name = e.name; }
    assertEqual(name, 'DataCloneError', 'a detached bitmap cannot be cloned');
});

if (typeof Worker === 'function') {
    const spawn = (source) => new Worker(URL.createObjectURL(new Blob([`(${source})();`], {type: 'text/javascript'})));
    const next = (worker) => new Promise((resolve) => worker.addEventListener('message', resolve, {once: true}));

    test('a worker decodes an image and transfers the bitmap; the window sends one back', async () => {
        const worker = spawn(() => {
            self.onmessage = async (e) => {
                if (e.data.bytes) {
                    const bitmap = await createImageBitmap(new Blob([e.data.bytes]));
                    self.postMessage({bitmap, width: bitmap.width}, [bitmap]);
                } else {
                    // As the DEM worker reads a tile: draw the bitmap and take the pixels.
                    const {bitmap} = e.data;
                    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', {willReadFrequently: true});
                    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
                    const image = ctx.getImageData(-1, -1, bitmap.width + 2, bitmap.height + 2);
                    self.postMessage({image, isBitmap: bitmap instanceof ImageBitmap}, [image.data.buffer]);
                }
            };
        });
        worker.postMessage({bytes: bytesOf(testImages.png)});
        const first = (await next(worker)).data;
        assert(first.bitmap instanceof ImageBitmap, 'ImageBitmap from the worker');
        assertEqual([first.width, first.bitmap.width, first.bitmap.height], [4, 4, 2]);
        near(read(first.bitmap), PIXELS, 1);

        worker.postMessage({bitmap: first.bitmap}, [first.bitmap]);
        assertEqual(first.bitmap.width, 0, 'detached here');
        const second = (await next(worker)).data;
        assert(second.isBitmap && second.image instanceof ImageData, 'ImageData from the worker');
        assertEqual([second.image.width, second.image.height], [6, 4]);
        const row = Array.from(second.image.data.slice(6 * 4 + 4, 6 * 4 + 4 + 16)); // the first row of the image, inside the padding
        near(row, PIXELS.slice(0, 16), 1);
        assertEqual(Array.from(second.image.data.slice(0, 4)), [0, 0, 0, 0]);
        worker.terminate();
    });

    test('a worker that is terminated while it decodes does no harm', async () => {
        const bytes = bytesOf(testImages.png);
        for (let i = 0; i < 20; i++) {
            const worker = spawn(() => {
                self.onmessage = (e) => { for (let n = 0; n < 50; n++) createImageBitmap(new Blob([e.data])); self.postMessage('started'); };
            });
            worker.postMessage(bytes);
            if (i % 2) await next(worker);
            worker.terminate();
        }
        await sleep(50);
    });
}

test('out-of-range sizes and coordinates are refused or clipped, not trusted', async () => {
    const ctx = new OffscreenCanvas(4, 4).getContext('2d', {willReadFrequently: true});
    ctx.fillRect(0, 0, 4, 4);
    for (const call of [() => ctx.getImageData(0, 0, 1e9, 1e9), () => ctx.getImageData(0, 0, 40000, 1)]) {
        let threw = false;
        try { call(); } catch { threw = true; }
        assert(threw, 'too large a read is refused');
    }
    assertEqual(Array.from(ctx.getImageData(2e9, -2e9, 1, 1).data), [0, 0, 0, 0]);
    assertEqual(Array.from(ctx.getImageData(1e300, 0, 2, 1).data), [0, 0, 0, 0, 0, 0, 0, 0]);
    // A canvas too large to have pixels still answers, with nothing in it.
    const huge = new OffscreenCanvas(100000, 100000).getContext('2d');
    huge.fillRect(0, 0, 10, 10);
    assertEqual(Array.from(huge.getImageData(0, 0, 1, 1).data), [0, 0, 0, 0]);
    // The source rectangle of drawImage is clipped to the image.
    const source = new OffscreenCanvas(2, 2).getContext('2d');
    source.fillStyle = '#f00';
    source.fillRect(0, 0, 2, 2);
    ctx.clearRect(0, 0, 4, 4);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source.canvas, -2, -2, 4, 4, 0, 0, 4, 4); // the image is the lower right quarter of the source rectangle
    assertEqual([ctx.getImageData(0, 0, 1, 1).data[3], ctx.getImageData(3, 3, 1, 1).data[3]], [0, 255]);
    ctx.drawImage(source.canvas, 1e9, 1e9, 1e9, 1e9, 0, 0, 4, 4);
    ctx.putImageData(new ImageData(2, 2), 1e12, -1e12, -5, -5, 1e9, 1e9);
    const error = await rejection(createImageBitmap(new ImageData(2, 2), 0, 0, 1e9, 1e9));
    assert(error, 'too large a crop is refused');
});

test('canvases and bitmaps that are dropped give their memory back', async () => {
    // 400 x 4 MB would not fit if nothing were collected.
    const image = new ImageData(1024, 1024);
    let kept = 0;
    for (let i = 0; i < 400; i++) {
        const ctx = new OffscreenCanvas(1024, 1024).getContext('2d');
        ctx.fillRect(0, 0, 1, 1);
        kept += (await createImageBitmap(image)).width + ctx.getImageData(0, 0, 1024, 1024).width;
    }
    assertEqual(kept, 400 * 2048);
});

if (typeof document === 'object') {
    test('a canvas element has a 2D context of its own class', () => {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', {willReadFrequently: true});
        assert(ctx instanceof CanvasRenderingContext2D && ctx.canvas === canvas && canvas.getContext('2d') === ctx, 'context');
        assertEqual([canvas.getContext('webgl2'), ctx.getImageData(0, 0, 1, 1).width, ctx.getContextAttributes().willReadFrequently], [null, 1, true]);
        ctx.fillStyle = '#f00';
        ctx.fillRect(0, 0, 300, 150);
        canvas.width = 10;
        canvas.height = 5;
        assertEqual([ctx.fillStyle, Array.from(ctx.getImageData(0, 0, 10, 5).data).every((v) => v === 0)], ['#000000', true]);
    });

    test('an Image loads from a data URL and from an object URL, and can be drawn', async () => {
        const loaded = (image) => new Promise((resolve, reject) => { image.onload = () => resolve(image); image.onerror = () => reject(new Error('error event')); });
        const image = new Image();
        assert(image instanceof HTMLImageElement && image.complete && image.naturalWidth === 0, 'a new Image');
        const empty = document.createElement('canvas').getContext('2d');
        empty.drawImage(image, 0, 0); // nothing to draw yet, and no error
        image.src = `data:image/png;base64,${testImages.png}`;
        assert(!image.complete, 'loading');
        await loaded(image);
        assertEqual([image.complete, image.width, image.height, image.naturalWidth, image.naturalHeight], [true, 4, 2, 4, 2]);
        // As Mapbox GL JS reads an image (browser.getImageData): on a canvas element, with padding.
        const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', {willReadFrequently: true});
        canvas.width = 4; canvas.height = 2;
        ctx.clearRect(-1, -1, 6, 4);
        ctx.drawImage(image, 0, 0, 4, 2);
        const data = ctx.getImageData(-1, -1, 6, 4);
        near(Array.from(data.data.slice(6 * 4 + 4, 6 * 4 + 4 + 16)), PIXELS.slice(0, 16), 1);

        const url = URL.createObjectURL(blobOf('jpeg'));
        const second = await loaded(Object.assign(new Image(), {src: url}));
        assertEqual([second.naturalWidth, second.src], [8, url]);
        await second.decode();

        const broken = new Image();
        broken.src = 'data:image/png;base64,AAAA';
        const error = await rejection(loaded(broken));
        assert(error && broken.complete && broken.naturalWidth === 0, 'the error event');
    });
}
