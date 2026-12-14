#!/bin/sh
# Builds V8 for Zephyr on 64-bit Arm as a static monolith, in
# third_party/v8-build/v8/out/zephyr-arm64, from the V8 checkout that
# tools/build-v8.sh made.  V8 is built as for Linux, with the compiler and
# the flags of a Zephyr application (zephyr/v8/toolchain); what it needs of
# the system comes from Zephyr's POSIX API.
#
# Usage: tools/build-v8-zephyr.sh
#
# Environment:
#   ZEPHYR_BASE             the Zephyr sources
#   ZEPHYR_SDK_INSTALL_DIR  an SDK whose aarch64 toolchain has C++ threads
#                           (~/org/zephyrproject/toolchain-threads/sdk)
#   WEST_PYTHON             optional: the Python with Zephyr's requirements
#   V8_ZEPHYR_BOARD         optional: the board whose flags are taken
#                           (qemu_cortex_a53/qemu_cortex_a53/smp)
#   V8_ZEPHYR_JOBS          optional: how many compilers ninja runs at once
#
# The flags are those of zephyr/v8-hello configured for the board: V8 must
# see the same macros, C library and ABI as the application that links it.
set -eu
: "${ZEPHYR_BASE:?set ZEPHYR_BASE to the Zephyr sources}"
: "${ZEPHYR_SDK_INSTALL_DIR:?set ZEPHYR_SDK_INSTALL_DIR to an SDK with C++ threads}"
board="${V8_ZEPHYR_BOARD:-qemu_cortex_a53/qemu_cortex_a53/smp}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
v8="$repo/third_party/v8-build/v8"
out="$v8/out/zephyr-arm64"
[ -d "$v8/include" ] || { echo "build-v8-zephyr.sh: no V8 checkout in $v8 (run tools/build-v8.sh first)" >&2; exit 2; }
toolchain_bin="$ZEPHYR_SDK_INSTALL_DIR/gnu/aarch64-zephyr-elf/bin"
[ -x "$toolchain_bin/aarch64-zephyr-elf-g++" ] || { echo "build-v8-zephyr.sh: no aarch64-zephyr-elf-g++ in $toolchain_bin" >&2; exit 2; }

# The flags of a Zephyr application: v8-hello is configured (not built), and
# its compile command is read.
flags_build="$repo/build-zephyr/v8-flags"
mkdir -p "$repo/build-zephyr"
ZEPHYR_TOOLCHAIN_VARIANT=zephyr cmake -GNinja -B "$flags_build" -S "$repo/zephyr/v8-hello" "-DBOARD=$board" \
    -DCMAKE_EXPORT_COMPILE_COMMANDS=ON ${WEST_PYTHON:+"-DPython3_EXECUTABLE=$WEST_PYTHON"} > "$flags_build.log" 2>&1 || {
    tail -30 "$flags_build.log" >&2; echo "build-v8-zephyr.sh: zephyr/v8-hello did not configure" >&2; exit 1; }
# The generated headers (the system call lists, offsets.h, version.h)
# that the flags include.
ninja -C "$flags_build" offsets_h version_h > /dev/null
flags="$(python3 "$repo/zephyr/v8/zephyr-flags.py" "$flags_build" src/main.cpp)"

# V8's sources as they are upstream do not build for Zephyr: the changes are
# kept as patches.  zephyr/v8/patches/*.patch are for V8 itself, and
# zephyr/v8/patches/<directory>/*.patch for the git checkout of that name
# under V8's third_party/.  A patch that is already in the tree is skipped,
# so the script can run again.
apply_patches() {
    for patch in "$1"/*.patch; do
        [ -e "$patch" ] || continue
        git -C "$2" apply --reverse --check "$patch" 2> /dev/null && continue
        git -C "$2" apply --check "$patch" || {
            echo "build-v8-zephyr.sh: $patch does not apply to $2" >&2; exit 1; }
        git -C "$2" apply "$patch"
        echo "build-v8-zephyr.sh: applied ${patch#"$repo/"}"
    done
}
apply_patches "$repo/zephyr/v8/patches" "$v8"
for dir in "$repo"/zephyr/v8/patches/*/; do
    [ -d "$dir" ] || continue
    apply_patches "${dir%/}" "$v8/third_party/$(basename "$dir")"
done

ln -sfn "$repo/zephyr/v8/toolchain" "$v8/build/toolchain/zephyr"
mkdir -p "$out"
# GN reads the strings below: a backslash before each " and $ of the flags.
escaped="$(printf '%s' "$flags" | sed -e 's/[\\"$]/\\&/g')"
cat > "$out/args.gn" <<ARGS
is_debug = false
is_component_build = false
symbol_level = 0
v8_monolithic = true
v8_use_external_startup_data = false
treat_warnings_as_errors = false
use_custom_libcxx = false
use_sysroot = false
use_glib = false
use_siso = false
use_remoteexec = false

# The target: 64-bit Arm, Zephyr's compiler.  For GN the system is still
# "linux" (the toolchain says so); v8_zephyr picks V8's Zephyr platform file
# in the target toolchain (zephyr/v8/patches).
v8_zephyr = true
target_cpu = "arm64"
v8_target_cpu = "arm64"
custom_toolchain = "//build/toolchain/zephyr:arm64"
# gcc for the target: the toolchain_args of a default toolchain are not
# applied, so it is said here.  The tools that run on this machine while V8
# is built (the snapshot generator) stay with V8's own clang.
is_clang = false
v8_snapshot_toolchain = "//build/toolchain/linux:clang_x64_v8_arm64"
zephyr_toolchain_bin = "$toolchain_bin"
zephyr_cflags = "$escaped"
zephyr_cxxflags = ""

# No compiler of machine code at run time: Zephyr maps the image's code read
# only and has no memory to make executable.  WebAssembly needs one.
v8_jitless = true
v8_enable_turbofan = false
v8_enable_maglev = false
v8_enable_webassembly = false
# Pointer compression and the sandbox reserve 4 GB or more of addresses; on
# Zephyr a reservation is real memory.
v8_enable_pointer_compression = false
v8_enable_sandbox = false
# The same for the cage of the C++ heap (cppgc).
cppgc_enable_caged_heap = false
# cppgc would keep its type table in a linker section of its own, which
# Zephyr's linker script does not place; and with v8-gn.h the file that
# holds the other form of the table is compiled to nothing (it tests the
# define before it includes the header).
cppgc_enable_object_section_gcinfo = false
use_partition_alloc_as_malloc = false
use_allocator_shim = false
# The ICU data is a file of 10 MB, and there is no file system.
v8_enable_i18n_support = false
v8_enable_temporal_support = false
# zlib would only compress what the optimizing compiler writes for
# deoptimization, and there is no optimizing compiler; and its CPU detection
# for Arm reads Linux's auxiliary vector (asm/hwcap.h).
v8_use_zlib = false
# v8-gn.h: the application sees the defines the library was built with.
v8_generate_external_defines_header = true
ARGS
cd "$v8"
buildtools/linux64/gn gen "$out"
third_party/ninja/ninja -C "$out" ${V8_ZEPHYR_JOBS:+-j "$V8_ZEPHYR_JOBS"} v8_monolith
ls -la "$out/obj/libv8_monolith.a"
