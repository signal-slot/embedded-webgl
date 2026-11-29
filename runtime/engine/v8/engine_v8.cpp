// mbrt::Engine on V8.

#include "engine/engine.h"
#include "engine/v8/v8access.h"

#include <libplatform/libplatform.h>
#include <v8-profiler.h>
#include <v8.h>

#include <cmath>
#include <mutex>
#include <unordered_map>
#include <unordered_set>

namespace mbrt {

namespace {

// Delivers the tasks V8 wants run on an isolate's own thread to that thread
// through the host's event loop.  V8 posts them from any thread.
class ForegroundRunner : public v8::TaskRunner {
public:
    using Post = std::function<void(std::function<void()>, double)>;
    ForegroundRunner(v8::Isolate *isolate, Post post, std::shared_ptr<bool> alive, std::function<void()> afterTask)
        : m_isolate(isolate), m_post(std::move(post)), m_alive(std::move(alive)), m_afterTask(std::move(afterTask))
    {
    }

    bool IdleTasksEnabled() override { return false; }
    bool NonNestableTasksEnabled() const override { return true; }
    bool NonNestableDelayedTasksEnabled() const override { return true; }

protected:
    void PostTaskImpl(std::unique_ptr<v8::Task> task, const v8::SourceLocation &) override { post(std::move(task), 0); }
    void PostNonNestableTaskImpl(std::unique_ptr<v8::Task> task, const v8::SourceLocation &) override { post(std::move(task), 0); }
    void PostDelayedTaskImpl(std::unique_ptr<v8::Task> task, double seconds, const v8::SourceLocation &) override
    {
        post(std::move(task), seconds * 1000);
    }
    void PostNonNestableDelayedTaskImpl(std::unique_ptr<v8::Task> task, double seconds, const v8::SourceLocation &) override
    {
        post(std::move(task), seconds * 1000);
    }
    void PostIdleTaskImpl(std::unique_ptr<v8::IdleTask>, const v8::SourceLocation &) override {}

private:
    void post(std::unique_ptr<v8::Task> task, double delayMs)
    {
        // std::function needs a copyable callable.
        std::shared_ptr<v8::Task> shared(std::move(task));
        m_post([isolate = m_isolate, alive = m_alive, afterTask = m_afterTask, shared] {
            // `alive` is only written on this thread.  After the isolate is gone the task is dropped unrun.
            if (!*alive)
                return;
            {
                v8::Isolate::Scope isolateScope(isolate);
                v8::HandleScope scope(isolate);
                shared->Run();
            }
            afterTask();
        }, delayMs);
    }

    v8::Isolate *m_isolate;
    Post m_post;
    std::shared_ptr<bool> m_alive;
    std::function<void()> m_afterTask;
};

// The default platform (worker threads, clocks, tracing) with our own
// foreground task runners.
class Platform : public v8::Platform {
public:
    Platform() : m_default(v8::platform::NewDefaultPlatform()) {}

    void add(v8::Isolate *isolate, std::shared_ptr<v8::TaskRunner> runner)
    {
        std::lock_guard lock(m_mutex);
        m_runners[isolate] = std::move(runner);
    }
    void remove(v8::Isolate *isolate)
    {
        std::lock_guard lock(m_mutex);
        m_runners.erase(isolate);
    }

