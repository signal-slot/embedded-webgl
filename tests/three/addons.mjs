// The addons of three.js as an application uses them: imported by their bare
// names through an import map, the way the three.js manual shows.
//
//   ewgl-run --gl 800x600 --wait --import-map tests/three/map.json --arg OUT.png --import =tests/three/addons.mjs
//
// What it covers beyond scene.js:
//   - RoomEnvironment and PMREMGenerator: cube maps and half-float render targets
//   - GLTFExporter and GLTFLoader: a binary glTF with an embedded PNG texture,
//     which goes through Blob, an object URL and the image decoder
//   - EffectComposer with UnrealBloomPass and OutputPass: render-target chains
//   - OrbitControls: listeners on the canvas, and a drag made of pointer events
//
// After 20 frames the frame shown last is saved to OUT.png; the run ends with
// 0, or with 1 after an exception.
import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import {GLTFExporter} from 'three/addons/exporters/GLTFExporter.js';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {EffectComposer} from 'three/addons/postprocessing/EffectComposer.js';
import {RenderPass} from 'three/addons/postprocessing/RenderPass.js';
import {UnrealBloomPass} from 'three/addons/postprocessing/UnrealBloomPass.js';
import {OutputPass} from 'three/addons/postprocessing/OutputPass.js';

const path = __runner.args.split('\n')[0];
const step = (name) => console.log(`step: ${name}`);

try {
    const renderer = new THREE.WebGLRenderer({antialias: true});
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    document.body.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x101820);
    step('environment');
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 100);
    camera.position.set(0, 1.5, 6);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0.5, 0);
    controls.update();

    // A model made here, written as binary glTF and read back.
    step('export');
    const size = 32, pixels = new Uint8Array(size * size * 4);
    for (let i = 0; i < size * size; i++) pixels.set(((i % size >> 2) + (i / size >> 2)) & 1 ? [240, 240, 240, 255] : [30, 160, 90, 255], i * 4);
    const texture = new THREE.DataTexture(pixels, size, size);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
    const source = new THREE.Group();
    const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.7, 0.25, 128, 24), new THREE.MeshStandardMaterial({map: texture, metalness: 0.6, roughness: 0.25}));
    knot.name = 'knot';
    knot.position.y = 0.6;
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.25, 24, 12), new THREE.MeshStandardMaterial({color: 0x000000, emissive: 0xffaa33, emissiveIntensity: 6}));
    lamp.name = 'lamp';
    lamp.position.set(1.8, 1.4, 0);
    source.add(knot, lamp);
    const glb = await new GLTFExporter().parseAsync(source, {binary: true});
    console.log(`glb: ${glb.byteLength} bytes`);

    step('load');
    const gltf = await new GLTFLoader().parseAsync(glb, '');
    const loaded = gltf.scene.getObjectByName('knot');
    const image = loaded.material.map.image;
    console.log(`loaded: ${gltf.scene.children.length} objects, texture ${image.width}x${image.height} (${image.constructor.name})`);
    scene.add(gltf.scene);

    step('composer');
    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.6, 0.4, 0.9));
    composer.addPass(new OutputPass());

    // A drag with the first button turns the camera around the target.  The
    // input comes from the embedder, as from a user: OrbitControls captures
    // the pointer, which only a real pointer allows.
    step('drag');
    const before = camera.position.clone();
    const input = (...args) => new Promise((resolve) => { __runner.input(...args); setTimeout(resolve, 50); });
    await input('mouse', 'move', 400, 300, 0, 0);
    await input('mouse', 'press', 400, 300, 0, 1);
    await input('mouse', 'move', 520, 260, 0, 1);
    await input('mouse', 'release', 520, 260, 0, 0);
    controls.update();
    const moved = camera.position.distanceTo(before);
    console.log(`camera moved by ${moved.toFixed(3)}`);
    if (!(moved > 0.5)) throw new Error('the drag did not turn the camera');

    step('render');
    let frame = 0;
    renderer.setAnimationLoop(() => {
        loaded.rotation.y = frame * 0.03;
        composer.render();
        if (++frame === 20) {
            renderer.setAnimationLoop(null);
            const gl = renderer.getContext();
            console.log(`three.js r${THREE.REVISION}, error ${gl.getError()}, programs ${renderer.info.programs.length}`);
            setTimeout(() => {
                console.log(path && __runner.screenshot(path) ? `saved ${path}` : 'no frame saved');
                __runner.quit(0);
            }, 200);
        }
    });
} catch (error) {
    console.error(error && error.stack || String(error));
    __runner.quit(1);
}
