// three.js with its WebGPURenderer, unmodified, on the WebGPU of the runtime.
//
//   ewgl-run --gl 400x300 --wait --import-map tests/three/webgpu-map.json
//       --arg SCENE --arg OUT-webgpu.png --arg OUT-webgl.png --import =tests/three/webgpu.mjs
//
// SCENE is one of the names in `scenes` below.  The scene is drawn twice: by
// the WebGPU backend of the renderer, and by its WebGL 2 backend
// (forceWebGL), which is the reference.  The two frames are saved and
// compared; see `compare` for what may differ.  The run ends with 0 when the
// WebGPU backend was used, nothing was reported as an error, and the frames agree.
import * as THREE from 'three';
import {
    Fn, color, float, instanceIndex, instancedArray, mix, pass, positionLocal, texture as textureNode, uniform, uv, vec2, vec3, vec4
} from 'three/tsl';

const [sceneName, webgpuPath, webglPath] = __runner.args.split('\n');
const width = window.innerWidth, height = window.innerHeight;

// What three.js and the runtime report while the test runs.
const problems = [];
for (const level of ['error', 'warn']) {
    const original = console[level];
    console[level] = (...args) => { problems.push(`${level}: ${args.map(String).join(' ')}`); original.apply(console, args); };
}
addEventListener('error', (event) => problems.push(`uncaught: ${event.message}`));
addEventListener('unhandledrejection', (event) => problems.push(`unhandled rejection: ${event.reason}`));

const camera = () => {
    const c = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
    c.position.set(3, 2.5, 5);
    c.lookAt(0, 0.4, 0);
    return c;
};
const lights = (scene) => {
    scene.add(new THREE.HemisphereLight(0xbfd8ff, 0x404030, 0.8));
    const sun = new THREE.DirectionalLight(0xffffff, 2.5);
    sun.position.set(4, 6, 3);
    scene.add(sun);
    return sun;
};
// A checkerboard without filtering surprises: its squares are large on the screen.
const checker = (a, b) => {
    const size = 64, pixels = new Uint8Array(size * size * 4);
    for (let i = 0; i < size * size; i++) pixels.set(((i % size >> 4) + (i / size >> 4)) & 1 ? a : b, i * 4);
    const map = new THREE.DataTexture(pixels, size, size);
    map.colorSpace = THREE.SRGBColorSpace;
    map.magFilter = THREE.LinearFilter;
    map.minFilter = THREE.LinearMipmapLinearFilter;
    map.generateMipmaps = true;
    map.needsUpdate = true;
    return map;
};

