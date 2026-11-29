// The native half of structured cloning within one global scope:
// structuredClone() and MessageChannel (js/28-messaging.js).

#include "host.h"

namespace mbrt {

void installMessaging(Host &host)
{
    Engine &engine = host.engine();
    // clone(value, ...transfer) -> a copy; the buffers in `transfer` move into it.
    host.internal().set("clone", engine.function("clone", [](CallInfo &call) {
        const std::span<const Value> transfer = call.args.size() > 1 ? call.args.subspan(1) : std::span<const Value>();
        auto serialized = call.engine.serialize(call.arg(0), transfer);
        if (!serialized) {
            call.throwError(serialized.error().message);
            return Value();
        }
        auto value = call.engine.deserialize(**serialized);
        if (!value) {
            call.throwError(value.error().message);
            return Value();
        }
        return *value;
    }));
    // What the scripts need to take part in cloning (js/25-image.js).
    host.internal().set("hostObject", engine.function("hostObject", [](CallInfo &call) { return call.engine.scriptHostObject(); }));
    host.internal().set("setCloneHooks", engine.function("setCloneHooks", [](CallInfo &call) {
        call.engine.setCloneHooks(call.arg(0), call.arg(1));
        return Value();
    }));
}

} // namespace mbrt
