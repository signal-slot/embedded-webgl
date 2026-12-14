// The example with a real engine and a real window: the page draws, a drag
// turns the camera, a key arrives, a button changes the colour.
//
// Run it inside tools/run-headless.sh (tools/test-flutter.sh does):
//   flutter test integration_test/three_test.dart -d linux
//
// With EWGL_TEST_MARKER set, the test makes that file when the page shows
// its final state and waits a little, so that a picture of the window can
// be taken from outside.

import 'dart:io';

import 'package:embedded_webgl_example/main.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('three.js in a Flutter window takes input and messages', (WidgetTester tester) async {
    await tester.pumpWidget(const ExampleApp());
    final ExampleAppState app = tester.state(find.byType(ExampleApp));
    expect(app.controller, isNotNull, reason: app.status);

    // Waits, with real time passing, until `done` says so.
    Future<void> until(bool Function() done, String what) async {
      for (int i = 0; i < 300 && !done(); i++) {
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 50));
      }
      expect(done(), isTrue, reason: '$what; last message ${app.last}; errors ${app.pageErrors}');
    }

    double moved(List<Object?> from) {
      final List<Object?> now = app.last['camera']! as List<Object?>;
      double sum = 0;
      for (int i = 0; i < 3; i++) {
        sum += ((now[i]! as num) - (from[i]! as num)).abs();
      }
      return sum;
    }

    await until(() => ((app.last['frames'] ?? 0) as num) >= 20, 'the page draws frames');

    // The canvas has the size of the widget in device pixels.
    final Size size = tester.getSize(find.byKey(const Key('page')));
    final double ratio = tester.view.devicePixelRatio;
    expect(app.last['width'], (size.width * ratio).round());
    expect(app.last['height'], (size.height * ratio).round());

    // A drag with the primary button turns the camera (OrbitControls).
    final List<Object?> before = List<Object?>.of(app.last['camera']! as List<Object?>);
    final Offset center = tester.getCenter(find.byKey(const Key('page')));
    final TestGesture gesture = await tester.startGesture(center, kind: PointerDeviceKind.mouse);
    await tester.pump();
    await gesture.moveBy(const Offset(120, 40));
    await tester.pump();
    await gesture.up();
    await until(() => moved(before) > 0.5, 'the drag moves the camera');

    // The press gave the view the focus: a key reaches the page.
    await tester.sendKeyEvent(LogicalKeyboardKey.keyA);
    await until(() => ((app.last['keys'] ?? 0) as num) >= 1, 'a key reaches the page');

    // A Flutter button over the page sends it a message.
    await tester.tap(find.byKey(const Key('blue')));
    await until(() => app.last['color'] == '#3388ff', 'the message changes the colour');

    expect(app.pageErrors, isEmpty);

    final String? marker = Platform.environment['EWGL_TEST_MARKER'];
    if (marker != null) {
      File(marker).writeAsStringSync('ready');
      for (int i = 0; i < 60 && File(marker).existsSync(); i++) {
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
    }

    // The view goes away: the page ends without taking the application with it.
    await tester.pumpWidget(const SizedBox());
    for (int i = 0; i < 10; i++) {
      await tester.pump();
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    expect(app.pageErrors, isEmpty);
  });
}
