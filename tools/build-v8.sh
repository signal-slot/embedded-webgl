#!/bin/sh
# Builds V8 as a static monolith that links against the system C++ library,
# under third_party/v8-build (not committed). Takes several GB of downloads
# and a long compile (87 minutes of wall time on a busy 22-thread machine,
# for each of the two builds).
#
# Usage: tools/build-v8.sh [V8_TAG [BUILD...]]
#
# The builds; mono-pc and shared-pc by default:
#   mono     for executables (out/mono)
#   shared   for shared libraries, such as a Qt plugin (out/shared): the same,
#            with thread-local storage that works inside one
#
# Also, not by default:
#   mono-arm64  mono for 64-bit Arm Linux (out/mono-arm64), cross-compiled
#            against the sysroot named by V8_SYSROOT: a copy of the target's
#            /usr/include, /usr/lib/<triple> and /usr/lib/gcc/<triple>, so
#            that V8 uses the target's own libstdc++ and glibc
#
#   shared-dist-pc, shared-dist-arm64-pc
#            for the library that is given out (cmake/toolchain-dist.cmake,
#            tools/package-prebuilt.sh), for x86-64 and for 64-bit Arm: V8's
#            own C++ library (libc++) goes inside, and the build is against
#            the sysroot that V8 brings (Debian 11, glibc 2.31).  So the
#            result needs no C++ library of the system and no newer glibc.
#            Not for Qt: Qt code cannot call a V8 with another C++ library.
#
# Each of them with -pc at the end of its name (mono-pc, shared-pc,
# mono-arm64-pc) is the same with pointer compression: a smaller heap, of at
# most 4 GB.  The runtime is built with these: a drive on a style of 137
# layers took 13% less memory and 10% less CPU time on x86-64
# (docs/rpi4.md, 7).
# CMake takes the suffix after mono or shared as V8_VARIANT (-pc by default;
# "" for the builds without compression, -arm64-pc, -arm64).
set -eu
tag="${1:-15.2.124.45}"
[ $# -gt 0 ] && shift
[ $# -gt 0 ] || set -- mono-pc shared-pc
for build; do
    case "$build" in
    mono | shared | mono-pc | shared-pc | shared-dist-pc | shared-dist-arm64-pc) ;;
    mono-arm64 | mono-arm64-pc)
        [ -n "${V8_SYSROOT:-}" ] && [ -d "$V8_SYSROOT/usr/include" ] || {
            echo "build-v8.sh: $build needs V8_SYSROOT (a copy of the target's /usr)" >&2; exit 2; }
        V8_SYSROOT="$(cd "$V8_SYSROOT" && pwd)" ;;
    *) echo "build-v8.sh: unknown build '$build' (mono, shared, mono-arm64, each also with -pc; shared-dist-pc, shared-dist-arm64-pc)" >&2; exit 2 ;;
    esac
done
root="$(cd "$(dirname "$0")/.." && pwd)/third_party/v8-build"
mkdir -p "$root" && cd "$root"
# depot_tools keeps caches and settings under the home directory (vpython,
# CIPD, its own configuration).  They stay inside the build tree.
mkdir -p "$root/home"
export HOME="$root/home"
[ -d depot_tools ] || git clone --depth 1 https://chromium.googlesource.com/chromium/tools/depot_tools.git
export PATH="$root/depot_tools:$PATH" DEPOT_TOOLS_UPDATE=0
cat > .gclient <<GCLIENT
solutions = [
  {
    "name": "v8",
    "url": "https://chromium.googlesource.com/v8/v8.git@refs/tags/$tag",
    "deps_file": "DEPS",
    "managed": False,
    "custom_deps": {},
  },
]
GCLIENT
gclient sync --no-history --shallow -j 8
cd v8
# The repository's changes to V8 (zephyr/v8/patches): those for Zephyr, which
# the other builds do not compile or see, and six that every build
# needs (0014 to 0019).  tools/build-v8-zephyr.sh applies the same ones.
"${root%/third_party/v8-build}/tools/v8-patches.sh"
for build; do
    mkdir -p "out/$build"
    cat > "out/$build/args.gn" <<'ARGS'
