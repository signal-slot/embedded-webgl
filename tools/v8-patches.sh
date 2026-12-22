#!/bin/sh
# Applies the repository's changes to the V8 checkout in
# third_party/v8-build/v8.  tools/build-v8.sh and tools/build-v8-zephyr.sh
# both run it before they build, so every build of V8 has the same sources.
#
# Usage: tools/v8-patches.sh
#
# V8's sources as they are upstream do not build for Zephyr, and a few
# changes are for every build (Maglev, patches 0014 and 0015): they are kept
# as patches.  zephyr/v8/patches/*.patch are for V8 itself, and
# zephyr/v8/patches/<directory>/*.patch for the git checkout of that name
# under V8's third_party/.  Later patches change what earlier ones made, so a
# patch cannot be tested alone: the checkout is compared with HEAD plus the
# first n patches, and only the patches after those are applied.  The script
# can run again, and a checkout with other changes is refused.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
v8="$repo/third_party/v8-build/v8"
[ -d "$v8/include" ] || { echo "v8-patches.sh: no V8 checkout in $v8 (run tools/build-v8.sh first)" >&2; exit 2; }
index="$repo/third_party/v8-build/v8-patches.index"

apply_patches() { # <directory of patches> <checkout>
    total=0
    for patch in "$1"/*.patch; do [ -e "$patch" ] && total=$((total + 1)); done
    there=$total
    while :; do
        rm -f "$index"
        GIT_INDEX_FILE="$index" git -C "$2" read-tree HEAD
        n=0
        for patch in "$1"/*.patch; do
            [ "$n" -lt "$there" ] || break
            GIT_INDEX_FILE="$index" git -C "$2" apply --cached "$patch"
            n=$((n + 1))
        done
        GIT_INDEX_FILE="$index" git -C "$2" update-index -q --refresh > /dev/null || true
        GIT_INDEX_FILE="$index" git -C "$2" diff --quiet --ignore-submodules && break
        [ "$there" -gt 0 ] || { rm -f "$index"
            echo "v8-patches.sh: $2 has changes that are not those of $1" >&2; exit 1; }
        there=$((there - 1))
    done
    rm -f "$index"
    n=0
    for patch in "$1"/*.patch; do
        [ -e "$patch" ] || continue
        n=$((n + 1))
        [ "$n" -gt "$there" ] || continue
        git -C "$2" apply "$patch"
        echo "v8-patches.sh: applied ${patch#"$repo/"}"
    done
}
apply_patches "$repo/zephyr/v8/patches" "$v8"
for dir in "$repo"/zephyr/v8/patches/*/; do
    [ -d "$dir" ] || continue
    apply_patches "${dir%/}" "$v8/third_party/$(basename "$dir")"
done
