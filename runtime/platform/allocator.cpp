#include "platform/allocator.h"

#include <cstdlib>
#include <cstring>

#ifdef __GLIBC__
#include <malloc.h>
#endif

namespace ewgl {

void tuneAllocator()
{
#ifdef __GLIBC__
    const char *choice = std::getenv("EWGL_ALLOCATOR");
    if (choice && !std::strcmp(choice, "default"))
        return;
    // What the user set in the environment stays.
    if (!std::getenv("MALLOC_ARENA_MAX"))
        mallopt(M_ARENA_MAX, 2);
    // A threshold that is set does not grow by itself any more (glibc raises
    // the default one to the size of the largest block freed, up to 32 MB).
    if (!std::getenv("MALLOC_MMAP_THRESHOLD_"))
        mallopt(M_MMAP_THRESHOLD, 64 * 1024);
    if (!std::getenv("MALLOC_TRIM_THRESHOLD_"))
        mallopt(M_TRIM_THRESHOLD, 1024 * 1024);
#endif
}

} // namespace ewgl
