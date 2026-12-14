# Cross compiles for 64-bit Arm Linux against a sysroot: a copy of the
# target's /usr/include, /usr/lib/aarch64-linux-gnu, /usr/lib/gcc and
# /usr/lib/linux, with "lib" as a link to "usr/lib" beside "usr", and
# usr/lib/ld-linux-aarch64.so.1 as a link to the one in aarch64-linux-gnu.
# A development package the target lacks (libcurl's, for example) can be
# unpacked into the sysroot.  Then remove the "Requires.private" and
# "Libs.private" lines of its .pc file: they name the packages for static
# linking, which the sysroot does not have and a shared build does not need.
#
#   cmake -S . -B build-arm64 -G Ninja \
#       -DCMAKE_TOOLCHAIN_FILE=cmake/toolchain-aarch64-linux-gnu.cmake \
#       -DEWGL_SYSROOT=/path/to/sysroot \
#       -DEWGL_QT=OFF -DV8_VARIANT=-arm64-pc -DEWGL_RUST_TARGET=aarch64-unknown-linux-gnu
#
# V8 for the target comes from: V8_SYSROOT=<sysroot> tools/build-v8.sh <tag> mono-arm64-pc
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR aarch64)

set(EWGL_SYSROOT "" CACHE PATH "A copy of the target's /usr, for cross compiling")
# The compiler checks of CMake run in a project of their own: pass the sysroot on.
list(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES EWGL_SYSROOT)
if(NOT EWGL_SYSROOT OR NOT IS_DIRECTORY "${EWGL_SYSROOT}/usr/include")
    message(FATAL_ERROR "EWGL_SYSROOT must name a copy of the target's /usr (see this file)")
endif()
get_filename_component(EWGL_SYSROOT "${EWGL_SYSROOT}" ABSOLUTE)
set(CMAKE_SYSROOT "${EWGL_SYSROOT}")

# The compiler is the clang that V8 is built with: it finds the target's own
# GCC in the sysroot and uses its libstdc++ and start files, so the result
# needs nothing newer than the target has.  A cross GCC of this machine would
# bring its own, newer libstdc++.
set(EWGL_CLANG_DIR "${CMAKE_CURRENT_LIST_DIR}/../third_party/v8-build/v8/third_party/llvm-build/Release+Asserts/bin"
    CACHE PATH "Directory of clang, clang++ and ld.lld")
list(APPEND CMAKE_TRY_COMPILE_PLATFORM_VARIABLES EWGL_CLANG_DIR)
set(CMAKE_C_COMPILER "${EWGL_CLANG_DIR}/clang")
set(CMAKE_CXX_COMPILER "${EWGL_CLANG_DIR}/clang++")
set(CMAKE_C_COMPILER_TARGET aarch64-linux-gnu)
set(CMAKE_CXX_COMPILER_TARGET aarch64-linux-gnu)
set(CMAKE_AR "${EWGL_CLANG_DIR}/llvm-ar" CACHE FILEPATH "")
# llvm-ar writes the index itself, and V8's toolchain has no llvm-ranlib.
set(CMAKE_RANLIB "/bin/true" CACHE FILEPATH "")
add_link_options(-fuse-ld=lld)

# Programs come from this machine; headers, libraries and packages from the sysroot.
set(CMAKE_FIND_ROOT_PATH "${EWGL_SYSROOT}")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)

# pkg-config must answer for the target only.
set(ENV{PKG_CONFIG_SYSROOT_DIR} "${EWGL_SYSROOT}")
set(ENV{PKG_CONFIG_LIBDIR} "${EWGL_SYSROOT}/usr/lib/aarch64-linux-gnu/pkgconfig:${EWGL_SYSROOT}/usr/share/pkgconfig")
set(ENV{PKG_CONFIG_PATH} "")
