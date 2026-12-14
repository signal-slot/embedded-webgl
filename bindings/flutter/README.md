# embedded_webgl for Flutter

A page with WebGL 2 (three.js, MapLibre GL JS, ...) inside a Flutter
application, without a browser and without a web view.

The page runs in the embedded-webgl runtime (V8 and a WebGL 2 binding) on a
thread of its own.  It draws into OpenGL textures; Flutter shows them through
a `Texture` widget, without a copy.  Flutter widgets can lie under the page
and over it.

Linux only, for now.

## Use

```dart
final controller = WebGLController(
  baseUrl: Uri.directory('/path/to/web').toString(),
  importMap: '{"imports": {"three": "./three.module.js"}}',
);
controller.importModule('./main.mjs');
controller.messages.listen((value) => print('the page says $value'));
controller.postMessage({'color': '#3388ff'});
...
WebGLView(controller: controller)
```

- `WebGLView` gives the page its size and sends it the mouse, the wheel and
  the keyboard.  It takes the keyboard focus when it is pressed.
- App to page: `postMessage(value)` is a `message` event on the page's
  `window`.  Page to app: `embedder.postMessage(value)` arrives in
  `controller.messages`.  Values are JSON.
- `controller.errors` has the scripts that failed.
- `controller.loadPage(address)` loads a page from its HTML document, as a
  browser does: `http:`, `https:`, `file:` or `data:`, or an address
  relative to `baseUrl`.  The document becomes the page's document,
  `location` its address, and its scripts run by the rules of HTML.  Scripts
  and modules given before `loadPage` run first; those given after it run
  when the page's `load` event was dispatched.  A controller loads one page.
  `docs/compatibility.md` 4.5 (Japanese) lists what is left out.

## Pointer lock

A page may lock the pointer (`element.requestPointerLock()`), as a game does
that turns its camera with the mouse.

- `WebGLView` hides the mouse cursor while the page has the pointer.
- The page gets `movementX` and `movementY` from the positions Flutter
  reports, at the place where the lock began.
- Escape, the loss of the focus, and `controller.exitPointerLock()` end the
  lock.  `controller.pointerLocked` is a `ValueListenable<bool>` of the state.

What is missing: Flutter has no way to keep the pointer inside the view (a
pointer grab or a warp), and none to get the motion of the mouse without a
position.  So the motion stops when the hidden pointer reaches an edge of
the view, and the pointer can leave the window.
- Call `controller.dispose()` when the page is no longer needed.

## Build

The plugin needs `libembedded-webgl.so`, which the CMake build at the top of
the repository makes.  The plugin looks for it in `<repository>/build`.  Set
the environment variable `EWGL_LIB_DIR` to use another directory.  The
library and V8's ICU data are copied into the application's bundle.

## OpenGL ES is required

The page shares its textures with Flutter's OpenGL context.  This works only
when that context is OpenGL ES on EGL.  GTK chooses desktop OpenGL where it
can, so the application must ask for OpenGL ES before GTK starts.  Add this
at the top of `main()` in `linux/main.cc`:

```cpp
g_setenv("GDK_GL", "gles", FALSE);
```

Without it the page is not made, and `controller.errors` says that the
scene's context is not an OpenGL ES context.  X11 with GLX does not work.

## Example and test

`example/` shows `examples/three/scene.mjs` of the repository.

```sh
export EWGL_EXAMPLE_DIR=<repository>/examples/three
export EWGL_THREE_DIR=<repository>/third_party/three/npm
cd example && ../../../tools/flutter.sh run -d linux
```

`tools/flutter.sh` is `flutter` with its package cache inside the repository.

`tools/test-flutter.sh` runs the integration test
(`example/integration_test/three_test.dart`) with a real engine and a real
window: a drag turns the camera, a key arrives, a button changes the colour,
and the page locks the pointer and gets its motion.
It runs only inside `tools/run-headless.sh`.

## Not done yet

- Touch arrives as a mouse.
- Text input (IME) does not reach the page.
- Android, iOS, macOS and Windows.
