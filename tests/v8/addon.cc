// Functions for lab.mjs (calls and buffers), written against
// the V8 C++ API only (no N-API), loaded into Node so that the system's V8
// can be measured without building V8. Context-aware: loadable in workers.
// V8's fast API calls (v8-fast-api-calls.h) are not covered: Node does not
// install that header.

#include <node.h>
#include <v8.h>

#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>

namespace {

using v8::ArrayBuffer;
using v8::BackingStore;
using v8::Context;
using v8::FunctionCallbackInfo;
using v8::FunctionTemplate;
using v8::Isolate;
using v8::Local;
using v8::Object;
using v8::ObjectTemplate;
using v8::Value;

double sink = 0;
struct FakeGl { uint64_t calls = 0; };
struct FakeHandle { uint32_t id = 7; };
FakeGl fakeGl;
FakeHandle fakeHandle;

template <typename T> T *unwrap(Local<Value> value)
{
    return static_cast<T *>(value.As<Object>()->GetAlignedPointerFromInternalField(0, v8::kEmbedderDataTypeTagDefault));
}

void Nop(const FunctionCallbackInfo<Value> &) {}

void Ints(const FunctionCallbackInfo<Value> &info)
{
    Local<Context> context = info.GetIsolate()->GetCurrentContext();
    sink += info[0]->Int32Value(context).FromJust() + info[1]->Int32Value(context).FromJust()
            + info[2]->Int32Value(context).FromJust();
}

void Floats(const FunctionCallbackInfo<Value> &info)
{
    Local<Context> context = info.GetIsolate()->GetCurrentContext();
    double v[4];
    for (int i = 0; i < 4; ++i)
        v[i] = info[i]->NumberValue(context).FromJust();
    sink += v[0] + v[3];
}

void Uniform1f(const FunctionCallbackInfo<Value> &info)
{
    if (!info[0]->IsObject() || info[0].As<Object>()->InternalFieldCount() < 1)
        return;
    FakeGl *gl = unwrap<FakeGl>(info.This());
    FakeHandle *handle = unwrap<FakeHandle>(info[0]);
    gl->calls++;
    sink += handle->id + info[1]->NumberValue(info.GetIsolate()->GetCurrentContext()).FromJust();
}

void UniformMatrix4fv(const FunctionCallbackInfo<Value> &info)
{
    if (!info[2]->IsArrayBufferView())
        return;
    Local<v8::ArrayBufferView> view = info[2].As<v8::ArrayBufferView>();
    const auto *data = static_cast<const uint8_t *>(view->Buffer()->Data()) + view->ByteOffset();
    float first;
    memcpy(&first, data, sizeof first);
    sink += first + double(view->ByteLength());
}

void GetUniformLocation(const FunctionCallbackInfo<Value> &info)
{
    v8::String::Utf8Value name(info.GetIsolate(), info[1]);
    sink += double(name.length());
    info.GetReturnValue().Set(1);
}

// ---------------------------------------------------------------- buffers

int externalFreed = 0;

// adoptExternal(n): host-allocated memory exposed as an ArrayBuffer, no copy.
void AdoptExternal(const FunctionCallbackInfo<Value> &info)
{
    Isolate *isolate = info.GetIsolate();
    const size_t size = size_t(info[0]->IntegerValue(isolate->GetCurrentContext()).FromJust());
    void *memory = malloc(size);
    memset(memory, 7, size);
    std::unique_ptr<BackingStore> store = ArrayBuffer::NewBackingStore(
        memory, size, [](void *data, size_t, void *) { free(data); externalFreed++; }, nullptr);
    info.GetReturnValue().Set(ArrayBuffer::New(isolate, std::move(store)));
}

// dataPointer(view): address of the first byte the view covers, as a number.
void DataPointer(const FunctionCallbackInfo<Value> &info)
{
    const uint8_t *data = nullptr;
    if (info[0]->IsArrayBufferView()) {
        Local<v8::ArrayBufferView> view = info[0].As<v8::ArrayBufferView>();
        data = static_cast<const uint8_t *>(view->Buffer()->Data()) + view->ByteOffset();
    } else if (info[0]->IsArrayBuffer()) {
        data = static_cast<const uint8_t *>(info[0].As<ArrayBuffer>()->Data());
    }
    info.GetReturnValue().Set(double(reinterpret_cast<uintptr_t>(data)));
}

// A process-wide mailbox of backing stores: how memory crosses isolates.
std::mutex mailboxMutex;
std::deque<std::shared_ptr<BackingStore>> mailbox;

// send(buffer): takes the memory out of this isolate (detach), no copy.
void Send(const FunctionCallbackInfo<Value> &info)
{
    Local<ArrayBuffer> buffer = info[0].As<ArrayBuffer>();
    std::shared_ptr<BackingStore> store = buffer->GetBackingStore();
    const bool detached = buffer->Detach(Local<Value>()).FromMaybe(false);
    if (detached) {
        std::lock_guard<std::mutex> lock(mailboxMutex);
        mailbox.push_back(std::move(store));
    }
    info.GetReturnValue().Set(detached);
}

// receive(): wraps the oldest mailbox entry in this isolate, no copy.
void Receive(const FunctionCallbackInfo<Value> &info)
{
    std::shared_ptr<BackingStore> store;
    {
        std::lock_guard<std::mutex> lock(mailboxMutex);
        if (mailbox.empty())
            return;
        store = std::move(mailbox.front());
        mailbox.pop_front();
    }
    info.GetReturnValue().Set(ArrayBuffer::New(info.GetIsolate(), std::move(store)));
}

void ExternalFreed(const FunctionCallbackInfo<Value> &info)
{
    info.GetReturnValue().Set(externalFreed);
}

void set(Isolate *isolate, Local<ObjectTemplate> target, const char *name, v8::FunctionCallback callback)
{
    target->Set(isolate, name, FunctionTemplate::New(isolate, callback));
}

} // namespace

