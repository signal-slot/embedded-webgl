cmake_minimum_required(VERSION 3.21)
project(embedded-webgl LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 23)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE RelWithDebInfo)
endif()

# EWGL_V8_LIBCXX: the C++ library is the libc++ that V8 was built with
# (use_custom_libcxx), and it goes into what is linked.  For the library
# that is given out (cmake/toolchain-dist.cmake): the result then needs no
# C++ library of the system it runs on.  The flags are those of V8's own
# build; code built with others would not agree with V8 about the layout of
# the standard library's types.
option(EWGL_V8_LIBCXX "Use V8's own libc++ and link it in" OFF)

# EWGL_QT=OFF builds what needs no Qt: the core, the adapter without Qt, the
# C library and ewgl-run-native.  That is the build for a system without Qt,
# and for cross compiling.  The tests are not registered then: most of them
# are pairs, one with each runner.
option(EWGL_QT "Build the Qt adapter, the Qt Quick item and ewgl-run" ON)
if(EWGL_QT)
    find_package(Qt6 REQUIRED COMPONENTS Core Gui Network OpenGL Svg)
endif()

# V8 built by tools/build-v8.sh.
#   V8_VARIANT   a suffix of the build directories under out/: "-pc" (the
#                default) for out/mono-pc and out/shared-pc, V8 with pointer
#                compression; "" for out/mono and out/shared, without it
set(V8_ROOT "${CMAKE_CURRENT_LIST_DIR}/third_party/v8-build/v8" CACHE PATH "V8 source tree with out/mono-pc built")
set(V8_VARIANT "-pc" CACHE STRING "Suffix of the V8 build directories under out/")
set(v8_mono "${V8_ROOT}/out/mono${V8_VARIANT}")
set(v8_shared "${V8_ROOT}/out/shared${V8_VARIANT}")
if(NOT EXISTS "${v8_mono}/obj/libv8_monolith.a" AND NOT EXISTS "${v8_shared}/obj/libv8_monolith.a")
    message(FATAL_ERROR "V8 is not built at ${V8_ROOT} (out/mono${V8_VARIANT}, out/shared${V8_VARIANT}). Run tools/build-v8.sh, or set V8_VARIANT to the builds that exist.")
endif()
# What includes V8's headers must be compiled as V8 itself was.
foreach(dir IN ITEMS "${v8_mono}" "${v8_shared}")
    if(EXISTS "${dir}/args.gn")
        file(STRINGS "${dir}/args.gn" v8_compressed REGEX "^v8_enable_pointer_compression = true")
        if(v8_compressed)
            add_compile_definitions(V8_COMPRESS_POINTERS V8_31BIT_SMIS_ON_64BIT_ARCH)
            break()
        endif()
    endif()
endforeach()
if(EXISTS "${v8_mono}/icudtl.dat")
    set(v8_icu "${v8_mono}")
else()
    set(v8_icu "${v8_shared}")
endif()
add_library(v8 INTERFACE)
target_include_directories(v8 SYSTEM INTERFACE "${V8_ROOT}/include")
# The V8 objects need lld; GNU ld rejects them.
target_link_options(v8 INTERFACE -fuse-ld=lld -Wl,--gc-sections)
target_link_libraries(v8 INTERFACE "${v8_mono}/obj/libv8_monolith.a" pthread dl atomic)
if(EWGL_V8_LIBCXX)
    add_compile_options(
        "$<$<COMPILE_LANGUAGE:CXX>:-nostdinc++>"
        "$<$<COMPILE_LANGUAGE:CXX>:-isystem${V8_ROOT}/third_party/libc++/src/include>"
        "$<$<COMPILE_LANGUAGE:CXX>:-isystem${V8_ROOT}/third_party/libc++abi/src/include>"
        "$<$<COMPILE_LANGUAGE:CXX>:-isystem${V8_ROOT}/buildtools/third_party/libc++>")
    add_compile_definitions(
        "$<$<COMPILE_LANGUAGE:CXX>:_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_EXTENSIVE>"
        "$<$<COMPILE_LANGUAGE:CXX>:_LIBCPP_DISABLE_VISIBILITY_ANNOTATIONS>"
        "$<$<COMPILE_LANGUAGE:CXX>:_LIBCXXABI_DISABLE_VISIBILITY_ANNOTATIONS>"
        "$<$<COMPILE_LANGUAGE:CXX>:_LIBCPP_INSTRUMENTED_WITH_ASAN=0>")
    # No C++ library of the system; V8's is in its build directory.
    add_link_options(-nostdlib++)
endif()
# The same V8 built for use inside a shared library (v8_monolithic_for_shared_library,
# out/shared): what a plugin links.  The build for executables cannot be linked into one.
if(EXISTS "${v8_shared}/obj/libv8_monolith.a")
    add_library(v8-shared INTERFACE)
    target_include_directories(v8-shared SYSTEM INTERFACE "${V8_ROOT}/include")
    target_link_options(v8-shared INTERFACE -fuse-ld=lld -Wl,--gc-sections)
    target_link_libraries(v8-shared INTERFACE "${v8_shared}/obj/libv8_monolith.a" pthread dl atomic)
    if(EWGL_V8_LIBCXX)
        # V8's libc++, after everything that uses it (the runtime's own
        # objects and V8).  V8's build leaves the two as archives of their own.
        target_link_libraries(v8-shared INTERFACE
            "${v8_shared}/obj/buildtools/third_party/libc++/libc++.a"
            "${v8_shared}/obj/buildtools/third_party/libc++abi/libc++abi.a")
    endif()
endif()
# The libraries below go into executables and into plugins.
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# The parts of the runtime that are written in Rust: WebGPU (runtime/webgpu, on
# wgpu), Web Audio (runtime/webaudio) and the graphics of the adapter without
# Qt (runtime/platform/native/graphics: Canvas 2D, images).  Cargo builds them into the build directory as one static
# library (runtime/rust): a program can hold only one Rust static library.
#   EWGL_RUST_TARGET    the Rust target to build for, when cross compiling
#                       (for example aarch64-unknown-linux-gnu); empty: the host
#   EWGL_RUST_PROFILE   "release" (the default), or "quick": the same code
#                       without link-time optimization, which builds in about half the time
find_program(CARGO cargo REQUIRED)
set(EWGL_RUST_TARGET "" CACHE STRING "Rust target of the Rust library; empty for the host")
set(EWGL_RUST_PROFILE "release" CACHE STRING "Cargo profile of the Rust library: release or quick")
set(rust_dir "${CMAKE_CURRENT_LIST_DIR}/runtime/rust")
set(rust_cargo_dir "${CMAKE_CURRENT_BINARY_DIR}/cargo")
set(rust_target)
set(rust_out "${rust_cargo_dir}/${EWGL_RUST_PROFILE}")
if(EWGL_RUST_TARGET)
    set(rust_target --target ${EWGL_RUST_TARGET})
    set(rust_out "${rust_cargo_dir}/${EWGL_RUST_TARGET}/${EWGL_RUST_PROFILE}")
endif()
set(rust_lib "${rust_out}/libewgl_rust.a")
set(rust_crates ${rust_dir} ${CMAKE_CURRENT_LIST_DIR}/runtime/webgpu ${CMAKE_CURRENT_LIST_DIR}/runtime/webaudio
    ${CMAKE_CURRENT_LIST_DIR}/runtime/platform/native/graphics)
