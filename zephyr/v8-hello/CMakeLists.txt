cmake_minimum_required(VERSION 3.20.0)

# QEMU gets the memory the overlay gives the board.
set(QEMU_EXTRA_FLAGS -m 1G)

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(v8_hello)

# V8 built for Zephyr (tools/build-v8-zephyr.sh); without it, the skeleton.
set(V8_ZEPHYR_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../third_party/v8-build/v8" CACHE PATH "V8 checkout")
set(V8_ZEPHYR_OUT "${V8_ZEPHYR_DIR}/out/zephyr-arm64" CACHE PATH "V8 build directory for Zephyr")

# ../v8/application.c: what V8 asks of the application it is linked into.
target_sources(app PRIVATE src/main.cpp ../v8/application.c)
# The V8 headers must see the configuration the library was built with:
# v8-gn.h (v8_generate_external_defines_header) holds its defines.
target_include_directories(app PRIVATE "${V8_ZEPHYR_DIR}/include" "${V8_ZEPHYR_OUT}/gen/include")
set(V8_HELLO_FLAGS "--single-threaded-gc" CACHE STRING "V8's flags")
target_compile_definitions(app PRIVATE V8_GN_HEADER "V8_HELLO_FLAGS=\"${V8_HELLO_FLAGS}\"")
target_link_libraries(app PRIVATE "${V8_ZEPHYR_OUT}/obj/libv8_monolith.a")

# Zephyr's lib/libc/common/include/threads.h is C only: _Noreturn and a
# thread_local macro break C++ (see ~/org/zephyrproject/toolchain-threads).
target_compile_options(app PRIVATE
  "$<$<COMPILE_LANGUAGE:CXX>:-D_Noreturn=__attribute__((__noreturn__))>"
  "$<$<COMPILE_LANGUAGE:CXX>:-Dthread_local=thread_local>"
  # Zephyr's short macros (CONCAT, EMPTY, KB, ...) collide with V8's names.
  "$<$<COMPILE_LANGUAGE:CXX>:SHELL:-include ${CMAKE_CURRENT_SOURCE_DIR}/../v8/toolchain/zephyr-prelude.h>")

# Abseil's LowLevelAlloc is in its own section, malloc_hook.  ld would place
# it as an orphan between the text and rodata regions, outside both MMU
# mappings, together with the init tables after it: keep it in .text.
zephyr_linker_sources(TEXT_SECTIONS malloc_hook.ld)