    std::shared_ptr<v8::TaskRunner> GetForegroundTaskRunner(v8::Isolate *isolate, v8::TaskPriority priority) override
    {
        std::lock_guard lock(m_mutex);
        const auto it = m_runners.find(isolate);
        return it != m_runners.end() ? it->second : m_default->GetForegroundTaskRunner(isolate, priority);
    }
    v8::PageAllocator *GetPageAllocator() override { return m_default->GetPageAllocator(); }
    int NumberOfWorkerThreads() override { return m_default->NumberOfWorkerThreads(); }
    bool IdleTasksEnabled(v8::Isolate *) override { return false; }
    double MonotonicallyIncreasingTime() override { return m_default->MonotonicallyIncreasingTime(); }
    double CurrentClockTimeMillis() override { return m_default->CurrentClockTimeMillis(); }
    v8::TracingController *GetTracingController() override { return m_default->GetTracingController(); }

protected:
    std::unique_ptr<v8::JobHandle> CreateJobImpl(v8::TaskPriority priority, std::unique_ptr<v8::JobTask> task,
                                                 const v8::SourceLocation &location) override
    {
        return m_default->CreateJob(priority, std::move(task), location);
    }
    void PostTaskOnWorkerThreadImpl(v8::TaskPriority priority, std::unique_ptr<v8::Task> task, const v8::SourceLocation &location) override
    {
        m_default->PostTaskOnWorkerThread(priority, std::move(task), location);
    }
    void PostDelayedTaskOnWorkerThreadImpl(v8::TaskPriority priority, std::unique_ptr<v8::Task> task, double seconds,
                                           const v8::SourceLocation &location) override
    {
        m_default->PostDelayedTaskOnWorkerThread(priority, std::move(task), seconds, location);
    }

private:
    std::unique_ptr<v8::Platform> m_default;
    std::mutex m_mutex;
    std::unordered_map<v8::Isolate *, std::shared_ptr<v8::TaskRunner>> m_runners;
};

Platform *platform = nullptr;

// V8 itself is initialised once per process and never torn down: isolates on
// other threads (workers) may outlive any one Engine.
void initializeV8(const EngineOptions &options)
{
    static std::once_flag once;
    std::call_once(once, [&] {
        if (!options.icuDataFile.empty())
            v8::V8::InitializeICU(options.icuDataFile.c_str());
        // A page with two workers has three heaps.  V8 lets the young
        // generation of each grow to 3 x 16 MB, and with Mapbox GL JS they do:
        // about 190 MB of heap for 70 MB of objects.  With 2 MB semi-spaces
        // the same map takes about 80 MB of heap (docs/quick.md).  The
        // embedder's flags come after and win.
        static const char defaults[] = "--max-semi-space-size=2";
        v8::V8::SetFlagsFromString(defaults, sizeof defaults - 1);
        if (!options.flags.empty())
            v8::V8::SetFlagsFromString(options.flags.c_str(), options.flags.size());
        platform = new Platform;
        v8::V8::InitializePlatform(platform);
        v8::V8::Initialize();
    });
}

v8::Local<v8::String> newString(v8::Isolate *isolate, std::string_view utf8)
{
    return v8::String::NewFromUtf8(isolate, utf8.data(), v8::NewStringType::kNormal, int(utf8.size())).ToLocalChecked();
}

std::string toUtf8(v8::Isolate *isolate, v8::Local<v8::Value> value)
{
    v8::String::Utf8Value utf8(isolate, value);
    return *utf8 ? std::string(*utf8, size_t(utf8.length())) : std::string();
}

// The kind of the objects made by Engine::wrap (v8access::NativeObject).
constexpr uint32_t kindWrapped = 0x4d425257;
const NativeType scriptHostType{"script host object"};

struct Wrapped : v8access::NativeObject {
    const NativeType *type = nullptr;
    std::shared_ptr<void> native;
    int64_t bytes = 0;
    v8::Global<v8::Object> object; // weak
    std::unordered_set<Wrapped *> *owner = nullptr;
};

Wrapped *wrappedOf(v8::Local<v8::Value> value)
{
    v8access::NativeObject *native = v8access::nativeObject(value);
    return native && native->kind == kindWrapped ? static_cast<Wrapped *>(native) : nullptr;
}

} // namespace

struct Engine::Private {
    Engine *q = nullptr;
    v8::Isolate *isolate = nullptr;
    v8::Global<v8::Context> context;
    // Set to false when the isolate goes away, so that Values that outlive
    // the engine do not touch it.
    std::shared_ptr<bool> alive = std::make_shared<bool>(true);
    std::vector<std::unique_ptr<NativeFunction>> functions;

    struct Rejection {
        v8::Global<v8::Promise> promise;
        JsError error;
    };
    std::vector<Rejection> rejections;
    v8::CpuProfiler *profiler = nullptr;
    v8::Global<v8::ObjectTemplate> wrapTemplate;
    std::unordered_set<Wrapped *> wrapped;
    v8::Global<v8::Function> cloneWrite, cloneRead;
    v8::Local<v8::Object> newWrapped(std::shared_ptr<void> native, const NativeType &type, size_t bytes);

    // Enters the isolate and the context for the duration of one host call.
    struct Scope {
        v8::Isolate::Scope isolateScope;
        v8::HandleScope handleScope;
        v8::Local<v8::Context> context;
        v8::Context::Scope contextScope;
        explicit Scope(Private *d)
            : isolateScope(d->isolate), handleScope(d->isolate), context(d->context.Get(d->isolate)), contextScope(context)
        {
        }
    };

    Value wrap(v8::Local<v8::Value> value);
    JsError error(v8::Local<v8::Context> context, v8::TryCatch &tryCatch);
    JsError error(v8::Local<v8::Context> context, v8::Local<v8::Value> exception);
    static void promiseRejected(v8::PromiseRejectMessage message);
    static void callNative(const v8::FunctionCallbackInfo<v8::Value> &info);
};

struct Value::Impl {
    Engine::Private *d;
    std::shared_ptr<bool> alive;
    v8::Global<v8::Value> value;