// Each scene: (renderer) -> {scene, camera, frame?(index), render?()}.
const scenes = {
    // Lit meshes with a shadow: materials, lights, a depth pass, a depth texture that is sampled.
    async lit(renderer) {
        renderer.shadowMap.enabled = true;
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x20252b);
        const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({color: 0xd9743a, roughness: 0.4, metalness: 0.1}));
        cube.position.set(-1, 0.5, 0);
        cube.rotation.y = 0.5;
        cube.castShadow = true;
        const ball = new THREE.Mesh(new THREE.SphereGeometry(0.6, 48, 24), new THREE.MeshPhysicalMaterial({color: 0x3a8fd9, roughness: 0.2, clearcoat: 1}));
        ball.position.set(1, 0.6, 0.3);
        ball.castShadow = true;
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({color: 0x8a8f96, roughness: 0.9}));
        ground.rotation.x = -Math.PI / 2;
        ground.receiveShadow = true;
        scene.add(cube, ball, ground);
        const sun = lights(scene);
        sun.castShadow = true;
        sun.shadow.mapSize.set(1024, 1024);
        return {scene, camera: camera()};
    },
    // Textures: bytes with mipmaps, a 2D canvas, transparency, and a TSL node that samples.
    async textures(renderer) {
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x101820);
        lights(scene);
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({map: checker([240, 240, 240, 255], [30, 160, 90, 255])}));
        ground.rotation.x = -Math.PI / 2;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 128;
        const c = canvas.getContext('2d');
        c.fillStyle = '#204080';
        c.fillRect(0, 0, 128, 128);
        c.fillStyle = '#ffd040';
        c.fillRect(16, 16, 96, 40);
        c.fillStyle = '#e04040';
        c.fillRect(40, 72, 48, 40);
        const canvasTexture = new THREE.CanvasTexture(canvas);
        canvasTexture.colorSpace = THREE.SRGBColorSpace;
        const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), new THREE.MeshBasicMaterial({map: canvasTexture}));
        sign.position.set(-1.2, 1, 0);
        const glass = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), new THREE.MeshBasicMaterial({map: checker([255, 255, 255, 255], [255, 80, 80, 60]), transparent: true}));
        glass.position.set(0.2, 1, 1);
        const material = new THREE.MeshBasicNodeMaterial();
        material.colorNode = mix(textureNode(canvasTexture, uv().mul(2).fract()), color(0x40ff80), uv().y);
        const node = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
        node.position.set(1.6, 0.5, -0.5);
        node.rotation.y = 0.6;
        scene.add(ground, sign, glass, node);
        return {scene, camera: camera()};
    },
    // A render target and post-processing: the scene goes through a pass node and a colour change.
    async post(renderer) {
        const {scene, camera: cam} = await scenes.lit(renderer);
        const target = new THREE.RenderTarget(128, 128);
        const inner = new THREE.Scene();
        inner.background = new THREE.Color(0x802020);
        const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.6, 0.2, 64, 12), new THREE.MeshNormalMaterial());
        inner.add(knot);
        const innerCamera = new THREE.PerspectiveCamera(50, 1, 0.1, 10);
        innerCamera.position.z = 3;
        const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.5), new THREE.MeshBasicMaterial({map: target.texture}));
        screen.position.set(0, 1.6, -1);
        scene.add(screen);
        const pipeline = new THREE.RenderPipeline(renderer);
        const scenePass = pass(scene, cam);
        // Vignette and a tint: the output of the pass is read as a texture.
        const centre = uv().sub(0.5).length();
        pipeline.outputNode = scenePass.getTextureNode().mul(vec4(1.0, 0.9, 0.8, 1)).mul(float(1).sub(centre.mul(0.8)));
        return {scene, camera: cam, render() {
            renderer.setRenderTarget(target);
            renderer.render(inner, innerCamera);
            renderer.setRenderTarget(null);
            pipeline.render();
        }};
    },
    // An InstancedMesh with a colour for each instance.
    async instancing(renderer) {
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x15181c);
        lights(scene);
        const count = 400;
        const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.16, 0.16, 0.16), new THREE.MeshStandardMaterial({roughness: 0.5}), count);
        const matrix = new THREE.Matrix4(), tint = new THREE.Color();
        for (let i = 0; i < count; i++) {
            const x = i % 20, z = Math.floor(i / 20);
            matrix.makeRotationY(i * 0.1).setPosition((x - 9.5) * 0.25, 0.3 + 0.2 * Math.sin(x * 0.6) * Math.cos(z * 0.6), (z - 9.5) * 0.25);
            mesh.setMatrixAt(i, matrix);
            mesh.setColorAt(i, tint.setHSL(x / 20, 0.7, 0.35 + z / 60));
        }
        scene.add(mesh);
        return {scene, camera: camera()};
    },
    // A compute node (TSL) moves points that are then drawn as instances.
    // The WebGL backend of three.js computes with transform feedback, which
    // the WebGL of this runtime does not have yet.  So the reference frame has
    // the same points, placed by the same arithmetic in JavaScript.
    async compute(renderer) {
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x0c1014);
        lights(scene);
        const count = 256, frames = 6, turnPerFrame = 0.05;
        const material = new THREE.MeshStandardNodeMaterial({roughness: 0.4});
        material.colorNode = vec3(float(instanceIndex).div(count), 0.5, float(1).sub(float(instanceIndex).div(count)));
        const mesh = new THREE.InstancedMesh(new THREE.SphereGeometry(0.06, 12, 8), material, count);
        mesh.frustumCulled = false;
        scene.add(mesh);
        if (renderer.backend.isWebGPUBackend !== true) {
            const matrix = new THREE.Matrix4();
            for (let i = 0; i < count; i++) {
                const ring = Math.floor(i / 16), slot = i % 16;
                // Where the point starts, and the turns of all frames.
                const angle = slot * Math.PI / 8 + frames * turnPerFrame, radius = ring * 0.12 + 0.4;
                mesh.setMatrixAt(i, matrix.makeTranslation(Math.cos(angle) * radius, ring * 0.1, Math.sin(angle) * radius));
            }
            return {scene, camera: camera()};
        }
        const positions = instancedArray(count, 'vec3');
        const step = uniform(turnPerFrame);
        const init = Fn(() => {
            const i = float(instanceIndex);
            const ring = i.div(16).floor(), slot = i.mod(16);
            const angle = slot.mul(Math.PI / 8);
            const radius = ring.mul(0.12).add(0.4);
            positions.element(instanceIndex).assign(vec3(angle.cos().mul(radius), ring.mul(0.1), angle.sin().mul(radius)));
        })().compute(count);
        // Each run turns every point a little further around the axis.
        const turn = Fn(() => {
            const p = positions.element(instanceIndex);
            const c = step.cos(), s = step.sin();
            p.assign(vec3(p.x.mul(c).sub(p.z.mul(s)), p.y, p.x.mul(s).add(p.z.mul(c))));
        })().compute(count);
        await renderer.computeAsync(init);
        material.positionNode = positionLocal.add(positions.toAttribute());
        return {scene, camera: camera(), frame() { renderer.compute(turn); }};
    }
};

