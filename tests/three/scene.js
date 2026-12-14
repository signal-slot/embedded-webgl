// A lit scene drawn by the unmodified three.js: a textured cube, a sphere, a
// plane that receives shadows, and a line.  It covers the common path of
// WebGLRenderer: programs for several materials, a data texture with
// mipmaps, a shadow map (depth texture), antialiasing and tone mapping.
//
//   mbgl-run --gl 800x600 --wait --import THREE=third_party/three/npm/build/three.module.js \
//       --arg OUT.png tests/three/scene.js
//
// After 30 frames the frame shown last is saved to OUT.png and the run ends
// with 0.  An exception ends it with 1.
'use strict';
(function () {
    const path = __runner.args.split('\n')[0];
    try {
        const renderer = new THREE.WebGLRenderer({antialias: true});
        renderer.setPixelRatio(window.devicePixelRatio);
        renderer.setSize(window.innerWidth, window.innerHeight);
        renderer.shadowMap.enabled = true;
        renderer.toneMapping = THREE.ACESFilmicToneMapping;
        document.body.appendChild(renderer.domElement);

        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x203040);
        const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 100);
        camera.position.set(3, 2.5, 5);
        camera.lookAt(0, 0.5, 0);

        // A checkerboard made here, so that the test needs no image decoder.
        const size = 64, pixels = new Uint8Array(size * size * 4);
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const on = ((x >> 3) + (y >> 3)) & 1, i = (y * size + x) * 4;
                pixels.set(on ? [255, 200, 60, 255] : [40, 90, 200, 255], i);
            }
        }
        const checker = new THREE.DataTexture(pixels, size, size);
        checker.colorSpace = THREE.SRGBColorSpace;
        checker.generateMipmaps = true;
        checker.minFilter = THREE.LinearMipmapLinearFilter;
        checker.magFilter = THREE.NearestFilter;
        checker.needsUpdate = true;

        const cube = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshStandardMaterial({map: checker, roughness: 0.5}));
        cube.position.set(-1, 0.9, 0);
        cube.castShadow = true;
        const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.8, 48, 24), new THREE.MeshPhysicalMaterial({color: 0xd04040, metalness: 0.3, roughness: 0.2, clearcoat: 1}));
        sphere.position.set(1.3, 0.8, 0.4);
        sphere.castShadow = true;
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(12, 12), new THREE.MeshLambertMaterial({color: 0x808890}));
        ground.rotation.x = -Math.PI / 2;
        ground.receiveShadow = true;
        const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-3, 0.02, 2), new THREE.Vector3(0, 0.02, 2.6), new THREE.Vector3(3, 0.02, 2)]),
            new THREE.LineBasicMaterial({color: 0xffffff}));
        scene.add(cube, sphere, ground, line);

        scene.add(new THREE.HemisphereLight(0xbfd8ff, 0x404030, 0.8));
        const sun = new THREE.DirectionalLight(0xffffff, 2.5);
        sun.position.set(4, 6, 3);
        sun.castShadow = true;
        sun.shadow.mapSize.set(1024, 1024);
        scene.add(sun);

        let frame = 0;
        renderer.setAnimationLoop(() => {
            cube.rotation.y = frame * 0.02;
            renderer.render(scene, camera);
            if (++frame === 30) {
                renderer.setAnimationLoop(null);
                const gl = renderer.getContext();
                console.log(`three.js r${THREE.REVISION}, ${gl.getParameter(gl.VERSION)}, error ${gl.getError()}`);
                console.log(`calls ${renderer.info.render.calls}, triangles ${renderer.info.render.triangles}, programs ${renderer.info.programs.length}`);
                // The frame is shown when the animation frame ends; after that it can be saved.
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
})();