    ~Impl()
    {
        // Resetting a handle of a disposed isolate would crash; drop it instead.
        if (!*alive)
            (void)new v8::Global<v8::Value>(std::move(value));
    }
    v8::Local<v8::Value> local() const { return value.Get(d->isolate); }
};

// ----------------------------------------------------------------- Value

Value::Value() = default;
Value::~Value() = default;
Value::Value(const Value &) = default;
Value::Value(Value &&) noexcept = default;
Value &Value::operator=(const Value &) = default;
Value &Value::operator=(Value &&) noexcept = default;
Value::Value(std::shared_ptr<Impl> impl) : m_impl(std::move(impl)) {}

namespace {

// The handle a Value stands for, inside an entered scope.
v8::Local<v8::Value> local(v8::Isolate *isolate, const Value &value)
{
    return value.impl() ? value.impl()->local() : v8::Local<v8::Value>(v8::Undefined(isolate));
}

} // namespace

#define MBRT_VALUE_PREDICATE(name, test)                    \
    bool Value::name() const                                \
    {                                                       \
        if (!m_impl)                                        \
            return false;                                   \
        v8::Isolate::Scope isolateScope(m_impl->d->isolate); \
        v8::HandleScope scope(m_impl->d->isolate);          \
        return m_impl->local()->test();                     \
    }
MBRT_VALUE_PREDICATE(isNull, IsNull)
MBRT_VALUE_PREDICATE(isBoolean, IsBoolean)
MBRT_VALUE_PREDICATE(isNumber, IsNumber)
MBRT_VALUE_PREDICATE(isString, IsString)
MBRT_VALUE_PREDICATE(isObject, IsObject)
MBRT_VALUE_PREDICATE(isFunction, IsFunction)
#undef MBRT_VALUE_PREDICATE

bool Value::isUndefined() const
{
    if (!m_impl)
        return true;
    v8::Isolate::Scope isolateScope(m_impl->d->isolate);
    v8::HandleScope scope(m_impl->d->isolate);
    return m_impl->local()->IsUndefined();
}

bool Value::toBoolean() const
{
    if (!m_impl)
        return false;
    Engine::Private::Scope scope(m_impl->d);
    return m_impl->local()->BooleanValue(m_impl->d->isolate);
}

double Value::toNumber() const
{
    if (!m_impl)
        return std::nan("");
    Engine::Private::Scope scope(m_impl->d);
    v8::TryCatch tryCatch(m_impl->d->isolate);
    return m_impl->local()->NumberValue(scope.context).FromMaybe(std::nan(""));
}

std::string Value::toString() const
{
    if (!m_impl)
        return "undefined";
    Engine::Private::Scope scope(m_impl->d);
    v8::TryCatch tryCatch(m_impl->d->isolate);
    return toUtf8(m_impl->d->isolate, m_impl->local());
}

Value Value::get(std::string_view key) const
{
    if (!m_impl)
        return Value();
    Engine::Private *d = m_impl->d;
    Engine::Private::Scope scope(d);
    v8::TryCatch tryCatch(d->isolate);
    v8::Local<v8::Value> self = m_impl->local();
    v8::Local<v8::Value> result;
    if (!self->IsObject() || !self.As<v8::Object>()->Get(scope.context, newString(d->isolate, key)).ToLocal(&result))
        return Value();
    return d->wrap(result);
}

void Value::set(std::string_view key, const Value &value) const
{
    if (!m_impl)
        return;
    Engine::Private *d = m_impl->d;
    Engine::Private::Scope scope(d);
    v8::TryCatch tryCatch(d->isolate);
    v8::Local<v8::Value> self = m_impl->local();
    if (self->IsObject())
        self.As<v8::Object>()->Set(scope.context, newString(d->isolate, key), local(d->isolate, value)).FromMaybe(false);
}

std::expected<Value, JsError> Value::call(const Value &thisValue, std::span<const Value> args) const
{
    if (!m_impl)
        return std::unexpected(JsError{"TypeError: undefined is not a function", {}, {}});
    Engine::Private *d = m_impl->d;
    Engine::Private::Scope scope(d);
    v8::Local<v8::Value> self = m_impl->local();
    if (!self->IsFunction())
        return std::unexpected(JsError{"TypeError: value is not a function", {}, {}});
    std::vector<v8::Local<v8::Value>> argv;
    argv.reserve(args.size());
    for (const Value &arg : args)
        argv.push_back(local(d->isolate, arg));
    v8::TryCatch tryCatch(d->isolate);
    v8::Local<v8::Value> result;
    if (!self.As<v8::Function>()->Call(scope.context, local(d->isolate, thisValue), int(argv.size()), argv.data()).ToLocal(&result))
        return std::unexpected(d->error(scope.context, tryCatch));
    return d->wrap(result);
}

std::span<uint8_t> Value::bytes() const
{
    if (!m_impl)
        return {};
    v8::Isolate::Scope isolateScope(m_impl->d->isolate);
    v8::HandleScope scope(m_impl->d->isolate);
    v8::Local<v8::Value> self = m_impl->local();
    if (self->IsArrayBufferView()) {
        v8::Local<v8::ArrayBufferView> view = self.As<v8::ArrayBufferView>();
        auto *base = static_cast<uint8_t *>(view->Buffer()->Data());
        return base ? std::span<uint8_t>(base + view->ByteOffset(), view->ByteLength()) : std::span<uint8_t>();
    }
    if (self->IsArrayBuffer()) {
        v8::Local<v8::ArrayBuffer> buffer = self.As<v8::ArrayBuffer>();
        return {static_cast<uint8_t *>(buffer->Data()), buffer->ByteLength()};
    }
    return {};
}

std::shared_ptr<void> Value::native(const NativeType &type) const
{
    if (!m_impl)
        return {};
    v8::Isolate::Scope isolateScope(m_impl->d->isolate);
    v8::HandleScope scope(m_impl->d->isolate);
    const Wrapped *wrapped = wrappedOf(m_impl->local());
    return wrapped && wrapped->type == &type ? wrapped->native : std::shared_ptr<void>();
}

namespace {

void releaseWrapped(v8::Isolate *isolate, Wrapped *wrapped)
{
    wrapped->native.reset();
    if (wrapped->bytes)
        isolate->AdjustAmountOfExternalAllocatedMemory(-wrapped->bytes);
    wrapped->bytes = 0;
}

} // namespace

void Value::releaseNative() const
{
    if (!m_impl)
        return;
    v8::Isolate::Scope isolateScope(m_impl->d->isolate);
    v8::HandleScope scope(m_impl->d->isolate);
    if (Wrapped *wrapped = wrappedOf(m_impl->local()))
        releaseWrapped(m_impl->d->isolate, wrapped);
}

// --------------------------------------------------------------- CallInfo

namespace {

void throwNew(Engine &engine, v8::Local<v8::Value> (*make)(v8::Local<v8::String>, v8::Local<v8::Value>), std::string_view message)
{
    v8::Isolate *isolate = engine.d()->isolate;
    isolate->ThrowException(make(newString(isolate, message), {}));
}

} // namespace

void CallInfo::throwTypeError(std::string_view message)
{
    throwNew(engine, v8::Exception::TypeError, message);
    m_threw = true;
}

void CallInfo::throwRangeError(std::string_view message)
{
    throwNew(engine, v8::Exception::RangeError, message);
    m_threw = true;
}

void CallInfo::throwError(std::string_view message)
{
    throwNew(engine, v8::Exception::Error, message);
    m_threw = true;
}

// ----------------------------------------------------------------- Engine

Value Engine::Private::wrap(v8::Local<v8::Value> value)
{
    auto impl = std::make_shared<Value::Impl>();
    impl->d = this;
    impl->alive = alive;
    impl->value.Reset(isolate, value);
    return Value(std::move(impl));
}

JsError Engine::Private::error(v8::Local<v8::Context> context, v8::Local<v8::Value> exception)
{
    JsError error;
    v8::TryCatch inner(isolate);
    error.exception = wrap(exception);
    error.message = toUtf8(isolate, exception);
    v8::Local<v8::Value> stack;
    if (exception->IsObject() && exception.As<v8::Object>()->Get(context, newString(isolate, "stack")).ToLocal(&stack)
        && stack->IsString())
        error.stack = toUtf8(isolate, stack);
    return error;
}

JsError Engine::Private::error(v8::Local<v8::Context> context, v8::TryCatch &tryCatch)
{
    JsError result = error(context, tryCatch.Exception());
    // A SyntaxError has no useful stack; say where it is instead.
    v8::Local<v8::Message> message = tryCatch.Message();
    if (result.stack.empty() && !message.IsEmpty()) {
        result.stack = toUtf8(isolate, message->GetScriptResourceName()) + ":"
            + std::to_string(message->GetLineNumber(context).FromMaybe(0)) + ":"
            + std::to_string(message->GetStartColumn(context).FromMaybe(0) + 1);
    }
    return result;
}

void Engine::Private::promiseRejected(v8::PromiseRejectMessage message)
{
    v8::Local<v8::Promise> promise = message.GetPromise();
    v8::Isolate *isolate = v8::Isolate::GetCurrent();
    auto *d = static_cast<Private *>(isolate->GetData(0));
    if (message.GetEvent() == v8::kPromiseRejectWithNoHandler) {
        v8::HandleScope scope(isolate);
        Rejection rejection;
        rejection.promise.Reset(isolate, promise);
        rejection.error = d->error(isolate->GetCurrentContext(), message.GetValue());
        d->rejections.push_back(std::move(rejection));
    } else if (message.GetEvent() == v8::kPromiseHandlerAddedAfterReject) {
        std::erase_if(d->rejections, [&](const Rejection &r) { return r.promise == promise; });
    }
}

void Engine::Private::callNative(const v8::FunctionCallbackInfo<v8::Value> &info)
{
    v8::Isolate *isolate = info.GetIsolate();
    auto *d = static_cast<Private *>(isolate->GetData(0));
    auto *function = static_cast<NativeFunction *>(info.Data().As<v8::External>()->Value(v8::kExternalPointerTypeTagDefault));
    std::vector<Value> args;
    args.reserve(size_t(info.Length()));
    for (int i = 0; i < info.Length(); ++i)
        args.push_back(d->wrap(info[i]));
    CallInfo call(*d->q, d->wrap(info.This()), args);
    const Value result = (*function)(call);
    if (!call.threw())
        info.GetReturnValue().Set(local(isolate, result));
}

Engine::Engine() : m_d(std::make_unique<Private>()) {}

std::unique_ptr<Engine> Engine::create(const EngineOptions &options)
{
    initializeV8(options);
    std::unique_ptr<Engine> engine(new Engine);
    Private *d = engine->m_d.get();
    d->q = engine.get();
    // One allocator for every engine, kept alive by the buffers it made: an
    // ArrayBuffer transferred from a worker outlives the worker's engine, and
    // its memory is returned to the allocator it came from.
    static const std::shared_ptr<v8::ArrayBuffer::Allocator> allocator(v8::ArrayBuffer::Allocator::NewDefaultAllocator());
    v8::Isolate::CreateParams params;
    params.array_buffer_allocator_shared = allocator;
    // V8 asks for the foreground task runner while it initialises the isolate.
    d->isolate = v8::Isolate::Allocate();
    platform->add(d->isolate, std::make_shared<ForegroundRunner>(d->isolate, options.post, d->alive, [engine = engine.get()] { engine->runMicrotasks(); }));
    v8::Isolate::Initialize(d->isolate, params);
    d->isolate->SetData(0, d);
    d->isolate->SetMicrotasksPolicy(v8::MicrotasksPolicy::kExplicit);
    d->isolate->SetPromiseRejectCallback(Private::promiseRejected);
    d->isolate->SetCaptureStackTraceForUncaughtExceptions(true, 32);
    v8::Isolate::Scope isolateScope(d->isolate);
    v8::HandleScope scope(d->isolate);
    d->context.Reset(d->isolate, v8::Context::New(d->isolate));
    if (options.cpuProfile) {
        d->profiler = v8::CpuProfiler::New(d->isolate);
        d->profiler->SetSamplingInterval(500); // microseconds
        d->profiler->StartProfiling(newString(d->isolate, "mbrt"), true);
    }
    return engine;
}

Engine::~Engine()
{
    *m_d->alive = false;
    m_d->rejections.clear();
    if (m_d->profiler)
        m_d->profiler->Dispose();
    for (Wrapped *wrapped : m_d->wrapped)
        delete wrapped;
    m_d->wrapped.clear();
    m_d->wrapTemplate.Reset();
    m_d->cloneWrite.Reset();
    m_d->cloneRead.Reset();
    m_d->context.Reset();
    m_d->isolate->Dispose();
    platform->remove(m_d->isolate);
}

std::string Engine::version() const
{
    return std::string("V8 ") + v8::V8::GetVersion();
}

std::expected<Value, JsError> Engine::evaluate(std::string_view source, std::string_view name)
{
    Private::Scope scope(m_d.get());
    v8::Isolate *isolate = m_d->isolate;
    v8::TryCatch tryCatch(isolate);
    v8::ScriptOrigin origin(newString(isolate, name));
    v8::Local<v8::Script> script;
    v8::Local<v8::Value> result;
    if (!v8::Script::Compile(scope.context, newString(isolate, source), &origin).ToLocal(&script)
        || !script->Run(scope.context).ToLocal(&result))
        return std::unexpected(m_d->error(scope.context, tryCatch));
    return m_d->wrap(result);
}

void Engine::runMicrotasks()
{
    Private::Scope scope(m_d.get());
    // Reporting a rejection may run script (the `unhandledrejection` event),
    // which may queue microtasks: those run before this returns as well.
    for (int round = 0; round < 100; ++round) {
        m_d->isolate->PerformMicrotaskCheckpoint();
        if (m_d->rejections.empty())
            return;
        // Handlers attached during the checkpoint have already removed their entries.
        std::vector<Private::Rejection> rejections = std::move(m_d->rejections);
        m_d->rejections.clear();
        if (onUnhandledRejection) {
            for (const Private::Rejection &rejection : rejections)
                onUnhandledRejection(rejection.error);
        }
    }
}

Value Engine::global()
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(scope.context->Global());
}

