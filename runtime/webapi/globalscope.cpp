// The names every global scope has.  `window` and `document` come with the
// DOM, and only on the main thread.

#include "host.h"

namespace ewgl {

void installGlobalScope(Host &host)
{
    Value global = host.engine().global();
    global.set("self", global);
}

} // namespace ewgl
