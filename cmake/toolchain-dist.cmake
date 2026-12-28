# The build of the library that is given out (libembedded-webgl.so in the
# archives of tools/package-prebuilt.sh).  It must run on Linux systems
# older than the one it is built on, so nothing comes from this machine:
#
# - The compiler is the clang that V8 is built with.
# - Headers and libraries come from the sysroot that V8 brings (Debian 11,
#   glibc 2.31), so the result needs no glibc newer than that.
# - The C++ library is V8's own libc++, linked into the result
#   (EWGL_V8_LIBCXX), so the result needs no C++ library of the system.
#
# tools/build-dist.sh does all of it: V8, this build, a check of the result,
# and the archive.  By hand:
#
#   tools/build-v8.sh <tag> shared-dist-pc            # or shared-dist-arm64-pc
#   cmake -S . -B build-dist-x86_64 -G Ninja -DCMAKE_BUILD_TYPE=Release \
#       -DCMAKE_TOOLCHAIN_FILE=cmake/toolchain-dist.cmake -DEWGL_DIST_ARCH=x86_64 \
#       -DEWGL_QT=OFF -DV8_VARIANT=-dist-pc
#   ninja -C build-dist-x86_64 embedded-webgl
#
# EWGL_DIST_ARCH: x86_64 (default) or aarch64 (with -DV8_VARIANT=-dist-arm64-pc).
set(CMAKE_SYSTEM_NAME Linux)
set(EWGL_DIST_ARCH "x86_64" CACHE STRING "CPU of the library that is given out: x86_64 or aarch64")
list(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES EWGL_DIST_ARCH EWGL_SYSROOT EWGL_CLANG_DIR)
if(EWGL_DIST_ARCH STREQUAL "x86_64")
    set(ewgl_dist_debian amd64)
elseif(EWGL_DIST_ARCH STREQUAL "aarch64")
    set(ewgl_dist_debian arm64)
else()
    message(FATAL_ERROR "EWGL_DIST_ARCH must be x86_64 or aarch64, not '${EWGL_DIST_ARCH}'")
endif()
set(CMAKE_SYSTEM_PROCESSOR ${EWGL_DIST_ARCH})
set(ewgl_dist_triple ${EWGL_DIST_ARCH}-linux-gnu)

set(ewgl_v8 "${CMAKE_CURRENT_LIST_DIR}/../third_party/v8-build/v8")
set(EWGL_SYSROOT "${ewgl_v8}/build/linux/debian_bullseye_${ewgl_dist_debian}-sysroot" CACHE PATH "The sysroot to build against")
if(NOT IS_DIRECTORY "${EWGL_SYSROOT}/usr/include")
    message(FATAL_ERROR "No sysroot at ${EWGL_SYSROOT}.  V8 brings it: build/linux/sysroot_scripts/install-sysroot.py --arch=${ewgl_dist_debian} in ${ewgl_v8}")
endif()
get_filename_component(EWGL_SYSROOT "${EWGL_SYSROOT}" ABSOLUTE)
set(CMAKE_SYSROOT "${EWGL_SYSROOT}")

set(EWGL_CLANG_DIR "${ewgl_v8}/third_party/llvm-build/Release+Asserts/bin" CACHE PATH "Directory of clang, clang++ and ld.lld")
set(CMAKE_C_COMPILER "${EWGL_CLANG_DIR}/clang")
set(CMAKE_CXX_COMPILER "${EWGL_CLANG_DIR}/clang++")
set(CMAKE_C_COMPILER_TARGET ${ewgl_dist_triple})
set(CMAKE_CXX_COMPILER_TARGET ${ewgl_dist_triple})
set(CMAKE_AR "${EWGL_CLANG_DIR}/llvm-ar" CACHE FILEPATH "")
# llvm-ar writes the index itself, and V8's toolchain has no llvm-ranlib.
set(CMAKE_RANLIB "/bin/true" CACHE FILEPATH "")
# --as-needed: libraries the result does not use are not asked for where it
# runs (libatomic, which V8 names but x86-64 and 64-bit Arm do not need, is
# not on every small system).
add_link_options(-fuse-ld=lld -Wl,--as-needed)

# The C++ library is V8's (CMakeLists.txt, EWGL_V8_LIBCXX).
set(EWGL_V8_LIBCXX ON CACHE BOOL "" FORCE)
# The Rust library for the same target.
set(EWGL_RUST_TARGET "${EWGL_DIST_ARCH}-unknown-linux-gnu" CACHE STRING "" FORCE)

# Programs come from this machine; headers and libraries from the sysroot.
set(CMAKE_FIND_ROOT_PATH "${EWGL_SYSROOT}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)

# pkg-config must answer for the target only.  (V8's sysroot has no .pc
# files: CMakeLists.txt then looks for the headers and libraries itself.)
set(ENV{PKG_CONFIG_SYSROOT_DIR} "${EWGL_SYSROOT}")
set(ENV{PKG_CONFIG_LIBDIR} "${EWGL_SYSROOT}/usr/lib/${ewgl_dist_triple}/pkgconfig:${EWGL_SYSROOT}/usr/share/pkgconfig")
set(ENV{PKG_CONFIG_PATH} "")