Value Engine::undefined()
{
    return Value();
}

Value Engine::null()
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(v8::Null(m_d->isolate));
}

Value Engine::boolean(bool value)
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(v8::Boolean::New(m_d->isolate, value));
}

Value Engine::number(double value)
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(v8::Number::New(m_d->isolate, value));
}

Value Engine::string(std::string_view utf8)
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(newString(m_d->isolate, utf8));
}

Value Engine::object()
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(v8::Object::New(m_d->isolate));
}

Value Engine::function(std::string_view name, NativeFunction function)
{
    Private::Scope scope(m_d.get());
    // Native functions live as long as the engine.  They are created while the
    // Web APIs are installed, not per call.
    m_d->functions.push_back(std::make_unique<NativeFunction>(std::move(function)));
    v8::Local<v8::External> data = v8::External::New(m_d->isolate, m_d->functions.back().get(), v8::kExternalPointerTypeTagDefault);
    v8::Local<v8::Function> result = v8::Function::New(scope.context, Private::callNative, data).ToLocalChecked();
    result->SetName(newString(m_d->isolate, name));
    return m_d->wrap(result);
}

v8::Local<v8::Object> Engine::Private::newWrapped(std::shared_ptr<void> native, const NativeType &type, size_t bytes)
{
    if (wrapTemplate.IsEmpty()) {
        v8::Local<v8::ObjectTemplate> made = v8::ObjectTemplate::New(isolate);
        made->SetInternalFieldCount(1);
        wrapTemplate.Reset(isolate, made);
    }
    v8::Local<v8::Object> object = wrapTemplate.Get(isolate)->NewInstance(context.Get(isolate)).ToLocalChecked();
    auto *wrapped = new Wrapped;
    wrapped->kind = kindWrapped;
    wrapped->type = &type;
    wrapped->native = std::move(native);
    wrapped->bytes = int64_t(bytes);
    wrapped->owner = &this->wrapped;
    this->wrapped.insert(wrapped);
    object->SetAlignedPointerInInternalField(0, static_cast<v8access::NativeObject *>(wrapped), v8::kEmbedderDataTypeTagDefault);
    wrapped->object.Reset(isolate, object);
    wrapped->object.SetWeak(wrapped, [](const v8::WeakCallbackInfo<Wrapped> &info) {
        Wrapped *wrapped = info.GetParameter();
        wrapped->object.Reset();
        releaseWrapped(info.GetIsolate(), wrapped);
        wrapped->owner->erase(wrapped);
        delete wrapped;
    }, v8::WeakCallbackType::kParameter);
    if (bytes)
        isolate->AdjustAmountOfExternalAllocatedMemory(int64_t(bytes));
    return object;
}

