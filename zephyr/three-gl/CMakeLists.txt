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
# What V8 needs on some boards beyond YakoGL's board files (../snippets).
list(APPEND SNIPPET_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/..")
list(APPEND SNIPPET ewgl-v8)
include("${YAKOGL_DIR}/examples/zephyr.cmake")
project(three_gl)

include(../runtime.cmake)
ewgl_zephyr_runtime(
  SOURCES
    platform/native/eventloop.cpp
    platform/native/threadfactory.cpp
    platform/native/eglwindowsurface.cpp
  PRELUDE src/main.cpp)

set(THREE_GL_SCENE "${CMAKE_CURRENT_SOURCE_DIR}/src/scene.js" CACHE FILEPATH "The script that draws")
include(../page-pack.cmake)
ewgl_page_pack("${THREE_GL_SCENE}" LIBRARY three)

target_sources(app PRIVATE src/main.cpp)
