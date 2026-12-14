// Included before every C++ file of V8 and of the programs that use V8 on
// Zephyr (-include).
//
// The POSIX headers of Zephyr (unistd.h, pthread.h, ...) include
// <zephyr/kernel.h>, which defines short macros such as CONCAT, EMPTY, KB, MB
// and likely.  V8 uses the same names for its own macros, enum values and
// functions (EmbedderStateTag::EMPTY, base::bits, ...).  The kernel headers
// are read here first, once, and the macros that collide are removed; their
// include guards keep later includes from defining them again.
#ifndef EWGL_ZEPHYR_PRELUDE_H
#define EWGL_ZEPHYR_PRELUDE_H

#ifdef __cplusplus
// Zephyr's <signal.h> for picolibc declares pthread_sigmask() outside
// extern "C", so C++ code would call a C++ function that does not exist.
// Its first declaration decides: it is read here as C.
extern "C" {
#include <signal.h>
}
#include <zephyr/kernel.h>
#include <zephyr/sys/util.h>

#undef ALWAYS_INLINE
#undef BIT
#undef BITS_PER_BYTE
#undef CONCAT
#undef EMPTY
#undef GB
#undef IS_ENABLED
#undef KB
#undef MAX
#undef MB
#undef MIN
#undef REQUIRES
#undef STRINGIFY
#undef likely
#undef unlikely
#endif

#endif
