# The map runtime in a Zephyr application (the `app` target): V8 built for
# Zephyr (V8_ZEPHYR_OUT), the runtime core, and the Web API scripts.  Included
# by the applications in this directory after find_package(Zephyr).
#
#   ewgl_zephyr_runtime(SOURCES <files under runtime/> [PRELUDE <other files>])
#
# SOURCES are added to `app` on top of the core.  The files that see V8's
# headers, those and the PRELUDE files, get zephyr-prelude.h first.

set(REPO "${CMAKE_CURRENT_LIST_DIR}/..")
include("${CMAKE_CURRENT_LIST_DIR}/v8/out.cmake")
if(NOT EXISTS "${V8_ZEPHYR_OUT}/obj/libv8_monolith.a")
  if(CONFIG_EWGL_V8_POINTER_COMPRESSION)
    message(FATAL_ERROR "No V8 in ${V8_ZEPHYR_OUT}: build it with V8_ZEPHYR_POINTER_COMPRESSION=1 tools/build-v8-zephyr.sh")
  else()
    message(FATAL_ERROR "No V8 in ${V8_ZEPHYR_OUT}: build it with tools/build-v8-zephyr.sh")
  endif()
endif()
set(MAPBOX_GL_JS_DIR "${REPO}/third_party/mapbox-gl-js/npm/dist" CACHE PATH "The bundle's directory")

# A Mapbox access token, compiled into the image: <file> has a line
# MAPBOX_ACCESS_TOKEN=pk... (an .env file).  Writes <dir>/<name>.h, which
# defines <macro> as the token, and adds <dir> to the app's include path.
# With an empty <file> the header is removed, so that the application can
# check with __has_include.  The token is never printed.
#
#   ewgl_access_token_header(<file> <dir> <name> <macro>)
function(ewgl_access_token_header file dir name macro)
  set(header "${dir}/${name}.h")
  if(NOT file)
    file(REMOVE "${header}")
    return()
  endif()
  file(STRINGS "${file}" token_line REGEX "^MAPBOX_ACCESS_TOKEN=" LIMIT_COUNT 1)
  string(REGEX REPLACE "^MAPBOX_ACCESS_TOKEN=[\"']?([A-Za-z0-9._-]*)[\"']?.*$" "\\1" token "${token_line}")
  if(NOT token)
    message(FATAL_ERROR "No MAPBOX_ACCESS_TOKEN line in ${file}")
  endif()
  file(CONFIGURE OUTPUT "${header}" CONTENT "#define ${macro} \"${token}\"\n" @ONLY)
  target_include_directories(app PRIVATE "${dir}")
endfunction()

function(ewgl_zephyr_runtime)
  cmake_parse_arguments(MZR "" "" "SOURCES;PRELUDE" ${ARGN})

  # What V8 asks of the application: compiled with this image's kernel
  # configuration, which V8's own objects do not have.
  target_sources(app PRIVATE "${REPO}/zephyr/v8/application.c")
  # An out-of-memory in C++ says so in the log (out-of-memory.cpp).
  target_sources(app PRIVATE "${REPO}/zephyr/out-of-memory.cpp")
  # The CPUs' clock, when the board asks for one (cpu-clock.c).
  target_sources(app PRIVATE "${REPO}/zephyr/cpu-clock.c")

  # The Web API scripts, as in ../CMakeLists.txt.
  file(GLOB webapi_scripts CONFIGURE_DEPENDS "${REPO}/runtime/webapi/js/*.js")
  list(SORT webapi_scripts)
  set(embedded_scripts "${CMAKE_CURRENT_BINARY_DIR}/embedded_scripts.cpp")
  add_custom_command(
    OUTPUT ${embedded_scripts}
    COMMAND ${CMAKE_COMMAND} "-DSCRIPTS=${webapi_scripts}" -DOUTPUT=${embedded_scripts} -P "${REPO}/cmake/embed-scripts.cmake"
    DEPENDS ${webapi_scripts} "${REPO}/cmake/embed-scripts.cmake"
    VERBATIM)

  set(sources
    host.cpp
    platform/allocator.cpp
    platform/memorywatch.cpp
    engine/v8/engine_v8.cpp
    webapi/console.cpp
    webapi/frames.cpp
    webapi/fetch.cpp
    webapi/messaging.cpp
    webapi/modules.cpp
    webapi/objecturls.cpp
    webapi/globalscope.cpp
    webapi/input.cpp
    webapi/overlay.cpp
    webapi/page.cpp
    webapi/performance.cpp
    webapi/scripts.cpp
    webapi/textdecoder.cpp
    webapi/timers.cpp
    webapi/worker.cpp
    webgl/glqueue.cpp
    webgl/pixels.cpp
    webgl/webgl_v8.cpp
    ${MZR_SOURCES})
  list(TRANSFORM sources PREPEND "${REPO}/runtime/" OUTPUT_VARIABLE paths)
  target_sources(app PRIVATE ${paths} ${embedded_scripts})

  target_include_directories(app PRIVATE
    "${REPO}/runtime"
    "${V8_ZEPHYR_DIR}/include" "${V8_ZEPHYR_OUT}/gen/include"
    # GLES3/gl3.h for the WebGL layer's function table; nothing is linked from it.
    "${REPO}/../yakogl/include")
  target_compile_definitions(app PRIVATE V8_GN_HEADER)
  target_link_libraries(app PRIVATE "${V8_ZEPHYR_OUT}/obj/libv8_monolith.a")
  # V8 is built without RTTI; these files use V8 classes directly.
  set_property(SOURCE "${REPO}/runtime/engine/v8/engine_v8.cpp" "${REPO}/runtime/webgl/webgl_v8.cpp"
    APPEND PROPERTY COMPILE_OPTIONS -fno-rtti)

  target_compile_options(app PRIVATE
    "$<$<COMPILE_LANGUAGE:CXX>:-D_Noreturn=__attribute__((__noreturn__))>"
    "$<$<COMPILE_LANGUAGE:CXX>:-Dthread_local=thread_local>")
  # Only the files that see V8's headers: the Qt module's files use the
  # macros the prelude removes.
  set_property(SOURCE ${paths} ${MZR_PRELUDE} APPEND PROPERTY COMPILE_OPTIONS
    -include "${REPO}/zephyr/v8/toolchain/zephyr-prelude.h")

  # Abseil's LowLevelAlloc puts code in a section of its own.
  zephyr_linker_sources(TEXT_SECTIONS "${REPO}/zephyr/map-hello/malloc_hook.ld")