Value Engine::wrap(std::shared_ptr<void> native, const NativeType &type, size_t bytes)
{
    Private::Scope scope(m_d.get());
    return m_d->wrap(m_d->newWrapped(std::move(native), type, bytes));
}

Value Engine::scriptHostObject()
{
    return wrap({}, scriptHostType);
}

void Engine::setCloneHooks(const Value &write, const Value &read)
{
    Private::Scope scope(m_d.get());
    m_d->cloneWrite.Reset(m_d->isolate, local(m_d->isolate, write).As<v8::Function>());
    m_d->cloneRead.Reset(m_d->isolate, local(m_d->isolate, read).As<v8::Function>());
}

namespace {

struct V8Serialized : SerializedValue {
    uint8_t *data = nullptr;
    size_t size = 0;
    std::vector<std::shared_ptr<v8::BackingStore>> buffers;
    struct Native {
        const NativeType *type;
        std::shared_ptr<void> native;
        size_t bytes;
    };
    std::vector<Native> natives;
    ~V8Serialized() override { free(data); }
};

// How a host object is written: a tag, then
//   tagNative: the index into V8Serialized::natives;
//   tagScript: the value the write hook returned.
constexpr uint32_t tagNative = 1, tagScript = 2;

class CloneDelegate : public v8::ValueSerializer::Delegate {
public:
    CloneDelegate(Engine::Private *d, V8Serialized *out) : m_d(d), m_isolate(d->isolate), m_out(out) {}
    v8::ValueSerializer *serializer = nullptr;

