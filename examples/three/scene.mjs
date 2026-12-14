// The page of the Slint and Flutter examples (bindings/): a three.js scene
// with OrbitControls.  It tells the
// application how many frames it has drawn and where the camera is, and
// takes the colour of the knot from the application.

import * as THREE from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';

const canvas = document.createElement('canvas');
document.body.appendChild(canvas);
const renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: true});
renderer.setClearColor(0x000000, 0); // the Slint scene shows through

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
camera.position.set(0, 1.5, 6);
scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.5));
const sun = new THREE.DirectionalLight(0xffffff, 2.5);
sun.position.set(3, 5, 4);
scene.add(sun);

const material = new THREE.MeshStandardMaterial({color: 0xff7733, roughness: 0.35, metalness: 0.4});
const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1.2, 0.4, 160, 24), material);
scene.add(knot);
const grid = new THREE.GridHelper(10, 10, 0x8899aa, 0x556677);
grid.position.y = -2;
scene.add(grid);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;

const resize = () => {
    renderer.setPixelRatio(devicePixelRatio);
    renderer.setSize(innerWidth, innerHeight, false);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
};
addEventListener('resize', resize);
resize();

let spinning = true;
addEventListener('message', (event) => {
    if (typeof event.data.color === 'string') material.color.set(event.data.color);
    if (typeof event.data.spinning === 'boolean') spinning = event.data.spinning;
});
let keys = 0;
addEventListener('keydown', () => { ++keys; });

let frames = 0;
renderer.setAnimationLoop((time) => {
    if (spinning) knot.rotation.y = time / 1500;
    controls.update();
    renderer.render(scene, camera);
    ++frames;
    if (frames % 10 === 0) {
        embedder.postMessage({frames, keys, width: canvas.width, height: canvas.height, camera: camera.position.toArray().map((v) => Math.round(v * 100) / 100),
            color: '#' + material.color.getHexString()});
    }
});
