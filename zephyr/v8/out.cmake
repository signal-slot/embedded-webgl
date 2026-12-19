# Which V8 a Zephyr application links: V8_ZEPHYR_DIR, the checkout, and
# V8_ZEPHYR_OUT, the directory tools/build-v8-zephyr.sh built it in.  Included
# after find_package(Zephyr), which reads the image's Kconfig.
#
# With CONFIG_EWGL_V8_POINTER_COMPRESSION (../Kconfig.v8) it is the V8 with
# pointer compression, which V8_ZEPHYR_POINTER_COMPRESSION=1 builds.  A
# V8_ZEPHYR_OUT given on the command line is used as it is; application.c
# stops the build when that V8 is not the kind the option says.

set(V8_ZEPHYR_DIR "${CMAKE_CURRENT_LIST_DIR}/../../third_party/v8-build/v8" CACHE PATH "V8 checkout")
set(V8_ZEPHYR_OUT "" CACHE PATH "V8 build directory for Zephyr (empty: the one for CONFIG_EWGL_V8_POINTER_COMPRESSION)")
if(NOT V8_ZEPHYR_OUT)
  # Not cached: it follows the option when that changes.
  if(CONFIG_EWGL_V8_POINTER_COMPRESSION)
    set(V8_ZEPHYR_OUT "${V8_ZEPHYR_DIR}/out/zephyr-arm64-pc")
  else()
    set(V8_ZEPHYR_OUT "${V8_ZEPHYR_DIR}/out/zephyr-arm64")
  endif()
endif()
