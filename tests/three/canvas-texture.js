// Text for a three.js scene, the usual way: drawn on a 2D canvas, and the
// canvas used as a CanvasTexture.  The unmodified three.js draws two labels
// (Latin and Japanese) and a picture that TextureLoader decodes from a PNG
// file; the frame is read back and compared with the pixels of the canvases
// and of the file.
//
//   ewgl-run --gl 800x600 --wait --import THREE=third_party/three/npm/build/three.module.js \
//       --arg OUT.png tests/three/canvas-texture.js
//
// The frame is saved to OUT.png.  The run ends with 0 when every check
// passed, and with 1 after a failed check or an exception.
'use strict';
(async function () {
    const path = __runner.args.split('\n')[0];
    const failures = [];
    const check = (condition, message) => { if (!condition) failures.push(message); };
    try {
        const renderer = new THREE.WebGLRenderer({antialias: false});
        renderer.setPixelRatio(1);
        renderer.setSize(window.innerWidth, window.innerHeight);
        document.body.appendChild(renderer.domElement);
        const gl = renderer.getContext();
        const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;

        // One unit is one pixel; the origin is the middle of the frame.  A
        // plane of the size of its canvas then shows one texel per pixel.
        const camera = new THREE.OrthographicCamera(-width / 2, width / 2, height / 2, -height / 2, 0.1, 10);
        camera.position.z = 5;
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x202020);

        const W = 256, H = 96;
        const draw = (canvas, text) => {
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#103060';
            ctx.fillRect(0, 0, W, H);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 48px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(text, W / 2, H / 2);
            ctx.strokeStyle = '#ffcc00';
            ctx.lineWidth = 4;
            ctx.strokeRect(2, 2, W - 4, H - 4);
            return Array.from(ctx.getImageData(0, 0, W, H).data);
        };
        // The pixels of the frame where a plane of W x H is, as rows from the top like those of a canvas.
        const frameAt = (centerY) => {
            const out = new Uint8Array(W * H * 4);
            gl.readPixels(width / 2 - W / 2, height / 2 + centerY - H / 2, W, H, gl.RGBA, gl.UNSIGNED_BYTE, out);
            const rows = [];
            for (let y = H - 1; y >= 0; y--) rows.push(...out.subarray(y * W * 4, (y + 1) * W * 4));
            return rows;
        };
        // The texture is sRGB: the driver makes its values linear and the
        // renderer makes them sRGB again for the frame.  On Mesa the way
        // there and back gives the same values (difference 0, measured); a
        // driver may round either way once, so 3 steps are allowed.
        const TOLERANCE = 3;
        const compare = (name, frame, pixels) => {
            let worst = 0, white = 0;
            for (let i = 0; i < pixels.length; i += 4) {
                for (let j = 0; j < 3; j++) worst = Math.max(worst, Math.abs(frame[i + j] - pixels[i + j]));
                if (pixels[i] > 200 && pixels[i + 1] > 200 && pixels[i + 2] > 200) white++;
            }
            check(worst <= TOLERANCE, `${name}: the frame differs from the canvas by up to ${worst}`);
            // Three bold 48 pixel characters have far more white pixels than this.
            check(white > 500, `${name}: the canvas has text on it (${white} white pixels)`);
            return {worst, white};
        };
        const label = (canvas, y) => {
            const texture = new THREE.CanvasTexture(canvas);
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.minFilter = texture.magFilter = THREE.NearestFilter;
            texture.generateMipmaps = false;
            const plane = new THREE.Mesh(new THREE.PlaneGeometry(W, H), new THREE.MeshBasicMaterial({map: texture}));
            plane.position.y = y;
            scene.add(plane);
            return texture;
        };

        // A canvas element and an OffscreenCanvas, as pages use both.
        const latinCanvas = Object.assign(document.createElement('canvas'), {width: W, height: H});
        const japaneseCanvas = new OffscreenCanvas(W, H);
        const latin = draw(latinCanvas, 'Three');
        const japanese = draw(japaneseCanvas, '日本語');
        label(latinCanvas, 200);
        const japaneseTexture = label(japaneseCanvas, 80);

        // A picture from a PNG file, as TextureLoader loads it: an <img> with
        // a data URL.  Each of its 4 x 2 pixels is 40 pixels wide.
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAIUlEQVR4nCXBoQEAIBAAIb6azc7q5mcQJpowKcT1tfbpAbfoCbcZ+VCTAAAAAElFTkSuQmCC';
        const picture = await new THREE.TextureLoader().loadAsync(`data:image/png;base64,${png}`);
        picture.colorSpace = THREE.SRGBColorSpace;
        picture.minFilter = picture.magFilter = THREE.NearestFilter;
        picture.generateMipmaps = false;
        const picturePlane = new THREE.Mesh(new THREE.PlaneGeometry(160, 80), new THREE.MeshBasicMaterial({map: picture}));
        picturePlane.position.y = -60;
        scene.add(picturePlane);

        renderer.render(scene, camera);
        check(gl.getError() === gl.NO_ERROR, 'the frame left a WebGL error');
        const first = compare('Latin label', frameAt(200), latin);
        const second = compare('Japanese label', frameAt(80), japanese);
        // The opaque pixels of the test image: the top row is red, green, blue, white; the last of the bottom row is (10, 20, 30).
        const pixelAt = (x, y) => {
            const out = new Uint8Array(4);
            gl.readPixels(width / 2 + x, height / 2 + y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
            return Array.from(out);
        };
        const near = (actual, expected) => actual.every((value, i) => Math.abs(value - expected[i]) <= TOLERANCE);
        [[-60, -40, [255, 0, 0, 255]], [-20, -40, [0, 255, 0, 255]], [20, -40, [0, 0, 255, 255]], [60, -40, [255, 255, 255, 255]], [60, -80, [10, 20, 30, 255]]].forEach(([x, y, expected]) => {
            check(near(pixelAt(x, y), expected), `the PNG picture at ${x}, ${y}: expected ${expected}, got ${pixelAt(x, y)}`);
        });

        // The canvas changes; the texture follows after needsUpdate.
        const changed = draw(japaneseCanvas, '更新済');
        check(changed.some((value, i) => Math.abs(value - japanese[i]) > 100), 'the new text is another picture');
        japaneseTexture.needsUpdate = true;
        renderer.render(scene, camera);
        const third = compare('Japanese label, drawn again', frameAt(80), changed);
        check(gl.getError() === gl.NO_ERROR, 'the second frame left a WebGL error');

        console.log(`three.js r${THREE.REVISION}, ${gl.getParameter(gl.VERSION)}`);
        console.log(`largest difference between frame and canvas: ${first.worst}, ${second.worst}, ${third.worst}; white pixels: ${first.white}, ${second.white}, ${third.white}`);
        for (const failure of failures) console.error(`not ok - ${failure}`);
        // The frame is shown when the task ends; after that it can be saved.
        setTimeout(() => {
            console.log(path && __runner.screenshot(path) ? `saved ${path}` : 'no frame saved');
            __runner.quit(failures.length ? 1 : 0);
        }, 200);
    } catch (error) {
        console.error(error && error.stack || String(error));
        __runner.quit(1);
    }
})();
