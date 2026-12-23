cmake_minimum_required(VERSION 3.24.0)

# A three.js page as one part of a Slint window, on the screen of a board:
# Slint (Rust, no_std, its FemtoVG renderer) and the page (the runtime) draw
# with the board's GPU through YakoGL, on one thread.  See src/main.cpp.
#
# The board, Zephyr's revision and the modules: as for ../three-gl.  Slint's
# no_std sources are made as <yakogl>/examples/nostd/README.md says:
#   -DSLINT_NOSTD_DIR=<the Slint tree> -DNOSTD_PATCH_DIR=<femtovg/ and glow/>
set(YAKOGL_DIR "$ENV{HOME}/com/github/signal-slot/yakogl" CACHE PATH "yakogl (with driver/ and examples/)")
# YakoGL's object tables are a part of the image, at lengths fixed when it is
# built (set before YakoGL's own defaults; YakoGL 0c5c3895c8 on).  The
# Armadillo-X2 image has 256 MB in all and gives what a table does not need to
# malloc (boards/armadillo_x2_mimx8ml8_a53.conf); the Raspberry Pi 4 image
# has the same lengths (boards/rpi_4b.conf).  Mapbox Streets has 55
# programs at once; the closing lines print what a page used.  Slint's
# context and the page's share their objects, so one share group is enough
# (YakoGL bb82691204 on).
if(BOARD MATCHES "^armadillo_x2" OR BOARD MATCHES "^rpi_4b")
  set(YAKOGL_MAX_PROGRAMS "128" CACHE STRING "GL programs that can exist at once, plus one")
  set(YAKOGL_MAX_SHARE_GROUPS "1" CACHE STRING "Share groups that can exist at once")
  # Streets has 38 shaders at once (YakoGL 553e75b02a on).
  set(YAKOGL_MAX_SHADERS "128" CACHE STRING "GL shaders that can exist at once, plus one")