set(rust_sources ${rust_dir}/Cargo.lock)
foreach(crate ${rust_crates})
    file(GLOB sources CONFIGURE_DEPENDS "${crate}/src/*.rs")
    list(APPEND rust_sources ${sources} ${crate}/Cargo.toml)
endforeach()
# --target-dir: cargo must write nowhere else, whatever CARGO_TARGET_DIR says.
# --locked: the versions in Cargo.lock, as they were tested.
add_custom_command(
    OUTPUT ${rust_lib}
    COMMAND ${CARGO} build --profile ${EWGL_RUST_PROFILE} --locked --manifest-path ${rust_dir}/Cargo.toml --target-dir ${rust_cargo_dir} ${rust_target}
    DEPENDS ${rust_sources}
    COMMENT "Building the Rust library (cargo)"
    VERBATIM)
add_custom_target(ewgl-rust-build DEPENDS ${rust_lib})
add_library(ewgl-rust STATIC IMPORTED)
# The system libraries that the Rust standard library uses.
set_target_properties(ewgl-rust PROPERTIES IMPORTED_LOCATION ${rust_lib} INTERFACE_LINK_LIBRARIES "pthread;dl;m")
add_dependencies(ewgl-rust ewgl-rust-build)

# The runtime core: engine, Web APIs and the platform interfaces.  No Qt here.
# The JavaScript part of the Web API layer is compiled in as strings.
file(GLOB webapi_scripts CONFIGURE_DEPENDS runtime/webapi/js/*.js)
list(SORT webapi_scripts)
set(embedded_scripts "${CMAKE_CURRENT_BINARY_DIR}/embedded_scripts.cpp")
add_custom_command(
    OUTPUT ${embedded_scripts}
    COMMAND ${CMAKE_COMMAND} "-DSCRIPTS=${webapi_scripts}" -DOUTPUT=${embedded_scripts} -P ${CMAKE_CURRENT_LIST_DIR}/cmake/embed-scripts.cmake
    DEPENDS ${webapi_scripts} cmake/embed-scripts.cmake
    VERBATIM)

add_library(ewgl STATIC
    ${embedded_scripts}
    runtime/host.cpp
    runtime/platform/allocator.cpp
    runtime/platform/memorywatch.cpp
    runtime/engine/v8/engine_v8.cpp
    runtime/webapi/console.cpp
    runtime/webapi/frames.cpp
    runtime/webapi/fetch.cpp
    runtime/webapi/messaging.cpp
    runtime/webapi/modules.cpp
    runtime/webapi/objecturls.cpp
    runtime/webapi/globalscope.cpp
    runtime/webapi/input.cpp
    runtime/webapi/overlay.cpp
    runtime/webapi/page.cpp
    runtime/webapi/performance.cpp
    runtime/webapi/scripts.cpp
    runtime/webapi/textdecoder.cpp
    runtime/webapi/timers.cpp
    runtime/webapi/worker.cpp
    runtime/webgl/glqueue.cpp
    runtime/webgl/pixels.cpp
    runtime/webgl/webgl_v8.cpp
    runtime/webaudio/nullsink.cpp
)
# WebGPU and Web Audio can be left out: a system without a driver for wgpu or
# without sound (Zephyr, zephyr/runtime.cmake) builds the runtime without
# them.  A page then finds no navigator.gpu and no AudioContext.
option(EWGL_WEBGPU "WebGPU (navigator.gpu) in the runtime" ON)
option(EWGL_WEBAUDIO "Web Audio (AudioContext) in the runtime" ON)
if(EWGL_WEBGPU)
    target_sources(ewgl PRIVATE runtime/webgpu/webgpu.cpp)
    target_compile_definitions(ewgl PRIVATE EWGL_WEBGPU)
endif()
if(EWGL_WEBAUDIO)
    target_sources(ewgl PRIVATE runtime/webaudio/webaudio.cpp)
    target_compile_definitions(ewgl PRIVATE EWGL_WEBAUDIO)
endif()
# V8 is built without RTTI; these files use V8 classes directly.
set_source_files_properties(runtime/engine/v8/engine_v8.cpp runtime/webgl/webgl_v8.cpp PROPERTIES COMPILE_OPTIONS -fno-rtti)
target_include_directories(ewgl PUBLIC runtime)
target_compile_options(ewgl PRIVATE -Wall -Wextra -ffunction-sections -fdata-sections)
# Only the headers: what links the runtime chooses the V8 build (v8 or v8-shared).
target_include_directories(ewgl SYSTEM PRIVATE "${V8_ROOT}/include")
# WebGPU and Web Audio are in the Rust library.
target_link_libraries(ewgl PUBLIC ewgl-rust)
# With the headers of V8's own ICU the engine maps the ICU data instead of
# letting V8 read all of it (runtime/engine/v8/engine_v8.cpp).
set(v8_icu_headers "${V8_ROOT}/third_party/icu/source/common")
if(EXISTS "${v8_icu_headers}/unicode/udata.h")
    set_property(SOURCE runtime/engine/v8/engine_v8.cpp APPEND PROPERTY COMPILE_DEFINITIONS EWGL_ICU_HEADERS)
    set_property(SOURCE runtime/engine/v8/engine_v8.cpp APPEND PROPERTY INCLUDE_DIRECTORIES "${v8_icu_headers}")
endif()

if(EWGL_QT)
# The Qt implementation of the platform interfaces.
add_library(ewgl-qt STATIC
    runtime/platform/qt/qteventloop.cpp
    runtime/platform/qt/qthttpclient.cpp
    runtime/platform/qt/qtthreadfactory.cpp
)
target_compile_options(ewgl-qt PRIVATE -Wall -Wextra)
target_link_libraries(ewgl-qt PUBLIC ewgl Qt6::Core Qt6::Network)
endif()

# Sound on ALSA (runtime/platform/native/alsaaudio.h).  It needs neither
# ALSA's headers nor its library to build: the library is loaded when a page
# makes an AudioContext.  A library of its own because the Qt adapter uses it
# too, where Qt Multimedia is missing or too old.
add_library(ewgl-audio-alsa STATIC runtime/platform/native/alsaaudio.cpp)
target_compile_options(ewgl-audio-alsa PRIVATE -Wall -Wextra)
target_link_libraries(ewgl-audio-alsa PUBLIC ewgl PRIVATE dl)

if(EWGL_QT)
# Sound on QAudioSink of Qt Multimedia, from the version that asks a function
# for the frames on its audio thread (runtime/platform/qt/qtaudio.h).
# EWGL_QT_MULTIMEDIA=OFF builds the Qt adapter without it.
option(EWGL_QT_MULTIMEDIA "Play Web Audio through Qt Multimedia in the Qt adapter" ON)
if(EWGL_QT_MULTIMEDIA)
    find_package(Qt6 6.11 QUIET COMPONENTS Multimedia)
endif()
if(EWGL_QT_MULTIMEDIA AND Qt6Multimedia_FOUND)
    add_library(ewgl-qt-audio STATIC runtime/platform/qt/qtaudio.cpp)
    target_compile_options(ewgl-qt-audio PRIVATE -Wall -Wextra)
    target_link_libraries(ewgl-qt-audio PUBLIC ewgl-qt PRIVATE Qt6::Multimedia)
    target_compile_definitions(ewgl-qt-audio INTERFACE EWGL_QT_AUDIO)
else()
    add_library(ewgl-qt-audio INTERFACE)
    target_link_libraries(ewgl-qt-audio INTERFACE ewgl-audio-alsa)
endif()
endif()

# The platform interfaces without a UI toolkit: what the Slint and Flutter
# bindings use.  The C++ standard library only.
# EGL alone: CMake's OpenGL::EGL also links libOpenGL, which the adapter does
# not use and an embedded system may not have.
find_package(PkgConfig REQUIRED)
pkg_check_modules(egl IMPORTED_TARGET egl)
if(NOT egl_FOUND)
    # A sysroot without .pc files (V8's, cmake/toolchain-dist.cmake).
    find_path(egl_include EGL/egl.h REQUIRED)
    find_library(egl_library EGL REQUIRED)
    add_library(PkgConfig::egl UNKNOWN IMPORTED)
    set_target_properties(PkgConfig::egl PROPERTIES IMPORTED_LOCATION "${egl_library}" INTERFACE_INCLUDE_DIRECTORIES "${egl_include}")
endif()
# libcurl is loaded when a page first asks for something over HTTP
# (curlhttpclient.cpp) and is not linked.  Its header, where there is one,
# only checks the numbers that file has of it.
pkg_check_modules(curl libcurl)

add_library(ewgl-native STATIC
    runtime/platform/native/curlhttpclient.cpp
    runtime/platform/native/eglsurface.cpp
    runtime/platform/native/eglscenesurface.cpp
    runtime/platform/native/eglwindowsurface.cpp
    runtime/platform/native/environment.cpp
    runtime/platform/native/eventloop.cpp
    runtime/platform/native/nativegraphics.cpp
    runtime/platform/native/threadfactory.cpp
)
target_compile_options(ewgl-native PRIVATE -Wall -Wextra)
target_link_libraries(ewgl-native PUBLIC ewgl ewgl-audio-alsa PRIVATE PkgConfig::egl dl)
if(curl_FOUND)
    target_include_directories(ewgl-native SYSTEM PRIVATE ${curl_INCLUDE_DIRS})
endif()

# The C interface over the core and the adapter without Qt (runtime/capi/ewgl.h):
# what the bindings for Slint and Flutter are made of.
add_library(ewgl-c STATIC runtime/capi/ewgl.cpp)
target_compile_options(ewgl-c PRIVATE -Wall -Wextra)
target_include_directories(ewgl-c PUBLIC runtime)
target_link_libraries(ewgl-c PRIVATE ewgl-native)
# The same as one shared library with V8 inside, libembedded-webgl.so: what
# an application in Rust or Dart loads.  It exports the C interface only.
if(TARGET v8-shared)
    add_library(embedded-webgl SHARED runtime/capi/ewgl.cpp)
    target_compile_options(embedded-webgl PRIVATE -Wall -Wextra -fvisibility=hidden)
    target_include_directories(embedded-webgl PUBLIC runtime)
    target_link_libraries(embedded-webgl PRIVATE ewgl-native v8-shared)
    target_link_options(embedded-webgl PRIVATE -Wl,--version-script=${CMAKE_CURRENT_LIST_DIR}/runtime/capi/ewgl.map -Wl,--no-undefined)
    set_target_properties(embedded-webgl PROPERTIES LINK_DEPENDS ${CMAKE_CURRENT_LIST_DIR}/runtime/capi/ewgl.map)
    set_target_properties(embedded-webgl PROPERTIES SOVERSION 0)
    # V8's ICU data beside the library: where a view looks for it when the
    # application names no file (ewgl_view_options.icu_data_file).
    add_custom_command(TARGET embedded-webgl POST_BUILD
        COMMAND ${CMAKE_COMMAND} -E copy_if_different "${v8_icu}/icudtl.dat" "$<TARGET_FILE_DIR:embedded-webgl>/icudtl.dat")
endif()

if(EWGL_QT)
# The surface a map is drawn on, Canvas 2D and image decoding need the GUI part of Qt; the rest does not.
add_library(ewgl-qt-gui STATIC
    runtime/platform/qt/qtglsurface.cpp
    runtime/platform/qt/qtgraphics.cpp
    runtime/platform/qt/qtinput.cpp
    runtime/platform/qt/qtmapoverlay.cpp
)
target_compile_options(ewgl-qt-gui PRIVATE -Wall -Wextra)
target_link_libraries(ewgl-qt-gui PUBLIC ewgl-qt Qt6::Gui PRIVATE Qt6::OpenGL Qt6::Svg)

# Qt Quick: the item that shows a map in a scene.
find_package(Qt6 QUIET COMPONENTS Quick)
if(Qt6Quick_FOUND)
    find_package(Qt6 REQUIRED COMPONENTS Positioning)
    add_library(ewgl-quick STATIC
        runtime/quick/mapboxglmap.cpp
        runtime/quick/mapboxglmap.h
        runtime/quick/qtquicksurface.cpp
    )
    # The page behind the item; the item calls Q_INIT_RESOURCE(ewgl_quick).
    qt_add_resources(ewgl-quick "ewgl_quick" PREFIX "/ewgl/quick" BASE runtime/quick FILES runtime/quick/mapdriver.js)
    target_compile_options(ewgl-quick PRIVATE -Wall -Wextra)
    target_compile_definitions(ewgl-quick PRIVATE EWGL_DEFAULT_ICU_DATA="${v8_icu}/icudtl.dat")
    target_link_libraries(ewgl-quick PUBLIC ewgl-qt-gui Qt6::Quick Qt6::Positioning PRIVATE ewgl-qt-audio Qt6::OpenGL)
endif()

if(TARGET ewgl-quick)
    # A plain Qt Quick window with the item and a driving demo.
    # add_executable, not qt_add_executable: the latter scans the whole source
    # tree for QML imports, third_party included.
    add_executable(ewgl-quick-demo examples/quick/main.cpp)
    target_compile_definitions(ewgl-quick-demo PRIVATE MAPBOX_GL_JS_DEFAULT_DIR="${CMAKE_CURRENT_LIST_DIR}/third_party/mapbox-gl-js/npm/dist")
    qt_add_resources(ewgl-quick-demo "quick" PREFIX "/quick" BASE examples/quick FILES examples/quick/main.qml)
    qt_add_resources(ewgl-quick-demo "quick-common" PREFIX "/mapcommon" BASE examples/quick
        FILES examples/quick/NaviDemo.qml examples/quick/DemoStyle.js examples/quick/RoundDisplay.qml)
    target_link_libraries(ewgl-quick-demo PRIVATE ewgl-quick v8)
endif()

# What the item does in a scene, checked on the window.  It needs an access
# token and loads two maps on its account, so it is not a ctest test.
find_package(Qt6 QUIET COMPONENTS Test)
if(TARGET ewgl-quick AND Qt6Test_FOUND)
    add_executable(ewgl-quick-check tests/quick/main.cpp)
    target_compile_options(ewgl-quick-check PRIVATE -Wall -Wextra)
    target_compile_definitions(ewgl-quick-check PRIVATE MAPBOX_GL_JS_DEFAULT_DIR="${CMAKE_CURRENT_LIST_DIR}/third_party/mapbox-gl-js/npm/dist")
    target_link_libraries(ewgl-quick-check PRIVATE ewgl-quick v8 Qt6::Test)
endif()

add_executable(ewgl-run examples/run/main.cpp)
target_compile_definitions(ewgl-run PRIVATE EWGL_DEFAULT_ICU_DATA="${v8_icu}/icudtl.dat")
target_link_libraries(ewgl-run PRIVATE ewgl-qt-gui ewgl-qt-audio v8)
endif()

# The same runner on the platform adapter without Qt.
add_executable(ewgl-run-native examples/run-native/main.cpp)
target_compile_options(ewgl-run-native PRIVATE -Wall -Wextra)
target_compile_definitions(ewgl-run-native PRIVATE EWGL_DEFAULT_ICU_DATA="${v8_icu}/icudtl.dat")
target_link_libraries(ewgl-run-native PRIVATE ewgl-native v8 PkgConfig::egl)

# ewgl-run-native on YakoGL built for this machine (its Linux OSAL: the real
# GL core and shader compiler, GPU memory from malloc, nothing is rendered).
# What a board's GPU driver refuses of a page (a call, a shader) shows here
# before a board is needed.  The pictures are empty: only tests that do not
# read pixels pass.  YakoGL takes all calls on one thread: use --gl-window.
#   -DEWGL_YAKOGL_HOST_LIB=<libyakogl.a of YAKOGL_OSAL=linux, YAKOGL_REPORT_ES2=OFF>
set(EWGL_YAKOGL_HOST_LIB "" CACHE FILEPATH "libyakogl.a built with YAKOGL_OSAL=linux")
if(EWGL_YAKOGL_HOST_LIB)
    add_executable(ewgl-run-yakogl examples/run-native/main.cpp)
    target_compile_options(ewgl-run-yakogl PRIVATE -Wall -Wextra)
    target_compile_definitions(ewgl-run-yakogl PRIVATE EWGL_DEFAULT_ICU_DATA="${v8_icu}/icudtl.dat")
    # The whole archive first: its egl* functions are then the program's own,
    # before the system's libEGL that ewgl-native names.
    target_link_libraries(ewgl-run-yakogl PRIVATE -Wl,--whole-archive ${EWGL_YAKOGL_HOST_LIB} -Wl,--no-whole-archive
        ewgl-native v8 m pthread dl)
endif()

# The rule of the memory watch, without the runtime.
add_executable(ewgl-memory-levels-test tests/platform/memorylevels.cpp runtime/platform/memorywatch.cpp)
target_include_directories(ewgl-memory-levels-test PRIVATE runtime)
target_compile_options(ewgl-memory-levels-test PRIVATE -Wall -Wextra)
target_link_libraries(ewgl-memory-levels-test PRIVATE pthread)

# The C interface, used from a C program.
# WebGPU through the C interface.
add_executable(ewgl-capi-webgpu-test tests/capi/webgpu.c)
set_target_properties(ewgl-capi-webgpu-test PROPERTIES C_STANDARD 99 C_EXTENSIONS OFF)
target_compile_options(ewgl-capi-webgpu-test PRIVATE -Wall -Wextra -pedantic)
target_compile_definitions(ewgl-capi-webgpu-test PRIVATE _POSIX_C_SOURCE=200809L)
target_link_libraries(ewgl-capi-webgpu-test PRIVATE ewgl-c ewgl-native v8 pthread)
add_executable(ewgl-capi-test tests/capi/view.c)
set_target_properties(ewgl-capi-test PROPERTIES C_STANDARD 99 C_EXTENSIONS OFF)
target_compile_options(ewgl-capi-test PRIVATE -Wall -Wextra -pedantic)
target_compile_definitions(ewgl-capi-test PRIVATE _POSIX_C_SOURCE=200809L)
target_link_libraries(ewgl-capi-test PRIVATE ewgl-c ewgl-native v8 pthread)
# The same with a scene: the program's own EGL context shows the frames.
pkg_check_modules(glesv2 IMPORTED_TARGET glesv2)
if(glesv2_FOUND)
    add_executable(ewgl-capi-scene-test tests/capi/scene.c)
    set_target_properties(ewgl-capi-scene-test PROPERTIES C_STANDARD 99 C_EXTENSIONS OFF)
    target_compile_options(ewgl-capi-scene-test PRIVATE -Wall -Wextra -pedantic)
    target_compile_definitions(ewgl-capi-scene-test PRIVATE _POSIX_C_SOURCE=200809L)
    target_link_libraries(ewgl-capi-scene-test PRIVATE ewgl-c ewgl-native v8 pthread PkgConfig::egl PkgConfig::glesv2)
endif()
if(TARGET embedded-webgl)
    add_executable(ewgl-capi-test-shared tests/capi/view.c)
    set_target_properties(ewgl-capi-test-shared PROPERTIES C_STANDARD 99 C_EXTENSIONS OFF)
    target_compile_options(ewgl-capi-test-shared PRIVATE -Wall -Wextra -pedantic)
    target_compile_definitions(ewgl-capi-test-shared PRIVATE _POSIX_C_SOURCE=200809L)
    target_link_libraries(ewgl-capi-test-shared PRIVATE embedded-webgl pthread)
    add_executable(ewgl-capi-icu-test-shared tests/capi/icu.c)
    set_target_properties(ewgl-capi-icu-test-shared PROPERTIES C_STANDARD 99 C_EXTENSIONS OFF)
    target_compile_options(ewgl-capi-icu-test-shared PRIVATE -Wall -Wextra -pedantic)
    target_compile_definitions(ewgl-capi-icu-test-shared PRIVATE _POSIX_C_SOURCE=200809L)
    target_link_libraries(ewgl-capi-icu-test-shared PRIVATE embedded-webgl pthread)
    add_executable(ewgl-capi-webgpu-test-shared tests/capi/webgpu.c)
    set_target_properties(ewgl-capi-webgpu-test-shared PROPERTIES C_STANDARD 99 C_EXTENSIONS OFF)
    target_compile_options(ewgl-capi-webgpu-test-shared PRIVATE -Wall -Wextra -pedantic)
    target_compile_definitions(ewgl-capi-webgpu-test-shared PRIVATE _POSIX_C_SOURCE=200809L)
    target_link_libraries(ewgl-capi-webgpu-test-shared PRIVATE embedded-webgl pthread)
endif()

if(EWGL_QT)
# The reference the runtime is compared with: the same scripts in Qt WebEngine (tools/perf/).
find_package(Qt6 QUIET COMPONENTS WebEngineWidgets)
if(Qt6WebEngineWidgets_FOUND)
    add_executable(webengine-ref tools/webengine-ref/main.cpp)
    target_compile_definitions(webengine-ref PRIVATE WEBENGINE_REF_SHIM="${CMAKE_CURRENT_LIST_DIR}/tools/webengine-ref/shim.js"
        WEBENGINE_REF_MODULE_GLOBAL="${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/mapbox-module.js")
    target_link_libraries(webengine-ref PRIVATE Qt6::WebEngineWidgets)
endif()
endif()

if(NOT EWGL_QT)
    return()
endif()
enable_testing()
file(GLOB runtime_tests CONFIGURE_DEPENDS tests/runtime/*.js)
foreach(test ${runtime_tests})
    get_filename_component(name ${test} NAME_WE)
    # tests/runtime/data/<name>.js, when present, holds recorded reference data for the test.
    set(data ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/data/${name}.js)
    if(NOT EXISTS ${data})
        set(data)
    endif()
    # tests/runtime/<name>/map.json, when present, is the import map of the test's page.
    set(import_map)
    if(EXISTS ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/${name}/map.json)
        set(import_map --import-map ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/${name}/map.json)
    endif()
    add_test(NAME runtime.${name} COMMAND ewgl-run --wait ${import_map} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${data} ${test})
    # The same on the platform adapter without Qt (runtime/platform/native).
    add_test(NAME native.runtime.${name} COMMAND ewgl-run-native --wait ${import_map} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${data} ${test})
endforeach()
# Tests of the global scope of a worker.
file(GLOB worker_tests CONFIGURE_DEPENDS tests/runtime/worker/*.js)
foreach(test ${worker_tests})
    get_filename_component(name ${test} NAME_WE)
    add_test(NAME worker.${name} COMMAND ewgl-run --worker --wait ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${test})
    add_test(NAME native.worker.${name} COMMAND ewgl-run-native --worker --wait ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${test})
endforeach()
add_test(NAME platform.memory-levels COMMAND ewgl-memory-levels-test)
add_test(NAME capi.view COMMAND ewgl-capi-test ${v8_icu}/icudtl.dat ${CMAKE_CURRENT_LIST_DIR}/tests/page/order.html)
set_tests_properties(capi.view PROPERTIES SKIP_RETURN_CODE 77)
add_test(NAME capi.webgpu COMMAND ewgl-capi-webgpu-test ${v8_icu}/icudtl.dat)
set_tests_properties(capi.webgpu PROPERTIES SKIP_RETURN_CODE 77)
if(TARGET ewgl-capi-scene-test)
    add_test(NAME capi.scene COMMAND ewgl-capi-scene-test ${v8_icu}/icudtl.dat)
    # The frames of a page that draws with WebGPU reach the scene the same way.
    add_test(NAME capi.scene-webgpu COMMAND ewgl-capi-scene-test ${v8_icu}/icudtl.dat webgpu)
    set_tests_properties(capi.scene capi.scene-webgpu PROPERTIES SKIP_RETURN_CODE 77)
endif()
if(TARGET ewgl-capi-test-shared)
    # No file named: the data beside the library.
    add_test(NAME capi.icu-beside-library COMMAND ewgl-capi-icu-test-shared)
    set_tests_properties(capi.icu-beside-library PROPERTIES SKIP_RETURN_CODE 77)
    add_test(NAME capi.view-shared COMMAND ewgl-capi-test-shared ${v8_icu}/icudtl.dat ${CMAKE_CURRENT_LIST_DIR}/tests/page/order.html)
    add_test(NAME capi.webgpu-shared COMMAND ewgl-capi-webgpu-test-shared ${v8_icu}/icudtl.dat)
    set_tests_properties(capi.view-shared capi.webgpu-shared PROPERTIES SKIP_RETURN_CODE 77)
endif()
add_test(NAME worker.errors COMMAND ewgl-run --worker --wait ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/errors.js)
add_test(NAME native.worker.errors COMMAND ewgl-run-native --worker --wait ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/errors.js)
# Tests of Canvas 2D and images, in a window and in a worker.
file(GLOB canvas_tests CONFIGURE_DEPENDS tests/runtime/canvas/*.js)
foreach(test ${canvas_tests})
    get_filename_component(name ${test} NAME_WE)
    set(files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js ${test})
    add_test(NAME canvas.${name} COMMAND ewgl-run --wait --timeout 60000 ${files})
    add_test(NAME canvas.worker.${name} COMMAND ewgl-run --worker --wait --timeout 60000 ${files})
    # The same on the platform adapter without Qt (tiny-skia instead of QPainter).
    add_test(NAME native.canvas.${name} COMMAND ewgl-run-native --wait --timeout 60000 ${files})
    add_test(NAME native.canvas.worker.${name} COMMAND ewgl-run-native --worker --wait --timeout 60000 ${files})
endforeach()
# Rules of the Canvas standard that only the adapter without Qt keeps; the file says which and why.
set(files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/native/standard.js)
add_test(NAME native.canvas.standard COMMAND ewgl-run-native --wait --timeout 60000 ${files})
add_test(NAME native.canvas.worker.standard COMMAND ewgl-run-native --worker --wait --timeout 60000 ${files})
# Tests of WebGL on a real OpenGL ES context.  They need a display; without one ewgl-run exits with 77.
file(GLOB webgl_tests CONFIGURE_DEPENDS tests/runtime/webgl/*.js)
foreach(test ${webgl_tests})
    get_filename_component(name ${test} NAME_WE)
    add_test(NAME webgl.${name} COMMAND ewgl-run --wait --gl 300x150 --arg ${CMAKE_CURRENT_BINARY_DIR}/webgl-${name}.png
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js ${test})
    set_tests_properties(webgl.${name} PROPERTIES SKIP_RETURN_CODE 77)
    # The same on the platform adapter without Qt, on its EGL surface.
    add_test(NAME native.webgl.${name} COMMAND ewgl-run-native --wait --gl 300x150 --arg ${CMAKE_CURRENT_BINARY_DIR}/native-webgl-${name}.png
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js ${test})
    set_tests_properties(native.webgl.${name} PROPERTIES SKIP_RETURN_CODE 77)
    # And on the surface of a board without a window system (EglWindowSurface), on pbuffers.
    add_test(NAME native.window.webgl.${name} COMMAND ewgl-run-native --wait --gl-window 300x150 --arg ${CMAKE_CURRENT_BINARY_DIR}/native-window-webgl-${name}.png
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js ${test})
    set_tests_properties(native.window.webgl.${name} PROPERTIES SKIP_RETURN_CODE 77)
    # There the page draws into the windows itself; when it cannot, into a texture that is drawn into them.
    add_test(NAME native.window-texture.webgl.${name} COMMAND ewgl-run-native --wait --gl-window-texture 300x150 --arg ${CMAKE_CURRENT_BINARY_DIR}/native-window-texture-webgl-${name}.png
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js ${test})
    set_tests_properties(native.window-texture.webgl.${name} PROPERTIES SKIP_RETURN_CODE 77)
    # And as a part of a scene that is drawn on the page's thread (EglSceneSurface).
    add_test(NAME native.scene.webgl.${name} COMMAND ewgl-run-native --wait --gl-scene 300x150 --arg ${CMAKE_CURRENT_BINARY_DIR}/native-scene-webgl-${name}.png
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js ${test})
    set_tests_properties(native.scene.webgl.${name} PROPERTIES SKIP_RETURN_CODE 77)
endforeach()
# Tests of WebGPU (runtime/webgpu) on the graphics driver of the machine.
# They need no display.  The canvas tests are below, with a surface.
file(GLOB webgpu_tests CONFIGURE_DEPENDS tests/runtime/webgpu/*.js)
foreach(test ${webgpu_tests})
    get_filename_component(name ${test} NAME_WE)
    set(files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/canvas/data/images.js
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webgpu/lib/common.js ${test})
    add_test(NAME webgpu.${name} COMMAND ewgl-run --wait --timeout 60000 ${files})
    add_test(NAME native.webgpu.${name} COMMAND ewgl-run-native --wait --timeout 60000 ${files})
endforeach()
# Tests of Web Audio (runtime/webaudio, docs/webaudio.md).  They make no
# sound and need no sound card: nearly all render with an
# OfflineAudioContext, and "--audio null" gives an AudioContext a sink
# without a device.  "--audio-capture" keeps what that sink got, for the
# test of the context that plays (realtime.js).
file(GLOB webaudio_tests CONFIGURE_DEPENDS tests/runtime/webaudio/*.js)
foreach(test ${webaudio_tests})
    get_filename_component(name ${test} NAME_WE)
    set(files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webaudio/lib/common.js)
    if(EXISTS ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webaudio/data/${name}.js)
        list(APPEND files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webaudio/data/${name}.js)
    endif()
    add_test(NAME webaudio.${name} COMMAND ewgl-run --wait --timeout 120000 --audio null --audio-capture 2 ${files} ${test})
    add_test(NAME native.webaudio.${name} COMMAND ewgl-run-native --wait --timeout 120000 --audio null --audio-capture 2 ${files} ${test})
endforeach()
# A canvas with WebGPU, on a surface.  As the WebGL tests, they need a display for ewgl-run.
file(GLOB webgpu_canvas_tests CONFIGURE_DEPENDS tests/runtime/webgpu/canvas/*.js)
foreach(test ${webgpu_canvas_tests})
    get_filename_component(name ${test} NAME_WE)
    set(files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webgpu/lib/common.js ${test})
    add_test(NAME webgpu.canvas.${name} COMMAND ewgl-run --wait --timeout 60000 --gl 300x150 --arg ${CMAKE_CURRENT_BINARY_DIR}/webgpu-${name}.png ${files})
    add_test(NAME native.webgpu.canvas.${name} COMMAND ewgl-run-native --wait --timeout 60000 --gl 300x150
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-webgpu-${name}.png ${files})
    set_tests_properties(webgpu.canvas.${name} native.webgpu.canvas.${name} PROPERTIES SKIP_RETURN_CODE 77)
endforeach()
# Pages loaded from their HTML document (--page): tests/page/<name>.html is
# loaded, and then tests/page/<name>.js checks what the page did.  Each page is
# loaded from its file here, and from a web server below.
file(GLOB page_tests CONFIGURE_DEPENDS tests/page/*.html)
set(page_names)
foreach(page ${page_tests})
    get_filename_component(name ${page} NAME_WE)
    list(APPEND page_names ${name})
    set(check ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/page/${name}.js)
    add_test(NAME page.${name} COMMAND ewgl-run --wait --page ${page} ${check})
    add_test(NAME native.page.${name} COMMAND ewgl-run-native --wait --page ${page} ${check})
endforeach()
# tests/page/missing.html has scripts that do not arrive: the runner tells of
# each and ends with 1, after the checks of the page have passed.
set(page_missing_expected "Failed to load the script.*4/4 passed")
set_tests_properties(page.missing native.page.missing PROPERTIES PASS_REGULAR_EXPRESSION "${page_missing_expected}")
# A document that cannot be read: the runner says so and ends with 1.
add_test(NAME page.no-document COMMAND ewgl-run --wait --page ${CMAKE_CURRENT_LIST_DIR}/tests/page/no-such-page.html ${CMAKE_CURRENT_LIST_DIR}/tests/page/never.js)
add_test(NAME native.page.no-document COMMAND ewgl-run-native --wait --page ${CMAKE_CURRENT_LIST_DIR}/tests/page/no-such-page.html
    ${CMAKE_CURRENT_LIST_DIR}/tests/page/never.js)
set_tests_properties(page.no-document native.page.no-document PROPERTIES
    PASS_REGULAR_EXPRESSION "Failed to load the page file://[^\n]*no-such-page.html" FAIL_REGULAR_EXPRESSION "ran after a page that did not load")

# Map data that comes with the device (runtime/platform/native/localdata.h):
# a block packed from tests/runtime/localdata/files, read with --local-data.
find_package(Python3 COMPONENTS Interpreter)
if(Python3_FOUND)
    add_test(NAME localdata.pack COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_LIST_DIR}/zephyr/map-quick/tools/mkpack.py
        ${CMAKE_CURRENT_BINARY_DIR}/localdata-test.pack ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/localdata/files)
    set_tests_properties(localdata.pack PROPERTIES FIXTURES_SETUP localdata)
    add_test(NAME localdata.fetch COMMAND ewgl-run --wait --timeout 60000 --local-data ${CMAKE_CURRENT_BINARY_DIR}/localdata-test.pack
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/localdata/fetch.js)
    set_tests_properties(localdata.fetch PROPERTIES FIXTURES_REQUIRED localdata)
endif()
# Tests that need an HTTP server: tests/runtime/http/run.mjs starts one and then ewgl-run.
find_program(NODE node)
if(NODE)
    add_test(NAME http.fetch COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run> --wait --timeout 60000
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/fetch.js)
    add_test(NAME http.cache COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run> --wait --timeout 60000
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/cache.js)
    add_test(NAME http.modules COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run> --wait --timeout 60000
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/modules.js)
    # The same with the HTTP client on libcurl.  It stores no responses: no cache test.
    foreach(name fetch modules)
        add_test(NAME native.http.${name} COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run-native> --wait --timeout 60000
            ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/${name}.js)
    endforeach()
    # The pages of tests/page from a web server ("{base}" is its address), and
    # tests/page/http/<name>.js for what only a server can do: the test names its page in its first line.
    set(run_page ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs)
    set(harness ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js)
    foreach(name ${page_names})
        set(arguments --wait --timeout 60000 --page {base}/pages/${name}.html ${harness} ${CMAKE_CURRENT_LIST_DIR}/tests/page/${name}.js)
        add_test(NAME http.page.${name} COMMAND ${run_page} $<TARGET_FILE:ewgl-run> ${arguments})
        add_test(NAME native.http.page.${name} COMMAND ${run_page} $<TARGET_FILE:ewgl-run-native> ${arguments})
    endforeach()
    set_tests_properties(http.page.missing native.http.page.missing PROPERTIES PASS_REGULAR_EXPRESSION "${page_missing_expected}")
    file(GLOB page_http_tests CONFIGURE_DEPENDS tests/page/http/*.js)
    foreach(test ${page_http_tests})
        get_filename_component(name ${test} NAME_WE)
        file(STRINGS ${test} first_line LIMIT_COUNT 1)
        if(NOT first_line MATCHES "^// page: (.+)$")
            message(FATAL_ERROR "${test} must begin with \"// page: ADDRESS\"")
        endif()
        set(arguments --wait --timeout 60000 --page {base}${CMAKE_MATCH_1} ${harness} ${test})
        add_test(NAME http.page.${name} COMMAND ${run_page} $<TARGET_FILE:ewgl-run> ${arguments})
        add_test(NAME native.http.page.${name} COMMAND ${run_page} $<TARGET_FILE:ewgl-run-native> ${arguments})
    endforeach()
    # The server answers 404 for the document: nothing is loaded.
    set_tests_properties(http.page.status native.http.page.status PROPERTIES
        PASS_REGULAR_EXPRESSION "Failed to load the page http://[^\n]*: HTTP status 404" FAIL_REGULAR_EXPRESSION "ran after a page that did not load")
endif()
set(MAPBOX_GL_JS "${CMAKE_CURRENT_LIST_DIR}/third_party/mapbox-gl-js/npm/dist")
if(EXISTS "${MAPBOX_GL_JS}/mapbox-gl.js")
    foreach(bundle mapbox-gl mapbox-gl-csp mapbox-gl-csp-worker mapbox-gl-dev)
        add_test(NAME bundle.${bundle} COMMAND ewgl-run ${MAPBOX_GL_JS}/${bundle}.js)
    endforeach()
    # Tests that run the unmodified bundle.
    set(lib ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib)
    file(GLOB mapbox_tests CONFIGURE_DEPENDS tests/runtime/mapbox/*.js)
    foreach(test ${mapbox_tests})
        get_filename_component(name ${test} NAME_WE)
        add_test(NAME mapbox.${name} COMMAND ewgl-run --wait --timeout 60000 ${lib}/harness.js ${lib}/null-gl.js ${MAPBOX_GL_JS}/mapbox-gl.js ${test})
    endforeach()
    # The bundle drawing on a real OpenGL ES context.
    file(GLOB render_tests CONFIGURE_DEPENDS tests/runtime/render/*.js)
    foreach(test ${render_tests})
        get_filename_component(name ${test} NAME_WE)
        add_test(NAME render.${name} COMMAND ewgl-run --wait --timeout 60000 --gl 256x256 ${lib}/harness.js ${MAPBOX_GL_JS}/mapbox-gl.js ${test})
        set_tests_properties(render.${name} PROPERTIES SKIP_RETURN_CODE 77)
    endforeach()
    add_test(NAME worker.bundle COMMAND ewgl-run --worker ${MAPBOX_GL_JS}/mapbox-gl-csp-worker.js)
    if(NODE)
        add_test(NAME http.style-url COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run> --wait --timeout 60000
            ${lib}/harness.js ${lib}/null-gl.js ${MAPBOX_GL_JS}/mapbox-gl.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/style-url.js)
    endif()
    add_test(NAME bundle.version COMMAND ewgl-run ${MAPBOX_GL_JS}/mapbox-gl.js -e "mapboxgl.version")
    set_tests_properties(bundle.version PROPERTIES PASS_REGULAR_EXPRESSION "^3\\.35\\.0")
    # The ES module build of the same release: several files that import each
    # other, parts that are loaded when a style needs them, a module worker.
    if(EXISTS "${MAPBOX_GL_JS}/esm/mapbox-gl.js")
        set(module --import mapboxglModule=${MAPBOX_GL_JS}/esm/mapbox-gl.js ${lib}/mapbox-module.js)
        add_test(NAME module.version COMMAND ewgl-run ${module} -e "mapboxgl.version")
        set_tests_properties(module.version PROPERTIES PASS_REGULAR_EXPRESSION "3\\.35\\.0")
        foreach(test ${render_tests})
            get_filename_component(name ${test} NAME_WE)
            add_test(NAME module.render.${name} COMMAND ewgl-run --wait --timeout 60000 --gl 256x256 --css ${MAPBOX_GL_JS}/mapbox-gl.css ${lib}/harness.js ${module} ${test})
            set_tests_properties(module.render.${name} PROPERTIES SKIP_RETURN_CODE 77)
        endforeach()
    endif()
endif()

# three.js (tools/fetch-three.sh): the unmodified library and its addons,
# drawing on a real OpenGL ES context.  Each test saves its last frame beside
# the build and ends with 0 when nothing threw.
set(THREE_JS "${CMAKE_CURRENT_LIST_DIR}/third_party/three/npm")
if(EXISTS "${THREE_JS}/build/three.module.js")
    set(three ${CMAKE_CURRENT_LIST_DIR}/tests/three)
    # The library as a global, from a classic script.
    add_test(NAME three.scene COMMAND ewgl-run --wait --timeout 60000 --gl 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/three-scene.png ${three}/scene.js)
    # The renderer on the WebGL stand-in: no GPU and no display (also what zephyr/three-hello runs).
    set(null_gl_files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/null-gl.js ${three}/null-gl.js)
    add_test(NAME three.null-gl COMMAND ewgl-run --wait --timeout 60000 --import THREE=${THREE_JS}/build/three.module.js ${null_gl_files})
    add_test(NAME native.three.null-gl COMMAND ewgl-run-native --wait --timeout 60000 --import THREE=${THREE_JS}/build/three.module.js ${null_gl_files})
    # The library and its addons by their bare names, through the import map.
    add_test(NAME three.addons COMMAND ewgl-run --wait --timeout 60000 --gl 800x600 --import-map ${three}/map.json
        --arg ${CMAKE_CURRENT_BINARY_DIR}/three-addons.png --import =${three}/addons.mjs)
    # What three.js draws through WebGL extensions (multi-draw, compressed textures), read back and checked.
    add_test(NAME three.extensions COMMAND ewgl-run --wait --timeout 60000 --gl 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/three-extensions.png ${three}/extensions.js)
    # Text on a 2D canvas as a CanvasTexture, and a PNG file through TextureLoader, read back and checked.
    add_test(NAME three.canvas-texture COMMAND ewgl-run --wait --timeout 60000 --gl 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/three-canvas-texture.png ${three}/canvas-texture.js)
    # Without Qt.
    add_test(NAME native.three.scene COMMAND ewgl-run-native --wait --timeout 60000 --gl 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-three-scene.png ${three}/scene.js)
    add_test(NAME native.window.three.scene COMMAND ewgl-run-native --wait --timeout 60000 --gl-window 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-window-three-scene.png ${three}/scene.js)
    add_test(NAME native.window-texture.three.scene COMMAND ewgl-run-native --wait --timeout 60000 --gl-window-texture 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-window-texture-three-scene.png ${three}/scene.js)
    add_test(NAME native.scene.three.scene COMMAND ewgl-run-native --wait --timeout 60000 --gl-scene 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-scene-three-scene.png ${three}/scene.js)
    add_test(NAME native.three.extensions COMMAND ewgl-run-native --wait --timeout 60000 --gl 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-three-extensions.png ${three}/extensions.js)
    add_test(NAME native.three.addons COMMAND ewgl-run-native --wait --timeout 60000 --gl 800x600 --import-map ${three}/map.json
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-three-addons.png --import =${three}/addons.mjs)
    add_test(NAME native.three.canvas-texture COMMAND ewgl-run-native --wait --timeout 60000 --gl 800x600 --import THREE=${THREE_JS}/build/three.module.js
        --arg ${CMAKE_CURRENT_BINARY_DIR}/native-three-canvas-texture.png ${three}/canvas-texture.js)
    # The audio classes of three.js on an OfflineAudioContext of the runtime, checked as numbers.
    set(audio_files ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webaudio/lib/common.js ${three}/audio.js)
    add_test(NAME three.audio COMMAND ewgl-run --wait --timeout 60000 --audio null --import THREE=${THREE_JS}/build/three.module.js ${audio_files})
    add_test(NAME native.three.audio COMMAND ewgl-run-native --wait --timeout 60000 --audio null --import THREE=${THREE_JS}/build/three.module.js ${audio_files})
    # The WebGPURenderer of three.js on the WebGPU of the runtime (tests/three/webgpu.mjs).
    # Each scene is drawn by the WebGPU backend and by the WebGL 2 backend, and the frames are compared.
    foreach(scene lit textures post instancing compute)
        foreach(runner "" native)
            set(prefix "")
            set(program ewgl-run)
            if(runner)
                set(prefix "native.")
                set(program ewgl-run-native)
            endif()
            add_test(NAME ${prefix}three.webgpu.${scene} COMMAND ${program} --wait --timeout 120000 --gl 400x300 --import-map ${three}/webgpu-map.json
                --arg ${scene} --arg ${CMAKE_CURRENT_BINARY_DIR}/${prefix}three-webgpu-${scene}.png
                --arg ${CMAKE_CURRENT_BINARY_DIR}/${prefix}three-webgpu-${scene}-webgl.png --import =${three}/webgpu.mjs)
            set_tests_properties(${prefix}three.webgpu.${scene} PROPERTIES SKIP_RETURN_CODE 77)
        endforeach()
    endforeach()
    set_tests_properties(three.scene three.addons three.extensions three.canvas-texture
        native.three.scene native.window.three.scene native.three.addons native.three.extensions native.three.canvas-texture
        PROPERTIES SKIP_RETURN_CODE 77)
endif()

# MapLibre GL JS from 6.0 on, which is ES modules only (tools/fetch-maplibre.sh).
set(MAPLIBRE_GL_JS_6 "${CMAKE_CURRENT_LIST_DIR}/third_party/maplibre-gl-js/npm6/dist")
if(EXISTS "${MAPLIBRE_GL_JS_6}/maplibre-gl.mjs")
    add_test(NAME module.maplibre-version COMMAND ewgl-run --import maplibregl=${MAPLIBRE_GL_JS_6}/maplibre-gl.mjs -e "maplibregl.getVersion()")
    set_tests_properties(module.maplibre-version PROPERTIES PASS_REGULAR_EXPRESSION "6\\.")
    if(NODE)
        file(GLOB maplibre_tests CONFIGURE_DEPENDS tests/runtime/maplibre/*.js)
        foreach(test ${maplibre_tests})
            get_filename_component(name ${test} NAME_WE)
            # From a file it has to be told where its worker is.
            add_test(NAME module.maplibre.${name} COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run> --wait --timeout 120000
                --gl 512x384 ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js --import maplibregl=${MAPLIBRE_GL_JS_6}/maplibre-gl.mjs
                ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/maplibre-module.js ${test})
            set_tests_properties(module.maplibre.${name} PROPERTIES SKIP_RETURN_CODE 77)
        endforeach()
    endif()
endif()

# MapLibre GL JS (tools/fetch-maplibre.sh), for maps that use no Mapbox service.
set(MAPLIBRE_GL_JS "${CMAKE_CURRENT_LIST_DIR}/third_party/maplibre-gl-js/npm/dist")
if(EXISTS "${MAPLIBRE_GL_JS}/maplibre-gl.js")
    foreach(bundle maplibre-gl maplibre-gl-csp maplibre-gl-dev)
        add_test(NAME bundle.${bundle} COMMAND ewgl-run ${MAPLIBRE_GL_JS}/${bundle}.js)
    endforeach()
    add_test(NAME worker.maplibre-bundle COMMAND ewgl-run --worker ${MAPLIBRE_GL_JS}/maplibre-gl-csp-worker.js)
    add_test(NAME bundle.maplibre-version COMMAND ewgl-run ${MAPLIBRE_GL_JS}/maplibre-gl.js -e "maplibregl.getVersion()")
    set_tests_properties(bundle.maplibre-version PROPERTIES PASS_REGULAR_EXPRESSION "^5\\.")
    # The bundle drawing on a real OpenGL ES context, with tiles from a local server.
    if(NODE)
        file(GLOB maplibre_tests CONFIGURE_DEPENDS tests/runtime/maplibre/*.js)
        foreach(test ${maplibre_tests})
            get_filename_component(name ${test} NAME_WE)
            add_test(NAME maplibre.${name} COMMAND ${NODE} ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/http/run.mjs $<TARGET_FILE:ewgl-run> --wait --timeout 120000
                --gl 512x384 ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${MAPLIBRE_GL_JS}/maplibre-gl.js ${test})
            set_tests_properties(maplibre.${name} PROPERTIES SKIP_RETURN_CODE 77)
        endforeach()
    endif()
endif()

# The tests keep nothing between runs and share nothing with each other or
# with the user's maps: no compiled scripts and no HTTP responses on disk.
# And no test is heard: EWGL_AUDIO=null keeps every program from opening an
# audio device, whatever page it runs (docs/webaudio.md).
get_property(all_tests DIRECTORY PROPERTY TESTS)
set_tests_properties(${all_tests} PROPERTIES ENVIRONMENT "EWGL_CODE_CACHE=off;EWGL_HTTP_CACHE=off;EWGL_AUDIO=null")
# A call the GL thread refuses loses the context (docs/glthread.md, 2.4): the
# GL thread acts as if the driver refused every bufferData of 4099 bytes.
foreach(runner ewgl-run ewgl-run-native)
    set(prefix "")
    if(runner STREQUAL "ewgl-run-native")
        set(prefix "native.")
    endif()
    add_test(NAME ${prefix}webgl.refused COMMAND ${runner} --wait --gl 300x150
        ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/lib/harness.js ${CMAKE_CURRENT_LIST_DIR}/tests/runtime/webgl-refused/refused.js)
    set_tests_properties(${prefix}webgl.refused PROPERTIES SKIP_RETURN_CODE 77
        ENVIRONMENT "EWGL_CODE_CACHE=off;EWGL_HTTP_CACHE=off;EWGL_AUDIO=null;EWGL_GLQUEUE_REFUSE_BUFFER=4099")
endforeach()
# But for the test of the store itself, where a response may be kept for four seconds.
if(TEST http.cache)
    set_tests_properties(http.cache PROPERTIES ENVIRONMENT "EWGL_CODE_CACHE=off;EWGL_HTTP_CACHE=${CMAKE_CURRENT_BINARY_DIR}/http-cache-test;EWGL_HTTP_CACHE_DAYS=0.0000463;EWGL_AUDIO=null")
endif()

# The Rust crate and its Slint example (bindings/rust): three.js in a Slint
# window, with input.  It opens a window, so it runs only when ctest runs
# inside tools/run-headless.sh, and is skipped otherwise.
if(TARGET embedded-webgl AND EXISTS "${THREE_JS}/build/three.module.js")
    add_test(NAME slint.three COMMAND ${CMAKE_CURRENT_LIST_DIR}/tools/test-slint.sh ${CMAKE_CURRENT_BINARY_DIR} ${THREE_JS}
        ${CMAKE_CURRENT_BINARY_DIR}/slint-three.png)
    set_tests_properties(slint.three PROPERTIES SKIP_RETURN_CODE 77 TIMEOUT 1200 ENVIRONMENT "EWGL_AUDIO=null")
endif()

# The Flutter binding (bindings/flutter): its example's integration test, in
# a real window.  Like slint.three it runs only inside tools/run-headless.sh;
# it is also skipped where Flutter is not installed.
if(TARGET embedded-webgl AND EXISTS "${THREE_JS}/build/three.module.js")
    add_test(NAME flutter.three COMMAND ${CMAKE_CURRENT_LIST_DIR}/tools/test-flutter.sh ${CMAKE_CURRENT_BINARY_DIR} ${THREE_JS}
        ${CMAKE_CURRENT_BINARY_DIR}/flutter-three.png)
    set_tests_properties(flutter.three PROPERTIES SKIP_RETURN_CODE 77 TIMEOUT 1200 ENVIRONMENT "EWGL_AUDIO=null")
endif()

# A build without WebGPU or Web Audio (EWGL_WEBGPU, EWGL_WEBAUDIO) does not
# run the tests of what it leaves out: ctest shows them as disabled.
get_property(all_tests DIRECTORY PROPERTY TESTS)
foreach(test ${all_tests})
    if((NOT EWGL_WEBGPU AND test MATCHES "webgpu") OR (NOT EWGL_WEBAUDIO AND test MATCHES "audio"))
        set_tests_properties(${test} PROPERTIES DISABLED TRUE)
    endif()
endforeach()