    void ThrowDataCloneError(v8::Local<v8::String> message) override
    {
        // A DOMException named DataCloneError where the DOM scripts are loaded; the name alone otherwise.
        v8::Local<v8::Value> error = v8::Exception::Error(message);
        v8::Local<v8::Context> context = m_isolate->GetCurrentContext();
        error.As<v8::Object>()->Set(context, newString(m_isolate, "name"), newString(m_isolate, "DataCloneError")).FromMaybe(false);
        m_isolate->ThrowException(error);
    }

    v8::Maybe<bool> WriteHostObject(v8::Isolate *, v8::Local<v8::Object> object) override
    {
        const Wrapped *wrapped = wrappedOf(object);
        v8::Local<v8::Context> context = m_isolate->GetCurrentContext();
        if (wrapped && wrapped->type == &scriptHostType && !m_d->cloneWrite.IsEmpty()) {
            v8::Local<v8::Value> argv[] = {object};
            v8::Local<v8::Value> plain;
            if (!m_d->cloneWrite.Get(m_isolate)->Call(context, v8::Undefined(m_isolate), 1, argv).ToLocal(&plain))
                return v8::Nothing<bool>();
            serializer->WriteUint32(tagScript);
            return serializer->WriteValue(context, plain);
        }
        if (wrapped && wrapped->type->cloneable) {
            if (!wrapped->native) {
                ThrowDataCloneError(newString(m_isolate, std::string("An ") + wrapped->type->name + " is detached and could not be cloned."));
                return v8::Nothing<bool>();
            }
            serializer->WriteUint32(tagNative);
            serializer->WriteUint32(uint32_t(m_out->natives.size()));
            m_out->natives.push_back({wrapped->type, wrapped->native, size_t(wrapped->bytes)});
            return v8::Just(true);
        }
        ThrowDataCloneError(newString(m_isolate, "The object could not be cloned."));
        return v8::Nothing<bool>();
    }

private:
    Engine::Private *m_d;
    v8::Isolate *m_isolate;
    V8Serialized *m_out;
};

// V8 does not let JavaScript run while it reads a value, so the read hook is
// called for every host object once the whole value has been read.
class ReadDelegate : public v8::ValueDeserializer::Delegate {
public:
    ReadDelegate(Engine::Private *d, V8Serialized *in) : m_d(d), m_in(in) {}
    v8::ValueDeserializer *deserializer = nullptr;

