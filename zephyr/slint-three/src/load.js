// A load test for slint-three (-DSLINT_THREE_SCENE=.../load.js): how much a
// page can draw before the frame rate falls.  Each step shows one kind of
// load for a few seconds and prints one line.
//
//   meshes N     N meshes that all move, each with a material of its own: what
//                an application made of many parts costs (JavaScript)
//   still N      N meshes that do not move (matrixAutoUpdate off)
//   instanced N  N boxes in one InstancedMesh, all moved by the page
//   triangles N  one mesh of about N triangles (GPU)
'use strict';
(function () {
    const renderer = new THREE.WebGLRenderer({antialias: false});
    renderer.setSize(window.innerWidth, window.innerHeight);
    document.body.appendChild(renderer.domElement);
    const gl = renderer.getContext();
    const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 100);
    camera.position.set(0, 0, 14);
    const box = new THREE.BoxGeometry(0.5, 0.5, 0.5);
    const place = (object, i, n) => {
        const columns = Math.ceil(Math.sqrt(n * 1.6)), rows = Math.ceil(n / columns);
        object.position.set((i % columns + 0.5 - columns / 2) * 16 / columns, (Math.floor(i / columns) + 0.5 - rows / 2) * 10 / rows, 0);
        object.scale.setScalar(Math.min(1.6, 20 / columns));
    };
    const colour = (i, n) => new THREE.Color().setHSL(i / n, 0.7, 0.55);

    // Each gives what moves in a frame.
    const loads = {
        meshes(scene, n) {
            const list = [];
            for (let i = 0; i < n; i++) {
                const mesh = new THREE.Mesh(box, new THREE.MeshStandardMaterial({color: colour(i, n), roughness: 0.5}));
                place(mesh, i, n);
                scene.add(mesh);
                list.push(mesh);
            }
            return time => { for (const mesh of list) mesh.rotation.x = mesh.rotation.y = time / 900; };
        },
        still(scene, n) {
            loads.meshes(scene, n);
            scene.updateMatrixWorld();
            scene.traverse(object => { object.matrixAutoUpdate = object.matrixWorldAutoUpdate = false; });
            return () => {};
        },
        instanced(scene, n) {
            const mesh = new THREE.InstancedMesh(box, new THREE.MeshStandardMaterial({roughness: 0.5}), n);
            const one = new THREE.Object3D();
            for (let i = 0; i < n; i++)
                mesh.setColorAt(i, colour(i, n));
            scene.add(mesh);
            return time => {
                for (let i = 0; i < n; i++) {
                    place(one, i, n);
                    one.rotation.x = one.rotation.y = time / 900;
                    one.updateMatrix();
                    mesh.setMatrixAt(i, one.matrix);
                }
                mesh.instanceMatrix.needsUpdate = true;
            };
        },
        triangles(scene, n) {
            const side = Math.round(Math.sqrt(n / 2));
            const mesh = new THREE.Mesh(new THREE.TorusKnotGeometry(3, 1, side * 2, side / 2), new THREE.MeshStandardMaterial({color: 0xff8030, roughness: 0.4}));
            scene.add(mesh);
            return time => { mesh.rotation.y = time / 1100; };
        },
    };
    const steps = [['meshes', 10], ['meshes', 25], ['meshes', 50], ['meshes', 100], ['meshes', 200],
                   ['still', 50], ['still', 100], ['still', 200],
                   ['instanced', 100], ['instanced', 500],
                   ['triangles', 10000], ['triangles', 50000], ['triangles', 200000]];
    const seconds = 3.5;

    let step = -1, scene, move, began, frames, rendering, moving;
    function next() {
        if (++step >= steps.length) {
            console.log('load: done');
            return false;
        }
        if (scene)
            scene.traverse(object => { if (object.material) object.material.dispose(); if (object.geometry && object.geometry !== box) object.geometry.dispose(); });
        scene = new THREE.Scene();
        scene.background = new THREE.Color(0x101820);
        scene.add(new THREE.HemisphereLight(0xbfd9ff, 0x202018, 1.2));
        const sun = new THREE.DirectionalLight(0xffffff, 2.5);
        sun.position.set(3, 5, 8);
        scene.add(sun);
        move = loads[steps[step][0]](scene, steps[step][1]);
        renderer.render(scene, camera); // the shaders and the buffers are not part of the measurement
        began = 0;
        return true;
    }
    function frame(time) {
        const now = performance.now();
        if (!began) {
            began = now;
            frames = rendering = moving = 0;
        } else if (now - began >= seconds * 1000) {
            const [kind, count] = steps[step];
            console.log(`load: ${kind} ${count}: ${(frames * 1000 / (now - began)).toFixed(1)} fps, move ${(moving / frames).toFixed(1)} ms, render ${(rendering / frames).toFixed(1)} ms, ` +
                        `${renderer.info.render.calls} calls, ${renderer.info.render.triangles} triangles, GL error ${gl.getError()}`);
            if (!next())
                return;
            requestAnimationFrame(frame);
            return;
        }
        move(time);
        const moved = performance.now();
        renderer.render(scene, camera);
        moving += moved - now;
        rendering += performance.now() - moved;
        frames++;
        requestAnimationFrame(frame);
    }
    next();
    requestAnimationFrame(frame);
})();
