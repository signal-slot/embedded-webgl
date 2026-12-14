/// embedded-webgl for Flutter: a page with WebGL 2 (three.js, MapLibre GL JS,
/// ...) inside a Flutter application, without a browser.
///
/// ```dart
/// final controller = WebGLController(
///   baseUrl: Uri.directory('/path/to/web').toString(),
///   importMap: '{"imports": {"three": "./three.module.js"}}',
/// );
/// controller.importModule('./main.mjs');
/// controller.messages.listen((value) => print('the page says $value'));
/// ...
/// WebGLView(controller: controller)
/// ```
///
/// The page draws into OpenGL textures that Flutter shows without a copy.
/// Linux only, for now.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

/// A script of the page failed, or the page could not be made.
class WebGLError {
  const WebGLError(this.message, this.stack);
  final String message;
  final String stack;
  @override
  String toString() => stack.isEmpty ? message : '$message\n$stack';
}

/// The page shown by a [WebGLView].
///
/// The page begins when its view is first laid out and drawn; what is asked
/// of it before waits until then.
class WebGLController {
  /// [baseUrl]: what relative script names and module addresses are resolved
  /// against, the address of a directory (`Uri.directory(path).toString()`).
  /// [importMap]: an import map as JSON text.  [url]: the page's address
  /// (`location.href`).
  WebGLController({this.baseUrl, this.importMap, this.url}) {
    _Channel.ensure();
  }

  final String? baseUrl;
  final String? importMap;
  final String? url;

  final Completer<int> _created = Completer<int>();
  final StreamController<Object?> _messages = StreamController<Object?>.broadcast();
  final StreamController<WebGLError> _errors = StreamController<WebGLError>.broadcast();
  final ValueNotifier<bool> _pointerLocked = ValueNotifier<bool>(false);
  bool _creating = false;
  bool _disposed = false;

  /// What the page gives `embedder.postMessage(value)`, decoded from JSON.
  Stream<Object?> get messages => _messages.stream;

  /// Scripts that failed.  They are also written to the log.
  Stream<WebGLError> get errors => _errors.stream;

  /// Whether the page has the pointer (`Element.requestPointerLock()`).
  /// While it has, the [WebGLView] hides the mouse cursor.  Flutter cannot
  /// keep the pointer inside the view or report motion without a position,
  /// so the page gets the motion between the positions Flutter reports: it
  /// stops when the hidden pointer reaches an edge of the view.
  ValueListenable<bool> get pointerLocked => _pointerLocked;

  /// The id of the Flutter texture, once the page is created.
  Future<int> get textureId => _created.future;

  Future<void> _invoke(String method, Map<String, Object?> arguments) async {
    final int id = await _created.future;
    if (_disposed) return;
    await _Channel.channel.invokeMethod<void>(method, <String, Object?>{'id': id, ...arguments});
  }

  /// Runs a classic script.  Scripts run in the order of the calls, after
  /// the modules imported before them.
  Future<void> runScript(String source, {String name = 'script'}) => _invoke('runScript', {'source': source, 'name': name});

  /// Imports an ES module as `import(address)` does: a full address, one
  /// relative to [baseUrl] (`./main.mjs`), or a name of the import map.  With
  /// [global], the module's namespace becomes that global variable.
  Future<void> importModule(String address, {String? global}) =>
      _invoke('importModule', {'address': address, if (global != null) 'global': global});

  /// Loads the HTML document at [address] (`http:`, `https:`, `file:`,
  /// `data:`, or relative to [baseUrl]) as a browser does: the document
  /// becomes the page's document, `location` its address, and its scripts
  /// run.  Scripts and modules given before this call run first; those given
  /// after it run when the page's `load` event was dispatched.  A controller
  /// loads one page.  A document or a script that cannot be read arrives in
  /// [errors].
  Future<void> loadPage(String address) => _invoke('loadPage', {'address': address});

  /// Ends the page's pointer lock, as the Escape key does.
  Future<void> exitPointerLock() => _invoke('pointerLockLost', {});

  /// Dispatches a `message` event on the page's window; `event.data` is
  /// [value], which must be encodable as JSON.
  Future<void> postMessage(Object? value) => _invoke('postMessage', {'json': jsonEncode(value)});

