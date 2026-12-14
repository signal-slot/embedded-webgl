// For the parts of the runtime that talk to V8 directly instead of going
// through ewgl::Value: the WebGL binding, whose functions are called
// thousands of times per frame (docs/architecture.md, 4.1).

#pragma once

#include "engine/engine.h"

#include <v8.h>

namespace ewgl::v8access {

v8::Isolate *isolate(Engine &engine);
// Needs a HandleScope of the engine's isolate.
v8::Local<v8::Context> context(Engine &engine);
Value wrap(Engine &engine, v8::Local<v8::Value> value);
v8::Local<v8::Value> local(Engine &engine, const Value &value);

// What internal field 0 of a JavaScript object points at.  Every object of
// the runtime that has internal fields follows this rule, so that a native
// function can tell what it was handed by reading `kind`.
struct NativeObject {
    uint32_t kind;
};

// The object behind `value`, or null when it has none.
inline NativeObject *nativeObject(v8::Local<v8::Value> value)
{
    if (!value->IsObject())
        return nullptr;
    v8::Local<v8::Object> object = value.As<v8::Object>();
    if (object->InternalFieldCount() < 1)
        return nullptr;
    return static_cast<NativeObject *>(object->GetAlignedPointerFromInternalField(0, v8::kEmbedderDataTypeTagDefault));
}

} // namespace ewgl::v8access