NODE_MODULE_INIT(/* exports, module, context */)
{
    Isolate *isolate = Isolate::GetCurrent();

    Local<ObjectTemplate> glTemplate = ObjectTemplate::New(isolate);
    glTemplate->SetInternalFieldCount(1);
    set(isolate, glTemplate, "nop", Nop);
    set(isolate, glTemplate, "ints", Ints);
    set(isolate, glTemplate, "floats", Floats);
    set(isolate, glTemplate, "uniform1f", Uniform1f);
    set(isolate, glTemplate, "uniformMatrix4fv", UniformMatrix4fv);
    set(isolate, glTemplate, "getUniformLocation", GetUniformLocation);
    glTemplate->Set(isolate, "TRIANGLES", v8::Integer::New(isolate, 4));
    Local<Object> gl = glTemplate->NewInstance(context).ToLocalChecked();
    gl->SetAlignedPointerInInternalField(0, &fakeGl, v8::kEmbedderDataTypeTagDefault);

    Local<ObjectTemplate> handleTemplate = ObjectTemplate::New(isolate);
    handleTemplate->SetInternalFieldCount(1);
    Local<Object> handle = handleTemplate->NewInstance(context).ToLocalChecked();
    handle->SetAlignedPointerInInternalField(0, &fakeHandle, v8::kEmbedderDataTypeTagDefault);

    Local<ObjectTemplate> hostTemplate = ObjectTemplate::New(isolate);
    set(isolate, hostTemplate, "adoptExternal", AdoptExternal);
    set(isolate, hostTemplate, "dataPointer", DataPointer);
    set(isolate, hostTemplate, "send", Send);
    set(isolate, hostTemplate, "receive", Receive);
    set(isolate, hostTemplate, "externalFreed", ExternalFreed);
    Local<Object> host = hostTemplate->NewInstance(context).ToLocalChecked();

    auto key = [&](const char *name) { return v8::String::NewFromUtf8(isolate, name).ToLocalChecked(); };
    exports->Set(context, key("gl"), gl).Check();
    exports->Set(context, key("loc"), handle).Check();
    exports->Set(context, key("host"), host).Check();
}