  /// Ends the page.
  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    if (_creating) {
      final int id = await _created.future;
      _Channel.controllers.remove(id);
      await _Channel.channel.invokeMethod<void>('dispose', <String, Object?>{'id': id});
    }
    await _messages.close();
    await _errors.close();
    _pointerLocked.dispose();
  }

  // Called by the view when it knows its size.
  void _create(Size size, double pixelRatio) {
    if (_creating || _disposed) return;
    _creating = true;
    _Channel.channel.invokeMethod<int>('create', <String, Object?>{
      'width': size.width,
      'height': size.height,
      'pixelRatio': pixelRatio,
      if (baseUrl != null) 'baseUrl': baseUrl,
      if (importMap != null) 'importMap': importMap,
      if (url != null) 'url': url,
    }).then((int? id) {
      _Channel.controllers[id!] = this;
      _created.complete(id);
    }, onError: (Object error, StackTrace stack) {
      _created.completeError(error, stack);
    });
  }
}

// The method channel "embedded_webgl", shared by all pages.
class _Channel {
  static const MethodChannel channel = MethodChannel('embedded_webgl');
  static final Map<int, WebGLController> controllers = <int, WebGLController>{};
  static bool _listening = false;

  static void ensure() {
    if (_listening) return;
    _listening = true;
    channel.setMethodCallHandler((MethodCall call) async {
      final Map<Object?, Object?> arguments = call.arguments as Map<Object?, Object?>;
      final WebGLController? controller = controllers[arguments['id']];
      if (controller == null || controller._disposed) return;
      switch (call.method) {
        case 'message':
          controller._messages.add(jsonDecode(arguments['json']! as String));
        case 'error':
          controller._errors.add(WebGLError(arguments['message']! as String, arguments['stack']! as String));
        case 'pointerLock':
          controller._pointerLocked.value = arguments['locked'] == 'true';
      }
    });
  }
}

/// Shows the page of [controller] and sends it the user's input.
///
/// Pointer events go to the canvas the page draws on with WebGL.  The view
/// takes the keyboard focus when it is pressed.
class WebGLView extends StatefulWidget {
  const WebGLView({super.key, required this.controller, this.focusNode});

  final WebGLController controller;
  final FocusNode? focusNode;

  @override
  State<WebGLView> createState() => _WebGLViewState();
}

class _WebGLViewState extends State<WebGLView> {
  FocusNode? _ownFocusNode;
  FocusNode get _focusNode => widget.focusNode ?? (_ownFocusNode ??= FocusNode(debugLabel: 'WebGLView'));
  Size? _size;
  double? _pixelRatio;
  int? _textureId;
  // The second press of a double click is counted here; Flutter does not say.
  Duration _lastDown = Duration.zero;
  Offset _lastDownAt = Offset.zero;
  int _lastDownButton = -1;
  int _clickCount = 1;

  WebGLController get _controller => widget.controller;

  @override
  void initState() {
    super.initState();
    _attach();
  }

  @override
  void didUpdateWidget(WebGLView old) {
    super.didUpdateWidget(old);
    if (old.controller != widget.controller) {
      _textureId = null;
      _size = null;
      _attach();
    }
  }

  void _attach() {
    final WebGLController controller = _controller;
    controller.textureId.then((int id) {
      if (mounted && controller == _controller) setState(() => _textureId = id);
    }, onError: (Object _) {});
  }

  @override
  void dispose() {
    _ownFocusNode?.dispose();
    super.dispose();
  }

  // The size in logical pixels is the page's size in CSS pixels.
  void _layout(Size size, double pixelRatio) {
    if (size.isEmpty || (size == _size && pixelRatio == _pixelRatio)) return;
    final bool first = _size == null;
    _size = size;
    _pixelRatio = pixelRatio;
    if (first) _controller._create(size, pixelRatio);
    // Before the page exists this sets the size it starts with.
    _controller._invoke('resize', {'width': size.width, 'height': size.height, 'pixelRatio': pixelRatio});
  }

  static int _modifiers() {
    final HardwareKeyboard keyboard = HardwareKeyboard.instance;
    return (keyboard.isShiftPressed ? 1 : 0) | (keyboard.isControlPressed ? 2 : 0) | (keyboard.isAltPressed ? 4 : 0) | (keyboard.isMetaPressed ? 8 : 0);
  }