endif()
# What V8 needs on some boards beyond YakoGL's board files (../snippets).
list(APPEND SNIPPET_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/..")
list(APPEND SNIPPET ewgl-v8)
include("${YAKOGL_DIR}/examples/zephyr.cmake")
project(slint_three)

set(SLINT_NOSTD_DIR "" CACHE PATH "Slint's no_std sources")
set(NOSTD_PATCH_DIR "" CACHE PATH "The directory of the no_std femtovg and glow")
if(NOT EXISTS "${SLINT_NOSTD_DIR}/internal/renderers/femtovg/Cargo.toml" OR NOT EXISTS "${NOSTD_PATCH_DIR}/femtovg/Cargo.toml")
  message(FATAL_ERROR "Give SLINT_NOSTD_DIR and NOSTD_PATCH_DIR (${YAKOGL_DIR}/examples/nostd/README.md)")
endif()

include(../runtime.cmake)
ewgl_zephyr_runtime(
  SOURCES
    platform/native/eventloop.cpp
    platform/native/threadfactory.cpp
    platform/native/eglsurface.cpp
  PRELUDE src/main.cpp)
ewgl_zephyr_graphics()
# Times every WebGL call of the page, and prints each second how much of
# its animation frames is inside them (HostOptions::measureWebGL).
option(SLINT_THREE_MEASURE_WEBGL "Print the share of the page's frames spent in WebGL calls" OFF)
if(SLINT_THREE_MEASURE_WEBGL)
  target_compile_definitions(app PRIVATE SLINT_THREE_MEASURE_WEBGL)
endif()

# The page and its library.  By default the scene of three-gl, here as large
# as the WebGLView.  With -DSLINT_THREE_LIBRARY=mapbox a map (src/map.js)
# from the shapes of ../map-quick/style.json, which the page asks for as
# style.json: there is no network, so no Mapbox tiles.  Mapbox GL JS draws
# nothing without an access token: SLINT_THREE_ACCESS_TOKEN_FILE names a file
# with a line MAPBOX_ACCESS_TOKEN=pk..., and the token is compiled into the
# image (keep such an image to yourself).
set(SLINT_THREE_LIBRARY "three" CACHE STRING "The page's library: three or mapbox")
set_property(CACHE SLINT_THREE_LIBRARY PROPERTY STRINGS three mapbox)
if(SLINT_THREE_LIBRARY STREQUAL "mapbox")
  set(page_scene "${CMAKE_CURRENT_SOURCE_DIR}/src/map.js")
  set(page_files "${CMAKE_CURRENT_SOURCE_DIR}/../map-quick/style.json")
else()
  set(page_scene "${CMAKE_CURRENT_SOURCE_DIR}/../three-gl/src/scene.js")
  set(page_files "")
endif()
set(SLINT_THREE_SCENE "" CACHE FILEPATH "The script that draws (empty: the one of the library)")
if(SLINT_THREE_SCENE)
  set(page_scene "${SLINT_THREE_SCENE}")
endif()
# More files for the page, a list: each is answered at
# https://local-data.invalid/<its file name> (page-pack.cmake), for a page
# that brings its own style, tiles and glyphs.
set(SLINT_THREE_FILES "" CACHE STRING "More files for the page (a list of paths)")
list(APPEND page_files ${SLINT_THREE_FILES})
include(../page-pack.cmake)
ewgl_page_pack("${page_scene}" LIBRARY "${SLINT_THREE_LIBRARY}" FILES ${page_files})
set(SLINT_THREE_ACCESS_TOKEN_FILE "" CACHE FILEPATH "For Mapbox GL JS: a file with MAPBOX_ACCESS_TOKEN=...")
ewgl_access_token_header("${SLINT_THREE_ACCESS_TOKEN_FILE}" "${CMAKE_CURRENT_BINARY_DIR}/token" slint_three_token SLINT_THREE_ACCESS_TOKEN)

target_sources(app PRIVATE src/main.cpp)
# The V3D's job times (main.cpp, GpuJobs) come from YakoGL's OSAL header.
if(CONFIG_YAKOGL_GPU_V3D)
  target_include_directories(app PRIVATE "${YAKOGL_DIR}/src/osal")
endif()

# The Slint window: a static library (rust/src/lib.rs).  Cargo's manifest is
# made here because the paths of the no_std sources are only known now.
find_program(CARGO cargo REQUIRED)
set(rust_dir "${CMAKE_CURRENT_SOURCE_DIR}/rust")
set(cargo_dir "${CMAKE_CURRENT_BINARY_DIR}/rust")
set(ui_library "${cargo_dir}/target/aarch64-unknown-none/release/libslint_three_ui.a")
configure_file("${rust_dir}/Cargo.toml.in" "${cargo_dir}/Cargo.toml" @ONLY)
file(GLOB graphics_sources CONFIGURE_DEPENDS "${REPO}/runtime/platform/native/graphics/Cargo.toml" "${REPO}/runtime/platform/native/graphics/src/*.rs")
configure_file("${rust_dir}/Cargo.lock" "${cargo_dir}/Cargo.lock" COPYONLY)
add_custom_command(
  OUTPUT "${ui_library}"
  COMMAND ${CMAKE_COMMAND} -E env
    "CARGO_TARGET_DIR=${cargo_dir}/target"
    "APP_SLINT=${CMAKE_CURRENT_SOURCE_DIR}/ui/app.slint"
    "EWGL_SLINT_DIR=${REPO}/bindings/rust/slint"
    ${CARGO} build --release --locked -Z build-std=core,alloc --target aarch64-unknown-none --manifest-path "${cargo_dir}/Cargo.toml"
  DEPENDS "${cargo_dir}/Cargo.toml" "${rust_dir}/Cargo.lock" "${rust_dir}/build.rs" "${rust_dir}/src/lib.rs" ${graphics_sources}
    "${CMAKE_CURRENT_SOURCE_DIR}/ui/app.slint" "${REPO}/bindings/rust/slint/webgl.slint"
  WORKING_DIRECTORY "${cargo_dir}"
  VERBATIM)
add_custom_target(slint_three_ui DEPENDS "${ui_library}")
add_dependencies(app slint_three_ui)
target_link_libraries(app PRIVATE "${ui_library}")