    // Global handles: V8 calls ReadHostObject inside handle scopes of its own.
    struct Read {
        v8::Global<v8::Object> object;
        v8::Global<v8::Value> value, typeName;
    };
    std::vector<Read> read;

    v8::MaybeLocal<v8::Object> ReadHostObject(v8::Isolate *isolate) override
    {
        v8::Local<v8::Context> context = isolate->GetCurrentContext();
        uint32_t tag = 0, index = 0;
        if (!deserializer->ReadUint32(&tag))
            return {};
        if (tag == tagScript) {
            // The object exists before its contents are read, so that the list is in the order of creation.
            v8::Local<v8::Object> object = m_d->newWrapped({}, scriptHostType, 0);
            const size_t at = read.size();
            read.emplace_back().object.Reset(isolate, object);
            v8::Local<v8::Value> value;
            if (!deserializer->ReadValue(context).ToLocal(&value))
                return {};
            read[at].value.Reset(isolate, value);
            return object;
        }
        if (tag == tagNative && deserializer->ReadUint32(&index) && index < m_in->natives.size()) {
            const V8Serialized::Native &native = m_in->natives[index];
            v8::Local<v8::Object> object = m_d->newWrapped(native.native, *native.type, native.bytes);
            Read &entry = read.emplace_back();
            entry.object.Reset(isolate, object);
            entry.typeName.Reset(isolate, newString(isolate, native.type->name));
            return object;
        }
        return {};
    }

private:
    Engine::Private *m_d;
    V8Serialized *m_in;
};

} // namespace

std::expected<std::shared_ptr<SerializedValue>, JsError> Engine::serialize(const Value &value, std::span<const Value> transfer)
{
    Private::Scope scope(m_d.get());
    v8::Isolate *isolate = m_d->isolate;
    v8::TryCatch tryCatch(isolate);
    auto result = std::make_shared<V8Serialized>();
    CloneDelegate delegate(m_d.get(), result.get());
    v8::ValueSerializer serializer(isolate, &delegate);
    delegate.serializer = &serializer;
    serializer.WriteHeader();
    std::vector<v8::Local<v8::ArrayBuffer>> buffers;
    std::vector<Wrapped *> natives;
    size_t index = 0;
    for (const Value &item : transfer) {
        const std::string at = std::to_string(index++);
        v8::Local<v8::Value> handle = local(isolate, item);
        if (Wrapped *wrapped = wrappedOf(handle); wrapped && wrapped->type->cloneable) {
            if (!wrapped->native)
                return std::unexpected(JsError{std::string("DataCloneError: An ") + wrapped->type->name + " is detached and could not be cloned.", {}, {}});
            natives.push_back(wrapped);
            continue;
        }
        if (!handle->IsArrayBuffer())
            return std::unexpected(JsError{"DataCloneError: Value at index " + at + " of the transfer list is not transferable", {}, {}});
        v8::Local<v8::ArrayBuffer> buffer = handle.As<v8::ArrayBuffer>();
        if (buffer->WasDetached() || !buffer->IsDetachable())
            return std::unexpected(JsError{"DataCloneError: An ArrayBuffer is detached and could not be cloned.", {}, {}});
        for (const v8::Local<v8::ArrayBuffer> &seen : buffers) {
            if (seen == buffer)
                return std::unexpected(JsError{"DataCloneError: ArrayBuffer at index " + at + " is a duplicate of an earlier ArrayBuffer.", {}, {}});
        }
        serializer.TransferArrayBuffer(uint32_t(buffers.size()), buffer);
        buffers.push_back(buffer);
    }
    if (!serializer.WriteValue(scope.context, local(isolate, value)).FromMaybe(false)) {
        if (tryCatch.HasCaught())
            return std::unexpected(m_d->error(scope.context, tryCatch));
        return std::unexpected(JsError{"DataCloneError: The value could not be cloned.", {}, {}});
    }
    std::tie(result->data, result->size) = serializer.Release();
    // Only now, with the value written, do the transferred objects leave this engine.
    for (const v8::Local<v8::ArrayBuffer> &buffer : buffers) {
        result->buffers.push_back(buffer->GetBackingStore());
        buffer->Detach(v8::Local<v8::Value>()).FromMaybe(false);
    }
    for (Wrapped *wrapped : natives)
        releaseWrapped(isolate, wrapped);
    return result;
}