  // Flutter's buttons are the bits of MouseEvent.buttons: 1 primary, 2 secondary, 4 middle.
  // MouseEvent.button: 0 primary, 1 middle, 2 secondary.
  static int _button(int changed) => (changed & kMiddleMouseButton) != 0 ? 1 : (changed & kSecondaryMouseButton) != 0 ? 2 : 0;

  int _held = 0;

  void _mouse(int type, PointerEvent event, {int button = 0, int clickCount = 1}) {
    _controller._invoke('mouse', {
      'type': type,
      'x': event.localPosition.dx,
      'y': event.localPosition.dy,
      'button': button,
      'buttons': event.buttons & 7,
      'modifiers': _modifiers(),
      'clickCount': clickCount,
    });
  }

  void _down(PointerDownEvent event) {
    _focusNode.requestFocus();
    final int button = _button(event.buttons & ~_held);
    _held = event.buttons;
    final bool again = button == _lastDownButton &&
        event.timeStamp - _lastDown < const Duration(milliseconds: 500) &&
        (event.localPosition - _lastDownAt).distance < 5;
    _clickCount = again ? _clickCount + 1 : 1;
    _lastDown = event.timeStamp;
    _lastDownAt = event.localPosition;
    _lastDownButton = button;
    _mouse(1, event, button: button, clickCount: _clickCount);
  }

  void _move(PointerEvent event) {
    // A button pressed or released while another is held arrives as a move.
    final int changed = event.buttons ^ _held;
    if (changed != 0) {
      final bool pressed = (event.buttons & changed) != 0;
      _held = event.buttons;
      _mouse(pressed ? 1 : 2, event, button: _button(changed));
      return;
    }
    _mouse(0, event);
  }

  void _up(PointerUpEvent event) {
    final int button = _button(_held & ~event.buttons);
    _held = event.buttons;
    _mouse(2, event, button: button, clickCount: _clickCount);
  }

  void _signal(PointerSignalEvent event) {
    if (event is! PointerScrollEvent) return;
    GestureBinding.instance.pointerSignalResolver.register(event, (PointerSignalEvent resolved) {
      final PointerScrollEvent scroll = resolved as PointerScrollEvent;
      _controller._invoke('wheel', {
        'x': scroll.localPosition.dx,
        'y': scroll.localPosition.dy,
        'deltaX': scroll.scrollDelta.dx,
        'deltaY': scroll.scrollDelta.dy,
        'buttons': _held & 7,
        'modifiers': _modifiers(),
      });
    });
  }

  KeyEventResult _key(FocusNode node, KeyEvent event) {
    final DomKey key = DomKey.of(event);
    _controller._invoke('key', {
      'down': event is! KeyUpEvent,
      'key': key.key,
      'code': key.code,
      'keyCode': key.keyCode,
      'location': key.location,
      'repeat': event is KeyRepeatEvent,
      'modifiers': _modifiers(),
    });
    return KeyEventResult.handled;
  }

  @override
  Widget build(BuildContext context) {
    final double pixelRatio = MediaQuery.devicePixelRatioOf(context);
    return LayoutBuilder(builder: (BuildContext context, BoxConstraints constraints) {
      final Size size = constraints.biggest;
      if (size.isFinite) _layout(size, pixelRatio);
      final int? id = _textureId;
      return Focus(
        focusNode: _focusNode,
        onKeyEvent: _key,
        onFocusChange: (bool focused) => _controller._invoke('focus', {'focused': focused}),
        child: Listener(
          behavior: HitTestBehavior.opaque,
          onPointerDown: _down,
          onPointerMove: _move,
          onPointerHover: _move,
          onPointerUp: _up,
          onPointerCancel: (PointerCancelEvent event) {
            _held = 0;
            _mouse(3, event);
          },
          onPointerSignal: _signal,
          // While the page has the pointer, the cursor is hidden.
          child: ValueListenableBuilder<bool>(
            valueListenable: _controller.pointerLocked,
            builder: (BuildContext context, bool locked, Widget? child) => MouseRegion(
              cursor: locked ? SystemMouseCursors.none : MouseCursor.defer,
              onExit: (PointerExitEvent event) {
                if (_held == 0) _mouse(3, event);
              },
              child: child,
            ),
            // The page's first row is the bottom one, as OpenGL has it.
            child: id == null ? const SizedBox.expand() : Transform.flip(flipY: true, child: Texture(textureId: id)),
          ),
        ),
      );
    });
  }
}

