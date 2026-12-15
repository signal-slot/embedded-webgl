# three.js and a script that uses it, as bytes in the image of a Zephyr
# application.  Included after runtime.cmake.
#
#   ewgl_three_pack(<scene.js>)
#
# The application finds them as ewgl_three_pack and ewgl_scene (three-pack.S).

set(THREE_JS_DIR "${REPO}/third_party/three/npm/build" CACHE PATH "The directory of three.module.js")

function(ewgl_three_pack scene)
  # three.js is two ES modules, and a module is loaded by its address.  There
  # is no file system: the two files go into a block of local data
  # (runtime/platform/native/localdata.h), which answers the requests for them.
  find_package(Python3 REQUIRED COMPONENTS Interpreter)
  set(three_files "${CMAKE_CURRENT_BINARY_DIR}/three-files")
  set(three_pack "${CMAKE_CURRENT_BINARY_DIR}/three.pack")
  add_custom_command(
    OUTPUT "${three_pack}"
    COMMAND ${CMAKE_COMMAND} -E rm -rf "${three_files}"
    COMMAND ${CMAKE_COMMAND} -E make_directory "${three_files}"
    COMMAND ${CMAKE_COMMAND} -E copy "${THREE_JS_DIR}/three.module.js" "${THREE_JS_DIR}/three.core.js" "${three_files}"
    COMMAND ${Python3_EXECUTABLE} "${REPO}/zephyr/map-quick/tools/mkpack.py" "${three_pack}" "${three_files}"
    DEPENDS "${THREE_JS_DIR}/three.module.js" "${THREE_JS_DIR}/three.core.js" "${REPO}/zephyr/map-quick/tools/mkpack.py"
    VERBATIM)

  # The script and the block, as bytes in the image.
  set(embedded_files
    SCENE_JS "${scene}"
    THREE_PACK "${three_pack}")
  while(embedded_files)
    list(POP_FRONT embedded_files name path)
    set_property(SOURCE "${REPO}/zephyr/three-pack.S" APPEND PROPERTY OBJECT_DEPENDS "${path}")
    set_property(SOURCE "${REPO}/zephyr/three-pack.S" APPEND PROPERTY COMPILE_DEFINITIONS "${name}=\"${path}\"")
  endwhile()

  target_sources(app PRIVATE "${REPO}/zephyr/three-pack.S")
endfunction()
