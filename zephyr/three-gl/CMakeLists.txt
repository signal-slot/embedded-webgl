cmake_minimum_required(VERSION 3.24.0)

# three.js on the screen of a board, drawn by the board's GPU through YakoGL:
# the runtime, its event loop and EglWindowSurface.  No Qt.  See src/main.cpp.
#
# The board is chosen by -DBOARD only (verdin_am62p/am62p54/a53, ...).  What a
# board needs (its devicetree overlay and Kconfig fragment: the display path,
# the GPU memory, the watchdog) is YakoGL's board layer, which YakoGL's
# examples/zephyr.cmake applies; it ends with find_package(Zephyr).
#
# Zephyr must be the revision YakoGL's west.yml pins.  Outside a west
# workspace made from that file, give the modules with -DZEPHYR_MODULES:
# hal_ti (or the board's HAL), fatfs, <yakogl>/driver and <yakogl>.
set(YAKOGL_DIR "$ENV{HOME}/com/github/signal-slot/yakogl" CACHE PATH "yakogl (with driver/ and examples/)")
include("${YAKOGL_DIR}/examples/zephyr.cmake")
project(three_gl)

include(../runtime.cmake)
ewgl_zephyr_runtime(
  SOURCES
    platform/native/eventloop.cpp
    platform/native/threadfactory.cpp
    platform/native/eglwindowsurface.cpp
  PRELUDE src/main.cpp)

set(THREE_JS_DIR "${REPO}/third_party/three/npm/build" CACHE PATH "The directory of three.module.js")
set(THREE_GL_SCENE "${CMAKE_CURRENT_SOURCE_DIR}/src/scene.js" CACHE FILEPATH "The script that draws")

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

# The script and the block, as bytes in the image.
set(embedded_files
  SCENE_JS "${THREE_GL_SCENE}"
  THREE_PACK "${three_pack}")
while(embedded_files)
  list(POP_FRONT embedded_files name path)
  set_property(SOURCE src/bundle.S APPEND PROPERTY OBJECT_DEPENDS "${path}")
  set_property(SOURCE src/bundle.S APPEND PROPERTY COMPILE_DEFINITIONS "${name}=\"${path}\"")
endwhile()

target_sources(app PRIVATE src/main.cpp src/bundle.S)
