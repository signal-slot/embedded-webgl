#!/bin/sh
# Fetch the pinned three.js release (the npm tarball) into third_party/three/
# and print the identifiers that pin it.  The runtime runs the unmodified
# build (npm/build/three.module.js) and the addons (npm/examples/jsm/).
#
# Usage: tools/fetch-three.sh [version]
set -eu

VERSION="${1:-0.187.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/third_party/three"
TARBALL_URL="https://registry.npmjs.org/three/-/three-$VERSION.tgz"
TARBALL="$DEST/three-$VERSION.tgz"
mkdir -p "$DEST"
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
echo "module sha256:  $(sha256sum "$DEST/npm/build/three.module.js" | cut -d' ' -f1)"
