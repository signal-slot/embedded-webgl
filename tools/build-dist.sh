#!/bin/sh
# Builds the library that is given out, from nothing to the archive that the
# Rust crate's build script downloads: V8 (when it is not built yet), the
# library, a check of what it needs from a system, and the archive.
#
# Usage: tools/build-dist.sh ARCH OUTPUT_DIR
#   ARCH        x86_64 or aarch64
#   OUTPUT_DIR  where the archive goes (tools/package-prebuilt.sh)
#
# The build is against the sysroot that V8 brings (Debian 11) with V8's
# clang and V8's own libc++ (cmake/toolchain-dist.cmake), so the library
# runs on systems older than this machine.  The script fails when the result
# needs a glibc newer than 2.31 or a C++ library of the system.
#
# V8 takes more than an hour for each ARCH.  The build directories are
# build-dist-ARCH here and out/shared-dist-pc or out/shared-dist-arm64-pc in
# V8's tree.  V8_TAG names another V8 (default: the one of tools/build-v8.sh).
set -eu
if [ $# -ne 2 ]; then
    sed -n '2,18p' "$0" >&2
    exit 2
fi
arch=$1
case "$arch" in
    x86_64) v8_build=shared-dist-pc; variant=-dist-pc ;;
    aarch64) v8_build=shared-dist-arm64-pc; variant=-dist-arm64-pc ;;
    *) echo "build-dist.sh: ARCH must be x86_64 or aarch64, not '$arch'" >&2; exit 2 ;;
esac
mkdir -p "$2"
output=$(cd "$2" && pwd)
root=$(cd "$(dirname "$0")/.." && pwd)
v8="$root/third_party/v8-build/v8"
llvm="$v8/third_party/llvm-build/Release+Asserts/bin"

if [ ! -f "$v8/out/$v8_build/obj/libv8_monolith.a" ] || [ ! -f "$v8/out/$v8_build/obj/buildtools/third_party/libc++/libc++.a" ]; then
    if [ -n "${V8_TAG:-}" ]; then
        "$root/tools/build-v8.sh" "$V8_TAG" "$v8_build"
    else
        # The tag is the script's default; an empty one would not be.
        tag=$(sed -n 's/^tag="\${1:-\(.*\)}"$/\1/p' "$root/tools/build-v8.sh")
        "$root/tools/build-v8.sh" "$tag" "$v8_build"
    fi
fi

build="$root/build-dist-$arch"
cmake -S "$root" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_TOOLCHAIN_FILE="$root/cmake/toolchain-dist.cmake" -DEWGL_DIST_ARCH="$arch" \
    -DEWGL_QT=OFF -DV8_VARIANT="$variant"
ninja -C "$build" embedded-webgl

# What the library asks of the system it runs on.
library="$build/libembedded-webgl.so.0"
needed=$("$llvm/llvm-readelf" --needed-libs "$library")
echo "$needed"
if echo "$needed" | grep -q -E 'libstdc\+\+|libc\+\+'; then
    echo "build-dist.sh: the library needs a C++ library of the system" >&2
    exit 1
fi
newest=$("$llvm/llvm-readelf" --version-info "$library" | grep -o 'GLIBC_[0-9.]*' | sort -u -t_ -k2,2V | tail -1)
echo "newest glibc version asked for: $newest"
if [ "$(printf '%s\n' GLIBC_2.31 "$newest" | sort -t_ -k2,2V | tail -1)" != GLIBC_2.31 ]; then
    echo "build-dist.sh: the library needs $newest, newer than the 2.31 of the sysroot" >&2
    exit 1
fi

STRIP="$llvm/llvm-strip" "$root/tools/package-prebuilt.sh" "$build" "$arch-unknown-linux-gnu" "$output"
