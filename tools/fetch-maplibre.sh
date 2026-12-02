#!/bin/sh
# Fetch the pinned MapLibre GL JS release (the npm tarball) into
# third_party/maplibre-gl-js/ and print the identifiers that pin it.
# The runtime also runs MapLibre GL JS, for maps that use no Mapbox service
# (docs/compatibility.md, 6).  Releases from 6.0 on are ES modules only,
# which the runtime does not load; 5.x is the last line it can run.
#
# Usage: tools/fetch-maplibre.sh [version]
set -eu

VERSION="${1:-5.24.1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/third_party/maplibre-gl-js"
TARBALL_URL="https://registry.npmjs.org/maplibre-gl/-/maplibre-gl-$VERSION.tgz"

mkdir -p "$DEST"
TARBALL="$DEST/maplibre-gl-$VERSION.tgz"
if [ ! -f "$TARBALL" ]; then
    curl -fsSL -o "$TARBALL" "$TARBALL_URL"
fi
if [ ! -d "$DEST/npm" ]; then
    mkdir -p "$DEST/npm"
    tar -xzf "$TARBALL" -C "$DEST/npm" --strip-components=1
fi

echo "version:        $VERSION"
echo "tarball url:    $TARBALL_URL"
echo "tarball sha256: $(sha256sum "$TARBALL" | cut -d' ' -f1)"
echo "dist files:"
for f in "$DEST"/npm/dist/*.js "$DEST"/npm/dist/*.css; do
    [ -f "$f" ] || continue
    printf '  %s  %10d  %s\n' "$(sha256sum "$f" | cut -c1-16)" "$(stat -c %s "$f")" "$(basename "$f")"
done
