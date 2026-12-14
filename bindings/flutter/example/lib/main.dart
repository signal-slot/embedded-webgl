// A three.js scene in a Flutter application, between Flutter's own widgets.
//
// The page is examples/three/scene.mjs of the repository.  The application
// finds it, and three.js, through two environment variables:
//
//   EWGL_EXAMPLE_DIR  the directory with scene.mjs
//   EWGL_THREE_DIR    the three.js package (third_party/three/npm)
//
// See ../README.md for how to run it.

import 'dart:convert';
import 'dart:io';

import 'package:embedded_webgl/embedded_webgl.dart';
import 'package:flutter/material.dart';

void main() => runApp(const ExampleApp());

class ExampleApp extends StatefulWidget {
  const ExampleApp({super.key});

  @override
  State<ExampleApp> createState() => ExampleAppState();
}

class ExampleAppState extends State<ExampleApp> {
  WebGLController? controller;
  String status = 'starting';
  bool spinning = true;

  /// What the page said last (the integration test reads it).
  Map<String, Object?> last = <String, Object?>{};
  final List<String> pageErrors = <String>[];

  @override
  void initState() {
    super.initState();
    final String? page = Platform.environment['EWGL_EXAMPLE_DIR'];
    final String? three = Platform.environment['EWGL_THREE_DIR'];
    if (page == null || three == null) {
      status = 'Set EWGL_EXAMPLE_DIR and EWGL_THREE_DIR (see README.md).';
      return;
    }
    final WebGLController created = WebGLController(
      baseUrl: Uri.directory(page).toString(),
      importMap: jsonEncode({
        'imports': {
          'three': Uri.file('$three/build/three.module.js').toString(),
          'three/addons/': Uri.directory('$three/examples/jsm').toString(),
        },
      }),
    );
    created.importModule('./scene.mjs');
    created.messages.listen((Object? value) {
      final Map<String, Object?> message = (value as Map<Object?, Object?>).cast<String, Object?>();
      // The state of the scene (examples/three/scene.mjs); a page may send other messages too.
      final Object? camera = message['camera'];
      if (camera is! List<Object?>) return;
      setState(() {
        last = message;
        status = '${message['frames']} frames, camera ${camera.join(' ')}';
      });
    });
    created.errors.listen((WebGLError error) {
      pageErrors.add(error.toString());
      setState(() => status = error.message);
    });
    controller = created;
  }

  @override
  void dispose() {
    controller?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final WebGLController? page = controller;
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      home: Scaffold(
        body: DecoratedBox(
          decoration: const BoxDecoration(
            gradient: LinearGradient(begin: Alignment.topCenter, end: Alignment.bottomCenter, colors: [Color(0xff1b2838), Color(0xff101820)]),
          ),
          child: Stack(
            fit: StackFit.expand,
            children: [
              // Under the page: it shows through where the page draws nothing.
              const Positioned(
                left: 16,
                top: 12,
                child: Text('Flutter text under the page', style: TextStyle(color: Color(0x40ffffff), fontSize: 28)),
              ),
              if (page != null) WebGLView(key: const Key('page'), controller: page),
              // Over the page.
              Positioned(
                left: 12,
                bottom: 12,
                child: DecoratedBox(
                  decoration: BoxDecoration(color: const Color(0xa0000000), borderRadius: BorderRadius.circular(8)),
                  child: Padding(
                    padding: const EdgeInsets.all(8),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        FilledButton(key: const Key('orange'), onPressed: () => page?.postMessage({'color': '#ff7733'}), child: const Text('Orange')),
                        const SizedBox(width: 8),
                        FilledButton(key: const Key('blue'), onPressed: () => page?.postMessage({'color': '#3388ff'}), child: const Text('Blue')),
                        const SizedBox(width: 8),
                        Switch(
                          value: spinning,
                          onChanged: (bool value) {
                            setState(() => spinning = value);
                            page?.postMessage({'spinning': value});
                          },
                        ),
                        const Text('Spin', style: TextStyle(color: Colors.white)),
                        const SizedBox(width: 12),
                        Text(status, style: const TextStyle(color: Colors.white)),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
