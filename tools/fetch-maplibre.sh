#!/bin/sh
# Fetch the pinned MapLibre GL JS release (the npm tarball) into
# third_party/maplibre-gl-js/ and print the identifiers that pin it.
# The runtime also runs MapLibre GL JS, for maps that use no Mapbox service
# (docs/compatibility.md, 6).  Two releases are pinned: the last of 5.x, which
# is one file that defines a global (npm/), and one from 6.0 on, where the
# library is ES modules only (npm6/).
#
# Usage: tools/fetch-maplibre.sh [version of 5.x] [version from 6.0 on]
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/third_party/maplibre-gl-js"
mkdir -p "$DEST"

fetch() {
VERSION="$1"
DIR="$DEST/$2"
TARBALL_URL="https://registry.npmjs.org/maplibre-gl/-/maplibre-gl-$VERSION.tgz"
TARBALL="$DEST/maplibre-gl-$VERSION.tgz"
if [ ! -f "$TARBALL" ]; then
    curl -fsSL -o "$TARBALL" "$TARBALL_URL"
fi
if [ ! -d "$DIR" ]; then
    mkdir -p "$DIR"
    tar -xzf "$TARBALL" -C "$DIR" --strip-components=1
fi

echo "version:        $VERSION"
echo "tarball url:    $TARBALL_URL"
echo "tarball sha256: $(sha256sum "$TARBALL" | cut -d' ' -f1)"
echo "dist files:"
for f in "$DIR"/dist/*.js "$DIR"/dist/*.mjs "$DIR"/dist/*.css; do
    [ -f "$f" ] || continue
    printf '  %s  %10d  %s\n' "$(sha256sum "$f" | cut -c1-16)" "$(stat -c %s "$f")" "$(basename "$f")"
done
}

fetch "${1:-5.24.1}" npm
fetch "${2:-6.20.0}" npm6
