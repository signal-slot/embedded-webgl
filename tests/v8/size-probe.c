// Size probe: references the entry points an embedder needs (through the
// extern "C" wrappers of a prebuilt V8 monolith) so that the linker keeps
// what they reach and drops the rest. Built to be measured, not to do work:
// it only prints the V8 version.
#include <stdio.h>

#define ENTRY(name) extern void name(void);
#include "size-probe-entries.h"
#undef ENTRY

extern const char *v8__V8__GetVersion(void);

int main(int argc, char **argv)
{
    (void)argv;
    static void (*const keep[])(void) = {
#define ENTRY(name) name,
#include "size-probe-entries.h"
#undef ENTRY
    };
    printf("V8 %s, %zu entry points kept%s\n", v8__V8__GetVersion(), sizeof keep / sizeof keep[0],
           argc > 100 ? " " : "");
    return keep[0] == 0;
}
