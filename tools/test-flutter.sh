#!/bin/sh
# Runs the integration test of the Flutter example (bindings/flutter/example):
# a three.js scene in a Flutter window, with a real engine, that takes a
# drag, a key and a message.  A picture of the compositor's screen, taken
# when the page shows its final state, is written to OUTPUT.png.
#
# Usage: test-flutter.sh BUILD_DIR THREE_DIR OUTPUT.png
# BUILD_DIR has libembedded-webgl.so; THREE_DIR is the three.js package.
# The example opens a window.  So the test runs only inside
# tools/run-headless.sh, which sets EWGL_HEADLESS: a Wayland display alone
# may be the desktop of the person at the machine.  Otherwise, and without
# Flutter, it exits with 77 (skipped).
set -eu
build=$(cd "$1" && pwd)
three=$(cd "$2" && pwd)
output=$3
root="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${EWGL_HEADLESS:-}" ] || [ -z "${WAYLAND_DISPLAY:-}" ]; then
    echo "not inside tools/run-headless.sh: skipped" >&2
    exit 77
fi
if ! command -v flutter > /dev/null; then
    echo "flutter is not installed: skipped" >&2
    exit 77
fi
export EWGL_LIB_DIR="$build"
export EWGL_THREE_DIR="$three"
export EWGL_EXAMPLE_DIR="$root/examples/three"
export GDK_BACKEND=wayland
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export EWGL_TEST_MARKER="$work/ready"
rm -f "$output"

# The test makes the marker and waits until it is gone again.
(
    cd "$work"
    i=0
    while [ ! -e "$EWGL_TEST_MARKER" ] && [ $i -lt 3000 ]; do sleep 0.1; i=$((i + 1)); done
    if [ -e "$EWGL_TEST_MARKER" ] && command -v weston-screenshooter > /dev/null; then
        weston-screenshooter > /dev/null 2>&1 || true
        for picture in wayland-screenshot-*.png; do
            [ -e "$picture" ] && mv "$picture" "$output"
        done
    fi
    rm -f "$EWGL_TEST_MARKER"
) &
watcher=$!

cd "$root/bindings/flutter/example"
status=0
timeout 300 "$root/tools/flutter.sh" test integration_test/three_test.dart -d linux || status=$?
# Ends the watcher's wait if the test never made the marker.
kill "$watcher" 2> /dev/null || true
wait "$watcher" 2> /dev/null || true
exit $status
