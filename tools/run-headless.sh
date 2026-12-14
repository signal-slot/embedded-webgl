#!/bin/sh
# Runs a command inside a headless Weston of its own, so that the programs
# it starts get a Wayland display and a GPU without showing anything on the
# display of this machine.  The tests that draw are run this way:
#
#   cd build && ../tools/run-headless.sh ctest -j6
#
# Usage: tools/run-headless.sh COMMAND [ARGUMENT...]
# The exit code is the command's.
set -eu
[ $# -gt 0 ] || { echo "usage: run-headless.sh COMMAND [ARGUMENT...]" >&2; exit 2; }
command -v weston > /dev/null || { echo "run-headless.sh: weston is not installed" >&2; exit 2; }
: "${XDG_RUNTIME_DIR:?run-headless.sh: XDG_RUNTIME_DIR is not set}"

socket="ewgl-headless-$$"
log="$(mktemp)"
# --debug lets weston-screenshooter take a picture of what the compositor
# shows: how a test sees a window as a whole.
weston --backend=headless --renderer=gl --debug --socket="$socket" --width=1280 --height=1024 --idle-time=0 > "$log" 2>&1 &
weston=$!
trap 'kill "$weston" 2> /dev/null || true; wait "$weston" 2> /dev/null || true; rm -f "$log"' EXIT

# Weston is ready when its socket exists.
tries=0
while [ ! -S "$XDG_RUNTIME_DIR/$socket" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 100 ] || ! kill -0 "$weston" 2> /dev/null; then
        echo "run-headless.sh: weston did not start:" >&2
        cat "$log" >&2
        exit 2
    fi
    sleep 0.1
done

code=0
# EWGL_HEADLESS tells a test that opens a window that nobody will see it.
# EWGL_AUDIO=null: nobody will hear it either.  No program opens an audio
# device; an AudioContext of a page runs without one (docs/webaudio.md).
env -u DISPLAY WAYLAND_DISPLAY="$socket" QT_QPA_PLATFORM=wayland EWGL_HEADLESS=1 EWGL_AUDIO=null "$@" || code=$?
exit "$code"