// The frame shown last: {width, height, data}.
const shown = () => {
    const frame = __runner.frame();
    if (!frame) throw new Error('no frame was shown');
    return {width: frame.width, height: frame.height, data: new Uint8Array(frame.data)};
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const frames = 6;

// Draws the scene with one backend and gives the frame shown last.
const draw = async (forceWebGL, path) => {
    const renderer = new THREE.WebGPURenderer({antialias: false, forceWebGL});
    renderer.setSize(width, height);
    document.body.appendChild(renderer.domElement);
    await renderer.init();
    const isWebGPU = renderer.backend.isWebGPUBackend === true;
    const made = await scenes[sceneName](renderer);
    await new Promise((resolve, reject) => {
        let index = 0;
        renderer.setAnimationLoop(() => {
            try {
                made.frame?.(index);
                if (made.render) made.render(); else renderer.render(made.scene, made.camera);
                if (++index === frames) { renderer.setAnimationLoop(null); resolve(); }
            } catch (error) { renderer.setAnimationLoop(null); reject(error); }
        });
    });
    // The frame is shown when the animation frame ends.
    await sleep(200);
    const frame = shown();
    console.log(path && __runner.screenshot(path) ? `saved ${path}` : 'no frame saved');
    const info = `calls ${renderer.info.render.calls}, triangles ${renderer.info.render.triangles}`;
    renderer.dispose();
    renderer.domElement.remove();
    return {frame, isWebGPU, info};
};

// How far two frames are apart:
//  - `mean`: the average difference of a colour channel, of 255;
//  - `far`: the share of pixels where a channel differs by more than 32.
// The two backends of three.js run the same node materials through different
// shader languages (WGSL and GLSL), so a frame may differ in single pixels at
// the edges of triangles and where a texture is filtered.  On Mesa llvmpipe
// four of the five scenes come out the same in every pixel, and `textures`
// differs by a mean of 0.016 with 0.06 % of the pixels far apart.  The limits
// are a mean of 0.1 and 0.15 %: a camera that stands 0.01 units to the side
// is already beyond them (a mean of 0.16, 0.22 %).
const limits = {mean: 0.1, far: 0.0015};
const compare = (a, b) => {
    if (a.width !== b.width || a.height !== b.height) throw new Error(`the frames have different sizes: ${a.width}x${a.height} and ${b.width}x${b.height}`);
    let sum = 0, far = 0;
    for (let i = 0; i < a.data.length; i += 4) {
        let most = 0;
        for (let c = 0; c < 4; c++) {
            const d = Math.abs(a.data[i + c] - b.data[i + c]);
            sum += d;
            most = Math.max(most, d);
        }
        if (most > 32) far++;
    }
    return {mean: sum / a.data.length, far: far / (a.data.length / 4)};
};
// A frame that is one colour shows nothing of the scene.
const colours = (frame) => {
    const seen = new Set();
    for (let i = 0; i < frame.data.length; i += 4 * 97) seen.add((frame.data[i] >> 3) << 10 | (frame.data[i + 1] >> 3) << 5 | frame.data[i + 2] >> 3);
    return seen.size;
};

try {
    if (!scenes[sceneName]) throw new Error(`no scene named ${sceneName}`);
    if (!navigator.gpu) { console.log('no WebGPU adapter'); __runner.quit(77); }
    const gpu = await draw(false, webgpuPath);
    console.log(`three.js r${THREE.REVISION}, ${sceneName}, WebGPU backend: ${gpu.isWebGPU}, ${gpu.info}, ${colours(gpu.frame)} colours`);
    const gl = await draw(true, webglPath);
    console.log(`WebGL 2 backend: ${!gl.isWebGPU}, ${gl.info}, ${colours(gl.frame)} colours`);
    const difference = compare(gpu.frame, gl.frame);
    console.log(`difference: mean ${difference.mean.toFixed(3)} of 255, ${(difference.far * 100).toFixed(3)} % of the pixels far apart`);
    const failures = [];
    if (!gpu.isWebGPU) failures.push('the first renderer did not use the WebGPU backend');
    if (gl.isWebGPU) failures.push('the second renderer did not use the WebGL backend');
    if (colours(gpu.frame) < 8) failures.push('the WebGPU frame shows no scene');
    if (problems.length) failures.push(`${problems.length} problems were reported:\n  ${problems.join('\n  ')}`);
    if (difference.mean > limits.mean || difference.far > limits.far) failures.push('the frames of the two backends differ too much');
    for (const failure of failures) console.log(`FAILED: ${failure}`);
    __runner.quit(failures.length ? 1 : 0);
} catch (error) {
    console.error(error && error.stack || String(error));
    __runner.quit(1);
}