is_debug = false
is_component_build = false
symbol_level = 0
v8_monolithic = true
v8_use_external_startup_data = false
treat_warnings_as_errors = false
# Link against the system C++ library so that Qt code can call the V8 API.
use_custom_libcxx = false
# Same heap layout as the V8 measured in Node.
v8_enable_pointer_compression = false
v8_enable_sandbox = false
# V8 with pointer compression brings PartitionAlloc, which by default also
# takes the place of malloc in whatever it is linked into: the application's
# own allocations, Qt's and the driver's would go through it, and mallinfo
# and mallopt would do nothing.  The process keeps its malloc: PartitionAlloc
# is not malloc, and no shim stands between malloc and the C library.
use_partition_alloc_as_malloc = false
use_allocator_shim = false
v8_enable_i18n_support = true
v8_enable_webassembly = true
# Temporal pulls in a Rust toolchain.
v8_enable_temporal_support = false
use_siso = false
use_remoteexec = false
ARGS
    case "$build" in
    *-pc)
        sed -i -e 's/^# Same heap layout as the V8 measured in Node\.$/# Pointer compression: a smaller heap, at most 4 GB of it./' \
            -e 's/^v8_enable_pointer_compression = false$/v8_enable_pointer_compression = true/' "out/$build/args.gn" ;;
    esac
    case "$build" in
    mono-arm64 | mono-arm64-pc)
        cat >> "out/$build/args.gn" <<ARGS
target_cpu = "arm64"
v8_target_cpu = "arm64"
# The target toolchain uses target_sysroot; the host tools (the snapshot
# generator) are built against this machine's own libraries, as in mono.
use_sysroot = false
target_sysroot = "$V8_SYSROOT"
# The sysroot has no GLib, and V8 does not need it.
use_glib = false
ARGS
        ;;
    shared-dist-pc | shared-dist-arm64-pc)
        # V8's own C++ library instead of the system's, and V8's sysroot.
        sed -i -e '/^# Link against the system C++ library so that Qt code can call the V8 API\.$/d' \
            -e 's/^use_custom_libcxx = false$/use_custom_libcxx = true/' "out/$build/args.gn"
        if [ "$build" = shared-dist-arm64-pc ]; then
            # The sysroot for the target: once, into V8's tree.
            [ -d build/linux/debian_bullseye_arm64-sysroot ] || python3 build/linux/sysroot_scripts/install-sysroot.py --arch=arm64
            cat >> "out/$build/args.gn" <<'ARGS'
target_cpu = "arm64"
v8_target_cpu = "arm64"
ARGS
        fi
        cat >> "out/$build/args.gn" <<'ARGS'
use_sysroot = true
# Thread-local storage that works inside a shared library.
v8_monolithic_for_shared_library = true
ARGS
        ;;
    shared | shared-pc)
        cat >> "out/$build/args.gn" <<'ARGS'
use_sysroot = false
# Thread-local storage that works inside a shared library (a Qt plugin).
v8_monolithic_for_shared_library = true
ARGS
        ;;
    *) echo 'use_sysroot = false' >> "out/$build/args.gn" ;;
    esac
    buildtools/linux64/gn gen "out/$build"
    case "$build" in
        # V8's libc++ as archives of its own, for the link of the library
        # (CMakeLists.txt, EWGL_V8_LIBCXX): the monolith does not hold it.
        shared-dist-*) libcxx="obj/buildtools/third_party/libc++/libc++.a obj/buildtools/third_party/libc++abi/libc++abi.a" ;;
        *) libcxx= ;;
    esac
    # shellcheck disable=SC2086 # two file names
    third_party/ninja/ninja -C "out/$build" v8_monolith $libcxx
    ls -la "out/$build/obj/libv8_monolith.a" "out/$build/icudtl.dat"
done