std::expected<Value, JsError> Engine::deserialize(SerializedValue &serialized)
{
    auto &message = static_cast<V8Serialized &>(serialized);
    Private::Scope scope(m_d.get());
    v8::Isolate *isolate = m_d->isolate;
    v8::TryCatch tryCatch(isolate);
    ReadDelegate delegate(m_d.get(), &message);
    v8::ValueDeserializer deserializer(isolate, message.data, message.size, &delegate);
    delegate.deserializer = &deserializer;
    for (size_t i = 0; i < message.buffers.size(); ++i)
        deserializer.TransferArrayBuffer(uint32_t(i), v8::ArrayBuffer::New(isolate, std::move(message.buffers[i])));
    message.buffers.clear();
    v8::Local<v8::Value> result;
    if (!deserializer.ReadHeader(scope.context).FromMaybe(false) || !deserializer.ReadValue(scope.context).ToLocal(&result)) {
        if (tryCatch.HasCaught())
            return std::unexpected(m_d->error(scope.context, tryCatch));
        return std::unexpected(JsError{"DataCloneError: The message could not be deserialized.", {}, {}});
    }
    message.natives.clear();
    if (!m_d->cloneRead.IsEmpty()) {
        v8::Local<v8::Function> hook = m_d->cloneRead.Get(isolate);
        for (const ReadDelegate::Read &entry : delegate.read) {
            v8::Local<v8::Value> argv[] = {entry.object.Get(isolate), v8::Undefined(isolate), v8::Undefined(isolate)};
            if (!entry.value.IsEmpty())
                argv[1] = entry.value.Get(isolate);
            if (!entry.typeName.IsEmpty())
                argv[2] = entry.typeName.Get(isolate);
            if (hook->Call(scope.context, v8::Undefined(isolate), 3, argv).IsEmpty())
                return std::unexpected(m_d->error(scope.context, tryCatch));
        }
    }
    return m_d->wrap(result);
}

std::string Engine::stopCpuProfile()
{
    if (!m_d->profiler)
        return {};
    Private::Scope scope(m_d.get());
    v8::CpuProfile *profile = m_d->profiler->StopProfiling(newString(m_d->isolate, "mbrt"));
    struct Text : v8::OutputStream {
        std::string text;
        void EndOfStream() override {}
        int GetChunkSize() override { return 64 * 1024; }
        WriteResult WriteAsciiChunk(char *data, int size) override
        {
            text.append(data, size_t(size));
            return kContinue;
        }
    } out;
    if (profile) {
        profile->Serialize(&out, v8::CpuProfile::kJSON);
        profile->Delete();
    }
    m_d->profiler->Dispose();
    m_d->profiler = nullptr;
    return std::move(out.text);
}

MemoryUsage Engine::memoryUsage() const
{
    v8::HeapStatistics statistics;
    m_d->isolate->GetHeapStatistics(&statistics);
    return {statistics.used_heap_size(), statistics.total_physical_size(), statistics.external_memory(), statistics.malloced_memory()};
}

void Engine::terminate()
{
    m_d->isolate->TerminateExecution();
}

Value Engine::arrayBuffer(void *data, size_t size, std::function<void()> release)
{
    Private::Scope scope(m_d.get());
    auto *holder = new std::function<void()>(std::move(release));
    std::unique_ptr<v8::BackingStore> store = v8::ArrayBuffer::NewBackingStore(
        data, size,
        [](void *, size_t, void *deleterData) {
            auto *held = static_cast<std::function<void()> *>(deleterData);
            (*held)();
            delete held;
        },
        holder);
    return m_d->wrap(v8::ArrayBuffer::New(m_d->isolate, std::shared_ptr<v8::BackingStore>(std::move(store))));
}

// ------------------------------------------------------------- v8access

v8::Isolate *v8access::isolate(Engine &engine)
{
    return engine.d()->isolate;
}

v8::Local<v8::Context> v8access::context(Engine &engine)
{
    return engine.d()->context.Get(engine.d()->isolate);
}

Value v8access::wrap(Engine &engine, v8::Local<v8::Value> value)
{
    return engine.d()->wrap(value);
}

v8::Local<v8::Value> v8access::local(Engine &engine, const Value &value)
{
    return mbrt::local(engine.d()->isolate, value);
}

} // namespace mbrt
