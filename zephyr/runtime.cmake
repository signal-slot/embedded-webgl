# The map runtime in a Zephyr application (the `app` target): V8 built for
# Zephyr (V8_ZEPHYR_OUT), the runtime core, and the Web API scripts.  Included
# by the applications in this directory after find_package(Zephyr).
#
#   ewgl_zephyr_runtime(SOURCES <files under runtime/> [PRELUDE <other files>])
#
# SOURCES are added to `app` on top of the core.  The files that see V8's
# headers, those and the PRELUDE files, get zephyr-prelude.h first.

set(REPO "${CMAKE_CURRENT_LIST_DIR}/..")
set(V8_ZEPHYR_DIR "${REPO}/third_party/v8-build/v8" CACHE PATH "V8 checkout")
set(V8_ZEPHYR_OUT "${V8_ZEPHYR_DIR}/out/zephyr-arm64" CACHE PATH "V8 build directory for Zephyr")
set(MAPBOX_GL_JS_DIR "${REPO}/third_party/mapbox-gl-js/npm/dist" CACHE PATH "The bundle's directory")

function(ewgl_zephyr_runtime)
  cmake_parse_arguments(MZR "" "" "SOURCES;PRELUDE" ${ARGN})

  # What V8 asks of the application: compiled with this image's kernel
  # configuration, which V8's own objects do not have.
  target_sources(app PRIVATE "${REPO}/zephyr/v8/application.c")
  # An out-of-memory in C++ says so in the log (out-of-memory.cpp).
  target_sources(app PRIVATE "${REPO}/zephyr/out-of-memory.cpp")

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

# On a fatal error, also prints the addresses of code on the faulting
# thread's stack (fatal-trace.c): what called abort().
function(ewgl_zephyr_fatal_trace)
  target_sources(app PRIVATE "${REPO}/zephyr/fatal-trace.c")
endfunction()