endfunction()

# Canvas 2D and images (OffscreenCanvas, createImageBitmap, <img>): the C++
# half, runtime/platform/native/nativegraphics.cpp, and fonts for its text.
# The other half is the Rust crate runtime/platform/native/graphics with its
# feature `embedded` (no std), which the application's one Rust static
# library must depend on: a program can hold only one.  The application
# makes an ewgl::NativeGraphics for its Platform and hands the fonts to the
# crate with ewgfx_fonts_add() (ewgl_fonts, zephyr/fonts.h).
#
# There is no file system, so the fonts are bytes in the image, from
# EWGL_ZEPHYR_FONTS: font files (TrueType, OpenType, collections).  Without
# them text draws nothing.  For Japanese text, a CJK font is about 20 MB of
# RAM (Noto Sans CJK).
set(EWGL_ZEPHYR_FONTS "" CACHE STRING "Font files for Canvas 2D text (a list of paths)")

function(ewgl_zephyr_graphics)
  target_sources(app PRIVATE "${REPO}/runtime/platform/native/nativegraphics.cpp")
  set_property(SOURCE "${REPO}/runtime/platform/native/nativegraphics.cpp" APPEND PROPERTY COMPILE_OPTIONS
    -include "${REPO}/zephyr/v8/toolchain/zephyr-prelude.h")
  if(NOT EWGL_ZEPHYR_FONTS)
    message(WARNING "EWGL_ZEPHYR_FONTS is empty: Canvas 2D text draws nothing")
  endif()
  # ewgl_fonts: a table of (data, size), ended by a null entry (fonts.h).
  set(fonts_s "${CMAKE_CURRENT_BINARY_DIR}/fonts.S")
  set(content "/* Made by zephyr/runtime.cmake from EWGL_ZEPHYR_FONTS. */\n")
  set(table "")
  set(index 0)
  foreach(font IN LISTS EWGL_ZEPHYR_FONTS)
    if(NOT EXISTS "${font}")
      message(FATAL_ERROR "EWGL_ZEPHYR_FONTS: no file ${font}")
    endif()
    string(APPEND content "\t.section .rodata.ewgl_font${index}, \"a\"\n\t.balign 16\newgl_font${index}:\n\t.incbin \"${font}\"\newgl_font${index}_end:\n")
    string(APPEND table "\t.quad ewgl_font${index}, ewgl_font${index}_end - ewgl_font${index}\n")
    set_property(SOURCE "${fonts_s}" APPEND PROPERTY OBJECT_DEPENDS "${font}")
    math(EXPR index "${index} + 1")
  endforeach()
  string(APPEND content "\t.section .rodata.ewgl_fonts, \"a\"\n\t.balign 8\n\t.global ewgl_fonts\newgl_fonts:\n${table}\t.quad 0, 0\n")
  file(CONFIGURE OUTPUT "${fonts_s}" CONTENT "${content}" @ONLY)
  target_sources(app PRIVATE "${fonts_s}")
endfunction()

# On a fatal error, also prints the addresses of code on the faulting
# thread's stack (fatal-trace.c): what called abort().
function(ewgl_zephyr_fatal_trace)
  target_sources(app PRIVATE "${REPO}/zephyr/fatal-trace.c")
endfunction()
