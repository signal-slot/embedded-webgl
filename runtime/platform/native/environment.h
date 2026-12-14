// What a page learns from the browser about the system, without a UI
// toolkit: the languages of the user and the number of processors
// (Environment in runtime/host.h asks the embedder for real values).

#pragma once

#include "host.h"

namespace ewgl {

// Reads the languages from the environment (LANGUAGE, LC_ALL, LC_MESSAGES,
// LANG, as the C library orders them) and the processors from the system.
void nativeSystemEnvironment(Environment &environment);

} // namespace ewgl
