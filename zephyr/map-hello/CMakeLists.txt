cmake_minimum_required(VERSION 3.20.0)

set(QEMU_EXTRA_FLAGS -m 1G)

# Qt for Zephyr (a WITH_THREADS=1 install in QT_ZEPHYR_PREFIX) and its module.
set(QT_ZEPHYR_MODULE "$ENV{HOME}/org/zephyrproject/toolchain-threads/qzp-threads" CACHE PATH "The qt-zephyr-port module")
list(APPEND ZEPHYR_EXTRA_MODULES "${QT_ZEPHYR_MODULE}")

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(map_hello)

include(../runtime.cmake)
ewgl_zephyr_runtime(
  SOURCES
    platform/native/eventloop.cpp
    platform/native/threadfactory.cpp
    platform/qt/qtgraphics.cpp
  PRELUDE src/main.cpp)

list(APPEND CMAKE_PREFIX_PATH "$ENV{QT_ZEPHYR_PREFIX}")
find_package(Qt6 REQUIRED COMPONENTS Core Gui)
target_link_libraries(app PRIVATE Qt6::Gui)

# The scripts, as bytes in the image (offline: there is no file system yet):
# the harness, the WebGL stand-in, the bundle and a test of tests/runtime.
set(MAP_HELLO_TEST "${REPO}/tests/runtime/mapbox/construct.js" CACHE FILEPATH "The test script")
set(embedded_files
  HARNESS_JS "${REPO}/tests/runtime/lib/harness.js"
  NULL_GL_JS "${REPO}/tests/runtime/lib/null-gl.js"
  MAPBOX_GL_JS "${MAPBOX_GL_JS_DIR}/mapbox-gl.js"
  TEST_JS "${MAP_HELLO_TEST}")
while(embedded_files)
  list(POP_FRONT embedded_files name path)
  set_property(SOURCE src/bundle.S APPEND PROPERTY OBJECT_DEPENDS "${path}")
  set_property(SOURCE src/bundle.S APPEND PROPERTY COMPILE_DEFINITIONS "${name}=\"${path}\"")
endwhile()

target_sources(app PRIVATE src/main.cpp src/bundle.S)
