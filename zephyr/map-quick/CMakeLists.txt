cmake_minimum_required(VERSION 3.24.0)

# A MapboxGLMap in a Qt Quick window on the Verdin AM62P (see src/main.cpp).
# Needs a Qt for Zephyr with OpenGL ES and threads in QT_ZEPHYR_PREFIX, with
# QtPositioning, and yakogl: its driver/ carries the board, the SoC, the
# display and the GPU, the repository itself the GL library.
set(QT_ZEPHYR_MODULE "$ENV{HOME}/org/zephyrproject/toolchain-threads/qzp-threads" CACHE PATH "The qt-zephyr-port module")
set(YAKOGL_DIR "$ENV{HOME}/com/github/signal-slot/yakogl" CACHE PATH "yakogl (with driver/)")
# yakogl's pools (set before yakogl's own defaults of 2 and 4): the scene
# graph's context, the map's sharer context and its page context; Qt's three
# window surfaces, its offscreen pbuffers and the map's.
set(YAKOGL_MAX_CONTEXTS "3" CACHE STRING "GL contexts that can exist at once")
set(YAKOGL_MAX_SURFACES "8" CACHE STRING "EGL surfaces that can exist at once")
# The module list is given whole (ZEPHYR_MODULES, as qt6-for-zephyr's
# west-build-am62p.sh does): the workspace's manifest repository (an old
# board repository) must not be a module next to yakogl's driver/.
if(NOT ZEPHYR_MODULES)
  get_filename_component(zephyr_ws "$ENV{ZEPHYR_BASE}/.." ABSOLUTE)
  execute_process(COMMAND "${YAKOGL_DIR}/tools/cts/zephyr-modules.sh" "${zephyr_ws}"
    OUTPUT_VARIABLE yakogl_modules OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
  set(ZEPHYR_MODULES "${yakogl_modules};${QT_ZEPHYR_MODULE}" CACHE STRING "Zephyr modules")
endif()

find_package(Zephyr REQUIRED HINTS $ENV{ZEPHYR_BASE})
project(map_quick)

include(../runtime.cmake)
ewgl_zephyr_runtime(
  SOURCES
    platform/qt/qteventloop.cpp
    platform/qt/qtthreadfactory.cpp
    platform/qt/qtgraphics.cpp
    platform/qt/qtinput.cpp
    platform/qt/qtmapoverlay.cpp
    quick/mapboxglmap.cpp
    quick/qtquicksurface.cpp)
# Qt for Zephyr has no QtNetwork: requests fail as they do offline.
target_compile_definitions(app PRIVATE EWGL_NO_NETWORK)
# YakoGL takes every GL and EGL call of the process on one thread: the map,
# its GL calls and the scene (QSG_RENDER_LOOP=basic, prj.conf) all run on
# the GUI thread.
target_compile_definitions(app PRIVATE EWGL_SINGLE_THREAD)
# -DMAP_QUICK_GL_TRACE=N: log the first N GL/EGL calls on the console (bring-up).
set(MAP_QUICK_GL_TRACE "" CACHE STRING "Log the first N GL/EGL calls (empty: off)")
if(MAP_QUICK_GL_TRACE)
  target_compile_definitions(app PRIVATE MAP_QUICK_GL_TRACE=${MAP_QUICK_GL_TRACE})
endif()

list(APPEND CMAKE_PREFIX_PATH "$ENV{QT_ZEPHYR_PREFIX}")
# Qt6::Gui depends on EGL::EGL and GLESv2::GLESv2.  The Qt install carries
# YakoGL's headers and two empty archives for them (the gl*/egl* symbols
# come from the YakoGL module).  The find modules' test program cannot link
# inside a Zephyr build, so its cached result is given here (as in the
# module's QtZephyrApp.cmake).
set(gl_sdk "$ENV{QT_ZEPHYR_PREFIX}/yakogl-sdk")
set(EGL_INCLUDE_DIR "${gl_sdk}/include" CACHE PATH "" FORCE)
set(EGL_LIBRARY "${gl_sdk}/lib/libEGL.a" CACHE FILEPATH "" FORCE)
set(GLESv2_INCLUDE_DIR "${gl_sdk}/include" CACHE PATH "" FORCE)
set(GLESv2_LIBRARY "${gl_sdk}/lib/libGLESv2.a" CACHE FILEPATH "" FORCE)
set(HAVE_EGL TRUE CACHE INTERNAL "YakoGL provides EGL")
set(HAVE_GLESv2 TRUE CACHE INTERNAL "YakoGL provides GLESv2")
find_package(Qt6 REQUIRED COMPONENTS Core Gui Qml Quick Svg Positioning)
target_link_libraries(app PRIVATE Qt6::Quick Qt6::Svg Qt6::Positioning)

target_sources(app PRIVATE src/main.cpp)

# The page behind the item (MapboxGLMap calls Q_INIT_RESOURCE(ewgl_quick)).
qt_add_resources(app "ewgl_quick" PREFIX "/ewgl/quick" BASE "${REPO}/runtime/quick" FILES "${REPO}/runtime/quick/mapdriver.js")
# The bundle, its style sheet (the logo) and the style: there is no file system.
qt_add_resources(app "map_quick" PREFIX "/map" BASE "${MAPBOX_GL_JS_DIR}"
  FILES "${MAPBOX_GL_JS_DIR}/mapbox-gl.js" "${MAPBOX_GL_JS_DIR}/mapbox-gl.css")
qt_add_resources(app "map_quick_style" PREFIX "/map" FILES style.json)

# The access token: MAP_QUICK_ACCESS_TOKEN_FILE names a file with a line
# MAPBOX_ACCESS_TOKEN=pk...; it is compiled into the image.  Empty: no token.
set(MAP_QUICK_ACCESS_TOKEN_FILE "" CACHE FILEPATH "A file with MAPBOX_ACCESS_TOKEN=...")
set(token_header "${CMAKE_CURRENT_BINARY_DIR}/token/map_quick_token.h")
if(MAP_QUICK_ACCESS_TOKEN_FILE)
  file(STRINGS "${MAP_QUICK_ACCESS_TOKEN_FILE}" token_line REGEX "^MAPBOX_ACCESS_TOKEN=" LIMIT_COUNT 1)
  string(REGEX REPLACE "^MAPBOX_ACCESS_TOKEN=[\"']?([A-Za-z0-9._-]*)[\"']?.*$" "\\1" token "${token_line}")
  if(NOT token)
    message(FATAL_ERROR "map-quick: no MAPBOX_ACCESS_TOKEN line in MAP_QUICK_ACCESS_TOKEN_FILE")
  endif()
  file(CONFIGURE OUTPUT "${token_header}" CONTENT "#define MAP_QUICK_ACCESS_TOKEN \"${token}\"\n" @ONLY)
  target_include_directories(app PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/token")
  unset(token)
  unset(token_line)
else()
  file(REMOVE "${token_header}")
endif()
