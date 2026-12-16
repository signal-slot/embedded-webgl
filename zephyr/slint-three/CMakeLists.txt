cmake_minimum_required(VERSION 3.24.0)

# A three.js page as one part of a Slint window, on the screen of a board:
# Slint (Rust, no_std, its FemtoVG renderer) and the page (the runtime) draw
# with the board's GPU through YakoGL, on one thread.  See src/main.cpp.
#
# The board, Zephyr's revision and the modules: as for ../three-gl.  Slint's
# no_std sources are made as <yakogl>/examples/nostd/README.md says:
#   -DSLINT_NOSTD_DIR=<the Slint tree> -DNOSTD_PATCH_DIR=<femtovg/ and glow/>
set(YAKOGL_DIR "$ENV{HOME}/com/github/signal-slot/yakogl" CACHE PATH "yakogl (with driver/ and examples/)")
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
    platform/native/eglscenesurface.cpp
  PRELUDE src/main.cpp)

# The scene of three-gl: here it is as large as the WebGLView.
set(SLINT_THREE_SCENE "${CMAKE_CURRENT_SOURCE_DIR}/../three-gl/src/scene.js" CACHE FILEPATH "The script that draws")
include(../three-pack.cmake)
ewgl_three_pack("${SLINT_THREE_SCENE}")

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
configure_file("${rust_dir}/Cargo.lock" "${cargo_dir}/Cargo.lock" COPYONLY)
add_custom_command(
  OUTPUT "${ui_library}"
  COMMAND ${CMAKE_COMMAND} -E env
    "CARGO_TARGET_DIR=${cargo_dir}/target"
    "APP_SLINT=${CMAKE_CURRENT_SOURCE_DIR}/ui/app.slint"
    "EWGL_SLINT_DIR=${REPO}/bindings/rust/slint"
    ${CARGO} build --release --locked -Z build-std=core,alloc --target aarch64-unknown-none --manifest-path "${cargo_dir}/Cargo.toml"
  DEPENDS "${cargo_dir}/Cargo.toml" "${rust_dir}/Cargo.lock" "${rust_dir}/build.rs" "${rust_dir}/src/lib.rs"
    "${CMAKE_CURRENT_SOURCE_DIR}/ui/app.slint" "${REPO}/bindings/rust/slint/webgl.slint"
  WORKING_DIRECTORY "${cargo_dir}"
  VERBATIM)
add_custom_target(slint_three_ui DEPENDS "${ui_library}")
add_dependencies(app slint_three_ui)
target_link_libraries(app PRIVATE "${ui_library}")
