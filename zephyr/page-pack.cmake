# A page for a Zephyr application: its script, and the library it uses, as
# bytes in the image.  Included after runtime.cmake.
#
#   ewgl_page_pack(<page.js> LIBRARY <three|mapbox> [FILES <file>...])
#
# The library is an ES module, and a module is loaded by its address.  There
# is no file system: the library's files and FILES go into a block of local
# data (runtime/platform/native/localdata.h), which answers the requests for
# them at LocalData::urlPrefix + the file's name.
#
# The application finds the page and the block as ewgl_page and ewgl_page_pack
# (page-pack.S).  It imports EWGL_PAGE_MODULE and sets its namespace as the
# global EWGL_PAGE_GLOBAL before it runs the page.  EWGL_PAGE_NAME is the
# library's name for people:
#   three   three.js (three.module.js) as THREE
#   mapbox  the module build of Mapbox GL JS (esm/mapbox-gl.js under
#           MAPBOX_GL_JS_DIR, runtime.cmake) as mapboxgl

set(THREE_JS_DIR "${REPO}/third_party/three/npm/build" CACHE PATH "The directory of three.module.js")

function(ewgl_page_pack page)
  cmake_parse_arguments(PARSE_ARGV 1 arg "" "LIBRARY" "FILES")
  if(arg_LIBRARY STREQUAL "three")
    set(library_files "${THREE_JS_DIR}/three.module.js" "${THREE_JS_DIR}/three.core.js")
    set(module three.module.js)
    set(global THREE)
    set(library_name three.js)
  elseif(arg_LIBRARY STREQUAL "mapbox")
    # The module build is 17 files that import each other; its source maps
    # and type declarations are not needed.
    file(GLOB library_files LIST_DIRECTORIES false "${MAPBOX_GL_JS_DIR}/esm/*.js")
    if(NOT library_files)
      message(FATAL_ERROR "ewgl_page_pack: no Mapbox GL JS module build in ${MAPBOX_GL_JS_DIR}/esm")
    endif()
    set(module mapbox-gl.js)
    set(global mapboxgl)
    set(library_name "Mapbox GL JS")
  else()
    message(FATAL_ERROR "ewgl_page_pack: LIBRARY is three or mapbox, not '${arg_LIBRARY}'")
  endif()

  find_package(Python3 REQUIRED COMPONENTS Interpreter)
  set(files_dir "${CMAKE_CURRENT_BINARY_DIR}/page-files")
  set(pack "${CMAKE_CURRENT_BINARY_DIR}/page.pack")
  add_custom_command(
    OUTPUT "${pack}"
    COMMAND ${CMAKE_COMMAND} -E rm -rf "${files_dir}"
    COMMAND ${CMAKE_COMMAND} -E make_directory "${files_dir}"
    COMMAND ${CMAKE_COMMAND} -E copy ${library_files} ${arg_FILES} "${files_dir}"
    COMMAND ${Python3_EXECUTABLE} "${REPO}/zephyr/map-quick/tools/mkpack.py" "${pack}" "${files_dir}"
    DEPENDS ${library_files} ${arg_FILES} "${REPO}/zephyr/map-quick/tools/mkpack.py"
    VERBATIM)

  # The page and the block, as bytes in the image.
  set(embedded_files
    PAGE_JS "${page}"
    PAGE_PACK "${pack}")
  while(embedded_files)
    list(POP_FRONT embedded_files name path)
    set_property(SOURCE "${REPO}/zephyr/page-pack.S" APPEND PROPERTY OBJECT_DEPENDS "${path}")
    set_property(SOURCE "${REPO}/zephyr/page-pack.S" APPEND PROPERTY COMPILE_DEFINITIONS "${name}=\"${path}\"")
  endwhile()

  target_sources(app PRIVATE "${REPO}/zephyr/page-pack.S")
  target_compile_definitions(app PRIVATE "EWGL_PAGE_MODULE=\"${module}\"" "EWGL_PAGE_GLOBAL=\"${global}\"" "EWGL_PAGE_NAME=\"${library_name}\"")
endfunction()
