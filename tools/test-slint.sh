#!/bin/sh
# Builds the Slint example of bindings/rust and runs its self test: a
# three.js scene in a Slint window that takes a drag, a key, a finger and a
# message, and whose framebuffer is written to a PNG file.
#
# Usage: test-slint.sh BUILD_DIR THREE_DIR OUTPUT.png
# BUILD_DIR has libembedded-webgl.so; THREE_DIR is the three.js package.
# The example opens a window.  So the test runs only inside
# tools/run-headless.sh, which sets EWGL_HEADLESS: a Wayland display alone
# may be the desktop of the person at the machine.  Otherwise it exits with
# 77 (skipped).
set -eu
build=$1
three=$2
output=$3
if [ -z "${EWGL_HEADLESS:-}" ] || [ -z "${WAYLAND_DISPLAY:-}" ]; then
    echo "not inside tools/run-headless.sh: skipped" >&2
    exit 77
fi
cd "$(dirname "$0")/../bindings/rust"
export EWGL_LIB_DIR="$build"
export EWGL_THREE_DIR="$three"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-.target}"
cargo build --quiet --example three
rm -f "$output"
SLINT_BACKEND=winit-femtovg timeout 120 "$CARGO_TARGET_DIR/debug/examples/three" --self-test "$output"
test -s "$output"
