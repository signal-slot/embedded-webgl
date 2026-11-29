#!/bin/sh
# Fetch the pinned Mapbox GL JS release (npm tarball + Git source) into
# third_party/mapbox-gl-js/ and print the identifiers that pin it.
#
# Usage: tools/fetch-mapbox.sh [version]
set -eu

VERSION="${1:-3.35.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/third_party/mapbox-gl-js"
TARBALL_URL="https://registry.npmjs.org/mapbox-gl/-/mapbox-gl-$VERSION.tgz"
GIT_URL="https://github.com/mapbox/mapbox-gl-js.git"

mkdir -p "$DEST"

# npm distribution package (dist bundles as shipped to users)
TARBALL="$DEST/mapbox-gl-$VERSION.tgz"
if [ ! -f "$TARBALL" ]; then
    curl -fsSL -o "$TARBALL" "$TARBALL_URL"
fi
if [ ! -d "$DEST/npm" ]; then
    mkdir -p "$DEST/npm"
    tar -xzf "$TARBALL" -C "$DEST/npm" --strip-components=1
fi

# Git source at the release tag (for file/line references)
if [ ! -d "$DEST/src/.git" ]; then
    git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$VERSION" "$GIT_URL" "$DEST/src"
fi

echo "version:        $VERSION"
echo "tarball url:    $TARBALL_URL"
echo "tarball sha256: $(sha256sum "$TARBALL" | cut -d' ' -f1)"
echo "git commit:     $(git -C "$DEST/src" rev-parse HEAD)"
echo "dist files:"
for f in "$DEST"/npm/dist/*; do
    [ -f "$f" ] || continue
    printf '  %s  %10d  %s\n' "$(sha256sum "$f" | cut -c1-16)" "$(stat -c %s "$f")" "$(basename "$f")"
done
