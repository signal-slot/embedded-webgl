# The Linux part of the Flutter plugin embedded_webgl.
#
# It needs libembedded-webgl.so, which the CMake build at the top of the
# repository makes.  EWGL_LIB_DIR (a CMake variable or an environment
# variable) names the directory that has it; without it, ../../../build.
# The library and V8's ICU data go into the application's bundle.
cmake_minimum_required(VERSION 3.10)

set(PROJECT_NAME "embedded_webgl")
project(${PROJECT_NAME} LANGUAGES CXX)

set(PLUGIN_NAME "embedded_webgl_plugin")
# An application reaches the plugin through a symbolic link: the repository
# is found from where this file really is.
get_filename_component(ewgl_plugin_directory "${CMAKE_CURRENT_LIST_FILE}" REALPATH)
get_filename_component(ewgl_plugin_directory "${ewgl_plugin_directory}" DIRECTORY)
get_filename_component(ewgl_repository "${ewgl_plugin_directory}/../../.." ABSOLUTE)
if(NOT EWGL_LIB_DIR)
  if(DEFINED ENV{EWGL_LIB_DIR})
    set(EWGL_LIB_DIR "$ENV{EWGL_LIB_DIR}")
  else()
    set(EWGL_LIB_DIR "${ewgl_repository}/build")
  endif()
endif()
set(ewgl_library "${EWGL_LIB_DIR}/libembedded-webgl.so.0")
if(NOT EXISTS "${ewgl_library}")
  message(FATAL_ERROR "embedded_webgl: ${ewgl_library} does not exist. Build the repository with CMake first, or set EWGL_LIB_DIR.")
endif()
# V8's ICU data, of the V8 build that is in the library.  EWGL_ICU_DATA names another file.
if(NOT EWGL_ICU_DATA)
  if(DEFINED ENV{EWGL_ICU_DATA})
    set(EWGL_ICU_DATA "$ENV{EWGL_ICU_DATA}")
  else()
    set(EWGL_ICU_DATA "${ewgl_repository}/third_party/v8-build/v8/out/shared-pc/icudtl.dat")
  endif()
endif()

add_library(${PLUGIN_NAME} SHARED "embedded_webgl_plugin.cc")
apply_standard_settings(${PLUGIN_NAME})
set_target_properties(${PLUGIN_NAME} PROPERTIES
  CXX_VISIBILITY_PRESET hidden
  # libembedded-webgl.so.0 is beside the plugin in the bundle.
  BUILD_RPATH "$ORIGIN"
  INSTALL_RPATH "$ORIGIN")
target_compile_definitions(${PLUGIN_NAME} PRIVATE FLUTTER_PLUGIN_IMPL)
target_include_directories(${PLUGIN_NAME} INTERFACE "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_include_directories(${PLUGIN_NAME} PRIVATE "${ewgl_repository}/runtime")
find_package(PkgConfig REQUIRED)
pkg_check_modules(EPOXY REQUIRED IMPORTED_TARGET epoxy)
target_link_libraries(${PLUGIN_NAME} PRIVATE flutter PkgConfig::GTK PkgConfig::EPOXY "${ewgl_library}" ${CMAKE_DL_LIBS})

# What goes into the bundle's lib/ beside the plugin.  The ICU data is no
# library, but this is the one list of files a plugin can add to a bundle;
# the plugin looks for it beside itself under this name.
set(ewgl_bundled "${ewgl_library}")
if(EXISTS "${EWGL_ICU_DATA}")
  set(ewgl_icu_copy "${CMAKE_CURRENT_BINARY_DIR}/ewgl_icudtl.dat")
  configure_file("${EWGL_ICU_DATA}" "${ewgl_icu_copy}" COPYONLY)
  list(APPEND ewgl_bundled "${ewgl_icu_copy}")
else()
  message(WARNING "embedded_webgl: no ICU data at ${EWGL_ICU_DATA}: Intl will know only the root locale.")
endif()
set(embedded_webgl_bundled_libraries ${ewgl_bundled} PARENT_SCOPE)
