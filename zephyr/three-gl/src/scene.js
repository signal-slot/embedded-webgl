// What three-gl shows: a lit scene drawn by the unmodified three.js, turning
// for ever.  Three kinds of material, so that a GPU driver whose shader
// compiler refuses one still shows the others: a knot (MeshStandardMaterial),
// a ring of boxes (MeshLambertMaterial) and a grid of lines
// (LineBasicMaterial).  Once a second it prints the frame rate.
'use strict';
(function () {
    const renderer = new THREE.WebGLRenderer({antialias: false, powerPreference: 'high-performance'});
    renderer.setSize(window.innerWidth, window.innerHeight);
    document.body.appendChild(renderer.domElement);
    const gl = renderer.getContext();
    console.log(`three.js r${THREE.REVISION}, ${gl.getParameter(gl.VERSION)}, ${gl.getParameter(gl.RENDERER)}, ` +
                `${renderer.domElement.width}x${renderer.domElement.height}`);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x101820);
    const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 100);
    camera.position.set(0, 2.2, 7);
    camera.lookAt(0, 0.4, 0);

    scene.add(new THREE.HemisphereLight(0xbfd9ff, 0x202018, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2.5);
    sun.position.set(3, 5, 2);
    scene.add(sun);

    const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1, 0.34, 120, 16),
                                new THREE.MeshStandardMaterial({color: 0xff8030, roughness: 0.35, metalness: 0.2}));
    knot.position.y = 0.9;
    scene.add(knot);

    const ring = new THREE.Group();
    const box = new THREE.BoxGeometry(0.5, 0.5, 0.5);
    for (let i = 0; i < 12; i++) {
        const angle = i / 12 * Math.PI * 2;
        const mesh = new THREE.Mesh(box, new THREE.MeshLambertMaterial({color: new THREE.Color().setHSL(i / 12, 0.7, 0.55)}));
        mesh.position.set(Math.cos(angle) * 3, 0.2, Math.sin(angle) * 3);
        ring.add(mesh);
    }
    scene.add(ring);

    const grid = new THREE.GridHelper(12, 12, 0x6080a0, 0x304050);
    grid.position.y = -0.4;
    scene.add(grid);

    // What the driver said about each program, once: a program that did not
    // link draws nothing, and three.js goes on.
    function reportPrograms() {
        for (const program of renderer.info.programs) {
            const diagnostics = program.diagnostics;
            if (diagnostics && !diagnostics.runnable)
                console.error(`program ${program.name} does not run: ${diagnostics.programLog} ${diagnostics.vertexShader.log} ${diagnostics.fragmentShader.log}`);
        }
        console.log(`programs ${renderer.info.programs.length}, draw calls ${renderer.info.render.calls}, ` +
                    `triangles ${renderer.info.render.triangles}, GL error ${gl.getError()}`);
    }

    let frames = 0, since = performance.now(), slowest = 0, last = since, first = true, rendering = 0;
    function frame(time) {
        knot.rotation.x = time / 1700;
        knot.rotation.y = time / 1100;
        ring.rotation.y = -time / 2300;
        for (const mesh of ring.children)
            mesh.rotation.x = mesh.rotation.z = time / 900;
        const began = performance.now();
        renderer.render(scene, camera);
        if (first) {
            console.log(`first render() ${(performance.now() - began).toFixed(0)} ms`);
            reportPrograms();
            first = false;
        }
        const now = performance.now();
        rendering += now - began;
        slowest = Math.max(slowest, now - last);
        last = now;
        if (++frames, now - since >= 1000) {
            // render() is the page's own part of a frame; the rest is showing
            // it and waiting for the next one.
            console.log(`${(frames * 1000 / (now - since)).toFixed(1)} frames per second, slowest ${slowest.toFixed(0)} ms, render() ${(rendering / frames).toFixed(1)} ms a frame`);
            rendering = 0;
            frames = 0;
            slowest = 0;
            since = now;
        }
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
})();
