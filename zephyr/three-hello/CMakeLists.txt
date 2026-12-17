cmake_minimum_required(VERSION 3.20.0)

# three.js on the runtime on Zephyr, without a GPU and without Qt: runs
# tests/three/null-gl.js (the unmodified WebGLRenderer on the WebGL stand-in)
# and prints the time each step took.  See src/main.cpp.

# QEMU gets the memory the overlay gives the board.
set(QEMU_EXTRA_FLAGS -m 1G)

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(three_hello)

include(../runtime.cmake)
ewgl_zephyr_runtime(
  SOURCES
    platform/native/eventloop.cpp
    platform/native/threadfactory.cpp
  PRELUDE src/main.cpp)
ewgl_zephyr_fatal_trace()

set(THREE_JS_DIR "${REPO}/third_party/three/npm/build" CACHE PATH "The directory of three.module.js")

# three.js is two ES modules, and a module is loaded by its address.  There
# is no file system: the two files go into a block of local data
# (runtime/platform/native/localdata.h), which answers the requests for them.
find_package(Python3 REQUIRED COMPONENTS Interpreter)
set(three_files "${CMAKE_CURRENT_BINARY_DIR}/three-files")
set(three_pack "${CMAKE_CURRENT_BINARY_DIR}/three.pack")
add_custom_command(
  OUTPUT "${three_pack}"
  COMMAND ${CMAKE_COMMAND} -E rm -rf "${three_files}"
  COMMAND ${CMAKE_COMMAND} -E make_directory "${three_files}"
  COMMAND ${CMAKE_COMMAND} -E copy "${THREE_JS_DIR}/three.module.js" "${THREE_JS_DIR}/three.core.js" "${three_files}"
  COMMAND ${Python3_EXECUTABLE} "${REPO}/zephyr/map-quick/tools/mkpack.py" "${three_pack}" "${three_files}"
  DEPENDS "${THREE_JS_DIR}/three.module.js" "${THREE_JS_DIR}/three.core.js" "${REPO}/zephyr/map-quick/tools/mkpack.py"
  VERBATIM)

# The scripts and the block, as bytes in the image.
# The test the image runs, in the harness's form (tests/runtime/lib/harness.js).
set(THREE_HELLO_TEST "${REPO}/tests/three/null-gl.js" CACHE FILEPATH "The test script the image runs")
set(embedded_files
  HARNESS_JS "${REPO}/tests/runtime/lib/harness.js"
  NULL_GL_JS "${REPO}/tests/runtime/lib/null-gl.js"
  TEST_JS "${THREE_HELLO_TEST}"
  THREE_PACK "${three_pack}")
while(embedded_files)
  list(POP_FRONT embedded_files name path)
  set_property(SOURCE src/bundle.S APPEND PROPERTY OBJECT_DEPENDS "${path}")
  set_property(SOURCE src/bundle.S APPEND PROPERTY COMPILE_DEFINITIONS "${name}=\"${path}\"")
endwhile()

target_sources(app PRIVATE src/main.cpp src/bundle.S)
