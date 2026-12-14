// The process's memory allocator, set up for the runtime.
//
// The runtime allocates on several threads (the page's, the workers', V8's
// own) and frees much of it on another.  glibc gives every thread an area of
// its own and keeps what was freed in the area it came from; with the
// defaults, a moving map held 30 to 50 MB in such areas that nothing used.

#pragma once

namespace ewgl {

// Limits the allocator to two areas and lets blocks of 64 kB and more be
// mapped on their own, so that they go back to the system when freed.  For
// the whole process, so the application decides: call it early, before the
// threads start.  Does nothing where the allocator is not glibc's, and when
// EWGL_ALLOCATOR=default is in the environment (for measurements).
void tuneAllocator();

} // namespace ewgl
