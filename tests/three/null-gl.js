// three.js on the WebGL stand-in (tests/runtime/lib/null-gl.js): the unmodified
// WebGLRenderer builds its programs for a lit scene and renders frames, and
// nothing is drawn.  It needs no GPU, so it also runs where there is none
// yet (zephyr/three-hello), and it tells how long the JavaScript of a frame
// takes.
//
//   ewgl-run --wait --import THREE=third_party/three/npm/build/three.module.js \
//       tests/runtime/lib/harness.js tests/runtime/lib/null-gl.js tests/three/null-gl.js
'use strict';
test('three.js renders a lit scene of 201 meshes on the WebGL stand-in', () => {
    const renderer = new THREE.WebGLRenderer({antialias: true});
    renderer.setSize(800, 480);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, 800 / 480, 0.1, 100);
    camera.position.set(0, 2, 9);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.5));
    const sun = new THREE.DirectionalLight(0xffffff, 2.5);
    sun.position.set(3, 5, 4);
    scene.add(sun);
    const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1.2, 0.4, 160, 24), new THREE.MeshStandardMaterial({color: 0xff7733}));
    scene.add(knot);
    const box = new THREE.BoxGeometry(0.3, 0.3, 0.3);
    const boxes = [];
    for (let i = 0; i < 200; i++) {
        const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({color: new THREE.Color().setHSL(i / 200, 0.7, 0.5)}));
        mesh.position.set((i % 20 - 9.5) * 0.6, -2 + Math.floor(i / 20) * 0.45, -3 + (i % 3));
        scene.add(mesh);
        boxes.push(mesh);
    }
    const frame = (time) => {
        knot.rotation.y = time / 1500;
        for (const mesh of boxes) mesh.rotation.x = time / 1000;
        const start = performance.now();
        renderer.render(scene, camera);
        return performance.now() - start;
    };
    const first = frame(0);
    assertEqual(renderer.info.render.calls, 201);
    assertEqual(renderer.info.render.triangles, 160 * 24 * 2 + 200 * 12);
    const times = [];
    for (let i = 1; i <= 20; i++) times.push(frame(i * 16));
    times.sort((a, b) => a - b);
    console.log(`three.js r${THREE.REVISION}: first render() ${first.toFixed(0)} ms, then median ${times[10].toFixed(1)} ms, slowest ${times[19].toFixed(1)} ms`);
});