/// A Flutter key as the DOM names it (`KeyboardEvent`).
class DomKey {
  const DomKey(this.key, this.code, this.keyCode, this.location);
  final String key;
  final String code;
  final int keyCode;
  final int location;

  static final Map<LogicalKeyboardKey, int> _keyCodes = <LogicalKeyboardKey, int>{
    LogicalKeyboardKey.backspace: 8, LogicalKeyboardKey.tab: 9, LogicalKeyboardKey.enter: 13, LogicalKeyboardKey.numpadEnter: 13,
    LogicalKeyboardKey.shiftLeft: 16, LogicalKeyboardKey.shiftRight: 16, LogicalKeyboardKey.controlLeft: 17, LogicalKeyboardKey.controlRight: 17,
    LogicalKeyboardKey.altLeft: 18, LogicalKeyboardKey.altRight: 18, LogicalKeyboardKey.pause: 19, LogicalKeyboardKey.capsLock: 20,
    LogicalKeyboardKey.escape: 27, LogicalKeyboardKey.space: 32, LogicalKeyboardKey.pageUp: 33, LogicalKeyboardKey.pageDown: 34,
    LogicalKeyboardKey.end: 35, LogicalKeyboardKey.home: 36, LogicalKeyboardKey.arrowLeft: 37, LogicalKeyboardKey.arrowUp: 38,
    LogicalKeyboardKey.arrowRight: 39, LogicalKeyboardKey.arrowDown: 40, LogicalKeyboardKey.insert: 45, LogicalKeyboardKey.delete: 46,
    LogicalKeyboardKey.metaLeft: 91, LogicalKeyboardKey.metaRight: 92, LogicalKeyboardKey.contextMenu: 93,
    LogicalKeyboardKey.f1: 112, LogicalKeyboardKey.f2: 113, LogicalKeyboardKey.f3: 114, LogicalKeyboardKey.f4: 115,
    LogicalKeyboardKey.f5: 116, LogicalKeyboardKey.f6: 117, LogicalKeyboardKey.f7: 118, LogicalKeyboardKey.f8: 119,
    LogicalKeyboardKey.f9: 120, LogicalKeyboardKey.f10: 121, LogicalKeyboardKey.f11: 122, LogicalKeyboardKey.f12: 123,
    LogicalKeyboardKey.semicolon: 186, LogicalKeyboardKey.equal: 187, LogicalKeyboardKey.comma: 188, LogicalKeyboardKey.minus: 189,
    LogicalKeyboardKey.period: 190, LogicalKeyboardKey.slash: 191, LogicalKeyboardKey.backquote: 192, LogicalKeyboardKey.bracketLeft: 219,
    LogicalKeyboardKey.backslash: 220, LogicalKeyboardKey.bracketRight: 221, LogicalKeyboardKey.quote: 222,
  };

  static DomKey of(KeyEvent event) {
    final LogicalKeyboardKey logical = event.logicalKey;
    // Flutter's names are the DOM's with spaces: "Arrow Left", "Key A", "Shift Left".
    final String code = (event.physicalKey.debugName ?? '').replaceAll(' ', '');
    String name = logical.keyLabel.replaceAll(' ', '');
    int location = 0;
    for (final (String suffix, int side) in const <(String, int)>[('Left', 1), ('Right', 2)]) {
      // "ShiftLeft" is the key "Shift" at the left; "ArrowLeft" is a key of its own.
      if (name.endsWith(suffix) && !name.startsWith('Arrow') && name.length > suffix.length) {
        name = name.substring(0, name.length - suffix.length);
        location = side;
      }
    }
    if (name.startsWith('Numpad')) location = 3;
    if (name == 'NumpadEnter') name = 'Enter';
    // A key that types a character is named by the character.
    final String? character = event.character;
    final bool printable = character != null && character.isNotEmpty && character.codeUnitAt(0) >= 0x20 && character.codeUnitAt(0) != 0x7f;
    final String key = printable ? character : (logical.keyLabel.length == 1 ? logical.keyLabel.toLowerCase() : name);
    int keyCode = _keyCodes[logical] ?? 0;
    if (keyCode == 0 && logical.keyLabel.length == 1) {
      final int unit = logical.keyLabel.toUpperCase().codeUnitAt(0);
      if ((unit >= 0x30 && unit <= 0x39) || (unit >= 0x41 && unit <= 0x5a)) keyCode = unit;
    }
    return DomKey(key, code, keyCode, location);
  }
}
