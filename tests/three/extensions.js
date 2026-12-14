// What the unmodified three.js draws through WebGL extensions of the
// runtime, checked by reading the frame back:
//
//  - a BatchedMesh, which three.js draws with one call of WEBGL_multi_draw
//    and gl_DrawID in the vertex shader (without the extension: one draw
//    call and one uniform per object);
//  - a CompressedTexture and a CompressedArrayTexture, made here from blocks
//    of one colour each: BC1 (WEBGL_compressed_texture_s3tc) when the driver
//    has it, and ETC2, which every OpenGL ES 3 driver has.
//
//   ewgl-run --gl 800x600 --wait --import THREE=third_party/three/npm/build/three.module.js \
//       --arg OUT.png tests/three/extensions.js
//
// The frame is saved to OUT.png.  The run ends with 0 when every check
// passed, and with 1 after a failed check or an exception.
'use strict';
(function () {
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

        // One unit is 100 pixels; the origin is the middle of the frame.
        const camera = new THREE.OrthographicCamera(-width / 200, width / 200, height / 200, -height / 200, 0.1, 10);
        camera.position.z = 5;
        const pixelAt = (x, y) => {
            const out = new Uint8Array(4);
            gl.readPixels(Math.round(width / 2 + x * 100), Math.round(height / 2 + y * 100), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
            return Array.from(out);
        };
        const near = (actual, expected) => actual.every((value, i) => Math.abs(value - expected[i]) <= 10);
        const COLORS = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [0, 1, 1], [1, 0, 1]];
        const rgba = (color) => [color[0] * 255, color[1] * 255, color[2] * 255, 255];

        // --- a BatchedMesh: three geometries, twelve objects, each with its colour
        const batchScene = new THREE.Scene();
        batchScene.background = new THREE.Color(0x202020);
        const geometries = [new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.SphereGeometry(0.35, 16, 8), new THREE.CylinderGeometry(0.3, 0.3, 0.6, 12)];
        const batch = new THREE.BatchedMesh(12, 2048, 4096, new THREE.MeshBasicMaterial());
        const ids = geometries.map((geometry) => batch.addGeometry(geometry));
        const objects = [];
        for (let i = 0; i < 12; i++) {
            const x = -3.5 + (i % 4), y = 1 - Math.floor(i / 4), color = COLORS[i % COLORS.length];
            const id = batch.addInstance(ids[i % ids.length]);
            batch.setMatrixAt(id, new THREE.Matrix4().makeTranslation(x, y, 0));
            batch.setColorAt(id, new THREE.Color().setRGB(color[0], color[1], color[2]));
            objects.push({x, y, color});
        }
        batchScene.add(batch);

        // --- compressed textures: 2x2 blocks of 4x4 pixels, one colour per block
        const dxt1 = ([r, g, b]) => {
            const c = (r * 31) << 11 | (g * 63) << 5 | b * 31;
            return [c & 255, c >> 8, c & 255, c >> 8, 0, 0, 0, 0];
        };
        const etc2 = ([r, g, b]) => [r * 255, g * 255, b * 255, 0, 0, 0, 0, 0];
        const blocks = (encode, order) => new Uint8Array(order.flatMap((k) => encode(COLORS[k])));
        // An ETC2 block of this kind adds 2 to every channel.  As sRGB values that is next to nothing; as linear
        // values the 2 would become 22 on the way to the frame.  So the ETC2 texture is an sRGB one.
        const formats = [{name: 'ETC2', extension: 'WEBGL_compressed_texture_etc', format: THREE.RGB_ETC2_Format, encode: etc2, colorSpace: THREE.SRGBColorSpace},
            {name: 'BC1', extension: 'WEBGL_compressed_texture_s3tc', format: THREE.RGB_S3TC_DXT1_Format, encode: dxt1, colorSpace: THREE.NoColorSpace}];
        const textureScene = new THREE.Scene();
        const planes = [];
        const plain = (texture) => {
            texture.minFilter = texture.magFilter = THREE.NearestFilter;
            texture.needsUpdate = true;
            return texture;
        };
        formats.forEach(({name, extension, format, encode, colorSpace}, row) => {
            if (!renderer.extensions.has(extension)) return console.log(`skipped: the driver has no ${extension}`);
            // The texture, and beside it the second layer of an array texture.
            const texture = plain(new THREE.CompressedTexture([{data: blocks(encode, [0, 1, 2, 3]), width: 8, height: 8}], 8, 8, format));
            texture.colorSpace = colorSpace;
            const array = plain(new THREE.CompressedArrayTexture([{data: blocks(encode, [3, 3, 3, 3, 4, 5, 0, 1]), width: 8, height: 8}], 8, 8, 2, format));
            const layered = new THREE.ShaderMaterial({
                glslVersion: THREE.GLSL3,
                uniforms: {map: {value: array}, layer: {value: 1}},
                vertexShader: 'out vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
                fragmentShader: 'precision highp sampler2DArray; uniform sampler2DArray map; uniform float layer; in vec2 vUv; out vec4 color; void main() { color = texture(map, vec3(vUv, layer)); }'
            });
            [[new THREE.MeshBasicMaterial({map: texture}), [0, 1, 2, 3]], [layered, [4, 5, 0, 1]]].forEach(([material, order], column) => {
                const plane = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), material);
                plane.position.set(1.2 + column * 1.9, 1 - row * 2, 0);
                textureScene.add(plane);
                planes.push({name: `${name} ${column ? 'array texture, layer 1' : 'texture'}`, x: plane.position.x, y: plane.position.y, order});
            });
        });

        renderer.render(batchScene, camera);
        const batchCalls = renderer.info.render.calls;
        renderer.autoClear = false;
        renderer.render(textureScene, camera);

        check(gl.getError() === gl.NO_ERROR, 'the frame left a WebGL error');
        for (const {x, y, color} of objects) {
            const pixel = pixelAt(x, y);
            check(near(pixel, rgba(color)), `the object at ${x}, ${y}: expected ${rgba(color)}, got ${pixel}`);
        }
        check(near(pixelAt(-3, 1), [0x20, 0x20, 0x20, 255]), `between the objects: the background, got ${pixelAt(-3, 1)}`);
        // With the extension, the twelve objects are one draw call.
        check(renderer.extensions.has('WEBGL_multi_draw'), 'WEBGL_multi_draw is offered');
        check(batchCalls === 1, `the BatchedMesh took ${batchCalls} draw calls, not 1`);
        // The first block of the data is the bottom left one (flipY is off for compressed textures).
        for (const {name, x, y, order} of planes) {
            [[-0.4, -0.4], [0.4, -0.4], [-0.4, 0.4], [0.4, 0.4]].forEach(([dx, dy], k) => {
                const pixel = pixelAt(x + dx, y + dy);
                check(near(pixel, rgba(COLORS[order[k]])), `${name}, block ${k}: expected ${rgba(COLORS[order[k]])}, got ${pixel}`);
            });
        }
        check(planes.length >= 2, 'ETC2 textures were drawn');
        console.log(`three.js r${THREE.REVISION}, ${gl.getParameter(gl.VERSION)}`);
        console.log(`the BatchedMesh: ${batchCalls} draw call(s); compressed textures drawn: ${planes.map((plane) => plane.name).join(', ')}`);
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
