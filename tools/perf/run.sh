#!/bin/sh
# Runs the measuring tour (tools/perf/tour.js) once and summarises it.
#
#   tools/perf/run.sh NAME runtime|webengine [profile]
#
# With `profile` the runtime also writes CPU profiles; sampling slows it
# down, so times and memory are compared from runs without it.
#
# `runtime` is this project's mbgl-run in a window; `webengine` is the same
# script in Qt WebEngine (tools/webengine-ref), the reference of SoW 7.
# MBGL_RUN names another mbgl-run to measure (another build, for a comparison).
# The token comes from ~/.env (MAPBOX_ACCESS_TOKEN); the style and the camera
# from MAPBOX_STYLE, TOUR_ZOOM and TOUR_PITCH.  Results go to build/perf/NAME/:
# the log (access token removed), frames.csv, summary.csv, a picture of the
# map and, for the runtime, the CPU profiles.  One run is one map load on the
# account.  The pictures show Mapbox map data: they stay under build/.
set -eu
name=$1
engine=$2
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$root/build/perf/$name
dist=$root/third_party/mapbox-gl-js/npm/dist
mkdir -p "$out"
set -a; . "$HOME/.env"; set +a
profile=
if [ "${3:-}" = profile ]; then profile="--profile $out"; fi
redact() { sed -E 's/access_token=[A-Za-z0-9._-]+/access_token=.../g'; }
case $engine in
runtime)
    "${MBGL_RUN:-$root/build/runtime/mbgl-run}" --window 800x600 --timeout 150000 --wait --log startup,worker,webgl,net,frame,memory \
$profile --frame-csv "$out/frames.csv" --arg "$out/map.png" "$dist/mapbox-gl.js" "$root/tools/perf/tour.js" 2>&1 | redact > "$out/run.log" ;;
webengine)
    QTWEBENGINE_CHROMIUM_FLAGS="--force-device-scale-factor=1" "$root/build/runtime/webengine-ref" --size 800x600 \
        --frame-csv "$out/frames.csv" --arg "$out/map.png" "$dist" "$root/tools/perf/tour.js" 2>&1 | redact > "$out/run.log" ;;
*)
    echo "usage: run.sh NAME runtime|webengine" >&2
    exit 2 ;;
esac
grep -E 'result|\[error\]|error:|startup|memory ' "$out/run.log" | grep -v ' net ' | cut -c1-320
python3 "$root/tools/perf/frames.py" "$out/frames.csv" --csv "$out/summary.csv"
