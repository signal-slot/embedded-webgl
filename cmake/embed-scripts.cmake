# Writes OUTPUT: a C++ file holding each of SCRIPTS (a ;-separated list) as a
# raw string.  Run with cmake -P.
set(content "// Generated from runtime/webapi/js by cmake/embed-scripts.cmake.\n#include \"webapi/scripts.h\"\n\nnamespace mbrt {\n\nconst EmbeddedScript embeddedScripts[] = {\n")
foreach(script ${SCRIPTS})
    get_filename_component(name ${script} NAME)
    file(READ ${script} text)
    string(APPEND content "    {\"${name}\", R\"MBRTJS(${text})MBRTJS\"},\n")
endforeach()
list(LENGTH SCRIPTS count)
string(APPEND content "};\nconst int embeddedScriptCount = ${count};\n\n} // namespace mbrt\n")
file(WRITE ${OUTPUT} "${content}")
