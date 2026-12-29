// ewgl::Engine on V8.

#include "engine/engine.h"
#include "engine/v8/v8access.h"
#include "platform/memorywatch.h"

#include <libplatform/libplatform.h>
#include <v8-profiler.h>
#include <v8.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <mutex>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#include <unistd.h>

#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#ifndef O_CLOEXEC
// Zephyr: one program, which never runs another.
#define O_CLOEXEC 0
#endif
#if defined(EWGL_ICU_HEADERS)
#include <unicode/udata.h>
#endif

namespace ewgl {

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
    // Calls `function` with every engine's isolate, on the caller's thread.
    // Does nothing when another thread is changing the list just now: for a
    // report made while the process stops, which must not wait.
    template <typename Function> void forEachIsolate(Function function)
    {
        std::unique_lock lock(m_mutex, std::try_to_lock);
        if (!lock.owns_lock())
            return;
        for (const auto &runner : m_runners)
            function(runner.first);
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

// Engine::memoryPressure(): how often it was called, and how often with
// `critical`.  Each engine compares them with what it saw last at the end of
// each task.
std::atomic<unsigned> memoryPressureCalls{0};
std::atomic<unsigned> memoryPressureCriticalCalls{0};

// The isolates of all engines, for Engine::memoryPressureNow().  An isolate
// is taken out before it is disposed of, under the mutex.
std::mutex isolatesMutex;
std::vector<v8::Isolate *> isolates;

// The bytes of all ArrayBuffers' memory, of every engine: now and at most.
// They come from malloc, outside V8's heap limits, so a report about a lack of
// memory needs them (Engine::arrayBufferMemory()).
std::atomic<size_t> arrayBufferBytes{0};
std::atomic<size_t> arrayBufferBytesMost{0};

// Engine::compilerMemory(): the sums over all engines of what each one last
// measured, and the most each sum has been.
std::atomic<size_t> compilerCodeBytes{0};
std::atomic<size_t> compilerCodeBytesMost{0};
std::atomic<size_t> compilerZoneBytes{0};
std::atomic<size_t> compilerZoneBytesMost{0};

// Engine::collections(): the sums over all engines.
std::atomic<unsigned> youngCollections{0};
std::atomic<unsigned> fullCollections{0};
std::atomic<uint64_t> youngCollectionMicroseconds{0};
std::atomic<uint64_t> fullCollectionMicroseconds{0};

// Puts `now` in the place of `before` in `sum`, and raises `most` to the new sum.
void replaceInSum(std::atomic<size_t> &sum, std::atomic<size_t> &most, size_t before, size_t now)
{
    // Unsigned arithmetic wraps, so the difference is right also when `now` is smaller.
    const size_t total = sum.fetch_add(now - before, std::memory_order_relaxed) + (now - before);
    size_t seen = most.load(std::memory_order_relaxed);
    while (total > seen && !most.compare_exchange_weak(seen, total, std::memory_order_relaxed)) {
    }
}

class CountingArrayBufferAllocator final : public v8::ArrayBuffer::Allocator
{
public:
    void *Allocate(size_t length) override { return counted(m_allocator->Allocate(length), length); }
    void *AllocateUninitialized(size_t length) override { return counted(m_allocator->AllocateUninitialized(length), length); }
    void Free(void *data, size_t length) override
    {
        m_allocator->Free(data, length);
        if (data)
            arrayBufferBytes.fetch_sub(length, std::memory_order_relaxed);
    }
    size_t MaxAllocationSize() const override { return m_allocator->MaxAllocationSize(); }
    v8::PageAllocator *GetPageAllocator() override { return m_allocator->GetPageAllocator(); }

private:
    static void *counted(void *data, size_t length)
    {
        if (data) {
            const size_t now = arrayBufferBytes.fetch_add(length, std::memory_order_relaxed) + length;
            size_t most = arrayBufferBytesMost.load(std::memory_order_relaxed);
            while (now > most && !arrayBufferBytesMost.compare_exchange_weak(most, now, std::memory_order_relaxed)) {
            }
        }
        return data;
    }
    const std::unique_ptr<v8::ArrayBuffer::Allocator> m_allocator{v8::ArrayBuffer::Allocator::NewDefaultAllocator()};
};

#if defined(__ZEPHYR__)
// zephyr/out-of-memory.cpp: prints how much of malloc and of V8's page pool is in use.
extern "C" void ewgl_print_memory(void);
// zephyr/v8/application.c: the page pool calls this when it fills.
extern "C" void v8_page_pool_set_pressure_handler(void (*handler)(bool critical));
// zephyr/v8/application.c: the bytes of the memory for machine code (all of
// V8's code ranges), 0 when there is none.
extern "C" size_t v8_code_area_bytes(void);
#endif

// Gives ICU its data as a mapping of the file: the pages it reads come in as
// it reads them and are the file's, not memory of the process.  V8 reads the
// whole file (11 MB) into memory it allocates, which is most of a cold start
// of the engine on a small board.  False when that cannot be done here; V8
// then does it its way.
bool mapIcuData(const char *file)
{
#if defined(EWGL_ICU_HEADERS)
    const int fd = open(file, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return false;
    struct stat info;
    void *data = fstat(fd, &info) == 0 && info.st_size > 0 ? mmap(nullptr, size_t(info.st_size), PROT_READ, MAP_PRIVATE, fd, 0) : MAP_FAILED;
    close(fd);
    if (data == MAP_FAILED)
        return false;
    UErrorCode error = U_ZERO_ERROR;
    udata_setCommonData(data, &error);
    if (U_FAILURE(error)) {
        munmap(data, size_t(info.st_size));
        return false;
    }
    // As V8 does: never from files of ICU's own choosing.  The mapping stays for the life of the process.
    udata_setFileAccess(UDATA_ONLY_PACKAGES, &error);
    return true;
#else
    (void)file;
    return false;
#endif
}

// V8 itself is initialised once per process and never torn down: isolates on
// other threads (workers) may outlive any one Engine.
void initializeV8(const EngineOptions &options)
{
    static std::once_flag once;
    std::call_once(once, [&] {
        if (!options.icuDataFile.empty() && !mapIcuData(options.icuDataFile.c_str()))
            v8::V8::InitializeICU(options.icuDataFile.c_str());
        // A page with two workers has three heaps.  V8 lets the young
        // generation of each grow to 3 x 16 MB, and with Mapbox GL JS they do:
        // about 190 MB of heap for 70 MB of objects.  With 2 MB semi-spaces
        // the same map takes about 80 MB of heap (docs/quick.md).
        // A property access that has seen more than 4 kinds of object is
        // megamorphic: each time it looks the property up in a global cache.
        // Mapbox GL JS has many such sites (its uniforms, for one, are about
        // ten classes).  With up to 16 kinds tracked, the optimizing compiler
        // checks them inline instead.  On the Verdin AM62P the script of
        // the Streets map took 6% less time (docs/zephyr.md).  The embedder's
        // V8 hands a finished Maglev job (its zone holds the whole graph)
        // to a background thread to destroy, and that thread destroys one
        // only when no function waits to be compiled.  While a map loads
        // there is always one waiting, so the finished jobs pile up: on the
        // Armadillo-X2 about 150 of them held 24 to 39 MB of malloc, and two
        // runs in fifteen stopped for lack of memory.  Destroyed at once,
        // on the engine's own thread, V8's zones stay under 12 MB, and the
        // page draws as many frames (docs/zephyr.md).  The embedder's flags
        // come after and win.
        static const char defaults[] =
            "--max-semi-space-size=2 --max-valid-polymorphic-map-count=16 --no-maglev-destroy-on-background";
        v8::V8::SetFlagsFromString(defaults, sizeof defaults - 1);
        if (!options.flags.empty())
            v8::V8::SetFlagsFromString(options.flags.c_str(), options.flags.size());
        platform = new Platform;
        v8::V8::InitializePlatform(platform);
        v8::V8::Initialize();
#if defined(__ZEPHYR__)
        // The page, and each worker, has a heap of its own, and V8 gives each
        // limits as if it alone had the memory, but their pages share one pool.
        // Without this a heap keeps its garbage while the pool runs out, and V8
        // stops the program when malloc cannot give the next page either.
        v8_page_pool_set_pressure_handler([](bool critical) { Engine::memoryPressure(critical); });
#else
        // A heap's limits do not know how much memory the machine has left
        // either (platform/memorywatch.h).
        startMemoryWatch([](bool critical) { Engine::memoryPressureNow(critical); });
#endif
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

// What V8 made of a script when it compiled it, kept so that the next
// engine does not compile it again: in the process, for the workers of a
// page, which run the scripts their window ran, and in a directory, for the
// next start.  Compiling Mapbox GL JS is a quarter of a second on a small
// board, for the window and again for each worker.
//
// The key is the text of the script.  V8 itself refuses data of another
// version or other flags; a file that is not whole is refused here.  The
// files are read as trusted: the directory belongs to the user.
namespace codecache {

// The data of one script: a mapping of its file, so that it is the file's
// memory and not the process's, however long an entry stays.
struct Mapped {
    void *base = nullptr;
    size_t length = 0;
    const uint8_t *bytes = nullptr; // after the head of the file
    size_t size = 0;
    Mapped() = default;
    Mapped(const Mapped &) = delete;
    ~Mapped()
    {
        if (base)
            munmap(base, length);
    }
};
using Data = std::shared_ptr<const Mapped>;
constexpr size_t smallest = 8 * 1024; // of a script worth keeping
constexpr char magic[8] = {'M', 'B', 'R', 'T', 'C', 'C', '0', '1'};

std::mutex mutex;
std::unordered_map<std::string, Data> entries;

uint64_t hash(const void *bytes, size_t size)
{
    uint64_t h = 14695981039346656037ull;
    const auto *p = static_cast<const unsigned char *>(bytes);
    for (size_t i = 0; i < size; ++i)
        h = (h ^ p[i]) * 1099511628211ull;
    return h;
}

std::string key(std::string_view source)
{
    char text[48];
    snprintf(text, sizeof text, "%016llx-%zu", static_cast<unsigned long long>(hash(source.data(), source.size())), source.size());
    return text;
}

#if defined(__ZEPHYR__)
// No files to keep compiled scripts in (yet): EngineOptions::codeCacheDirectory
// is ignored, and the cache only lives in the process.
Data load(const std::string &, const std::string &key)
{
    std::lock_guard lock(mutex);
    const auto found = entries.find(key);
    return found != entries.end() ? found->second : nullptr;
}

void forget(const std::string &key)
{
    std::lock_guard lock(mutex);
    entries.erase(key);
}

void store(const std::string &, const std::string &, const uint8_t *, size_t) {}
#else
std::filesystem::path file(const std::string &directory, const std::string &key)
{
    return std::filesystem::path(directory) / (key + ".v8code");
}

Data load(const std::string &directory, const std::string &key)
{
    {
        std::lock_guard lock(mutex);
        if (const auto found = entries.find(key); found != entries.end())
            return found->second;
    }
    const int fd = open(file(directory, key).c_str(), O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return nullptr;
    constexpr size_t head = sizeof magic + sizeof(uint64_t);
    struct stat info;
    auto data = std::make_shared<Mapped>();
    if (fstat(fd, &info) == 0 && size_t(info.st_size) > head) {
        data->length = size_t(info.st_size);
        data->base = mmap(nullptr, data->length, PROT_READ, MAP_PRIVATE, fd, 0);
        if (data->base == MAP_FAILED)
            data->base = nullptr;
    }
    close(fd);
    if (!data->base)
        return nullptr;
    const auto *start = static_cast<const uint8_t *>(data->base);
    uint64_t sum = 0;
    memcpy(&sum, start + sizeof magic, sizeof sum);
    data->bytes = start + head;
    data->size = data->length - head;
    if (memcmp(start, magic, sizeof magic) || hash(data->bytes, data->size) != sum)
        return nullptr;
    std::lock_guard lock(mutex);
    return entries.emplace(key, std::move(data)).first->second;
}

void forget(const std::string &key)
{
    std::lock_guard lock(mutex);
    entries.erase(key);
}

void store(const std::string &directory, const std::string &key, const uint8_t *bytes, size_t size)
{
    // Written beside and renamed: another process reads a whole file or none.
    std::error_code error;
    std::filesystem::create_directories(directory, error);
    std::filesystem::permissions(directory, std::filesystem::perms::owner_all, error);
    const std::filesystem::path target = file(directory, key);
    std::filesystem::path beside = target;
    beside += "." + std::to_string(getpid()) + ".tmp";
    {
        std::ofstream out(beside, std::ios::binary | std::ios::trunc);
        const uint64_t sum = hash(bytes, size);
        out.write(magic, sizeof magic);
        out.write(reinterpret_cast<const char *>(&sum), sizeof sum);
        out.write(reinterpret_cast<const char *>(bytes), std::streamsize(size));
        if (!out.flush()) {
            out.close();
            std::filesystem::remove(beside, error);
            return;
        }
    }
    std::filesystem::rename(beside, target, error);
    if (error)
        std::filesystem::remove(beside, error);
}
#endif // __ZEPHYR__

} // namespace codecache

struct Engine::Private {
    Engine *q = nullptr;
    std::string codeCacheDirectory;
    std::function<void(std::function<void()>, double)> post;
    // Scripts whose compiled form is written out once they have run for a while.
    std::unordered_map<int, v8::Global<v8::UnboundScript>> uncached;
    int nextUncached = 0;
    // ES modules by their address, and which address a specifier in a module means.
    struct ModuleRecord {
        std::string url;
        std::string metaUrl; // import.meta.url, when it is not `url` (Engine::InlineModule)
        v8::Global<v8::Module> module;
    };
    std::unordered_map<std::string, std::unique_ptr<ModuleRecord>> modules;
    std::unordered_multimap<int, ModuleRecord *> modulesByHash;
    std::unordered_map<std::string, std::string> moduleResolutions; // "referrer\nspecifier" -> address
    std::unordered_map<int, v8::Global<v8::UnboundModuleScript>> uncachedModules;
    v8::Global<v8::Function> importHook;
    ModuleRecord *recordOf(v8::Local<v8::Module> module);
    static v8::MaybeLocal<v8::Module> resolveModule(v8::Local<v8::Context> context, v8::Local<v8::String> specifier,
                                                    v8::Local<v8::FixedArray> attributes, v8::Local<v8::Module> referrer);
    static v8::MaybeLocal<v8::Promise> importDynamically(v8::Local<v8::Context> context, v8::Local<v8::Data> options, v8::Local<v8::Value> resourceName,
                                                         v8::Local<v8::String> specifier, v8::Local<v8::FixedArray> attributes);
    static void initializeImportMeta(v8::Local<v8::Context> context, v8::Local<v8::Module> module, v8::Local<v8::Object> meta);
    v8::Isolate *isolate = nullptr;
    v8::Global<v8::Context> context;
    // Set to false when the isolate goes away, so that Values that outlive
    // the engine do not touch it.
    std::shared_ptr<bool> alive = std::make_shared<bool>(true);
    // memoryPressureCalls when this engine last collected for it.
    unsigned memoryPressureSeen = memoryPressureCalls.load(std::memory_order_relaxed);
    unsigned memoryPressureCriticalSeen = memoryPressureCriticalCalls.load(std::memory_order_relaxed);
    // Engine::collectGarbageNow() has collected in this task.
    bool collectedNow = false;
    // What this engine last added to the sums of Engine::compilerMemory(), and when.
    size_t compilerCode = 0, compilerZones = 0;
    std::chrono::steady_clock::time_point compilerMeasured{};
    void measureCompilerMemory(bool gone = false);
    // When V8 said that the collection that runs now began (Engine::collections()).
    std::chrono::steady_clock::time_point collectionBegan{};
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

#define EWGL_VALUE_PREDICATE(name, test)                    \
    bool Value::name() const                                \
    {                                                       \
        if (!m_impl)                                        \
            return false;                                   \
        v8::Isolate::Scope isolateScope(m_impl->d->isolate); \
        v8::HandleScope scope(m_impl->d->isolate);          \
        return m_impl->local()->test();                     \
    }
EWGL_VALUE_PREDICATE(isNull, IsNull)
EWGL_VALUE_PREDICATE(isBoolean, IsBoolean)
EWGL_VALUE_PREDICATE(isNumber, IsNumber)
EWGL_VALUE_PREDICATE(isString, IsString)
EWGL_VALUE_PREDICATE(isObject, IsObject)
EWGL_VALUE_PREDICATE(isFunction, IsFunction)
#undef EWGL_VALUE_PREDICATE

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

void CallInfo::throwValue(const Value &exception)
{
    v8::Isolate *isolate = engine.d()->isolate;
    isolate->ThrowException(local(isolate, exception));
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
    static const std::shared_ptr<v8::ArrayBuffer::Allocator> allocator(new CountingArrayBufferAllocator);
    v8::Isolate::CreateParams params;
    params.array_buffer_allocator_shared = allocator;
    // V8 sets a heap's limits by the machine's memory, when it is told: how
    // much garbage a heap may hold before it is collected, in the heap and
    // outside it (ArrayBuffers, canvases, images).  Untold, it takes the
    // limits of a machine with 8 GB and more, and on a board with 2 GB a
    // page keeps hundreds of megabytes of garbage.  On Zephyr the page pool
    // sets the limits.
    if (const uint64_t memory = machineMemory())
        params.constraints.ConfigureDefaults(memory, 0);
    size_t codeBytes = options.codeBytes;
#if defined(__ZEPHYR__)
    // V8 would ask for 256 MB, which on Zephyr is real memory.
#if defined(V8_COMPRESS_POINTERS)
    // With pointer compression the isolates of a process share one code
    // range, which the first of them makes (Heap::SetUp): the page and its
    // workers all compile into it, so it takes the whole code area.  With
    // 8 MB the map's code did not fit; V8 collected garbage again and again
    // to drop code, and the page's script took 2 to 3 times as long.
    if (!codeBytes)
        codeBytes = v8_code_area_bytes();
#endif
    // Without, each isolate has a code range of its own.
    if (!codeBytes)
        codeBytes = size_t(8) << 20;
#endif
    if (codeBytes)
        params.constraints.set_code_range_size_in_bytes(codeBytes);
    // V8 asks for the foreground task runner while it initialises the isolate.
    d->isolate = v8::Isolate::Allocate();
    platform->add(d->isolate, std::make_shared<ForegroundRunner>(d->isolate, options.post, d->alive, [engine = engine.get()] { engine->runMicrotasks(); }));
    v8::Isolate::Initialize(d->isolate, params);
    {
        const std::lock_guard lock(isolatesMutex);
        isolates.push_back(d->isolate);
    }
    // Engine::collections().  V8 calls both on the engine's own thread, one
    // pair for a collection, and never one pair inside another.  The marking
    // in steps has a type of its own and is not asked for.
    const v8::GCType collections = v8::GCType(v8::kGCTypeScavenge | v8::kGCTypeMinorMarkSweep | v8::kGCTypeMarkSweepCompact);
    d->isolate->AddGCPrologueCallback(
        [](v8::Isolate *, v8::GCType, v8::GCCallbackFlags, void *data) { static_cast<Private *>(data)->collectionBegan = std::chrono::steady_clock::now(); }, d,
        collections);
    d->isolate->AddGCEpilogueCallback(
        [](v8::Isolate *, v8::GCType type, v8::GCCallbackFlags, void *data) {
            const auto elapsed = std::chrono::steady_clock::now() - static_cast<Private *>(data)->collectionBegan;
            const uint64_t microseconds = uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(elapsed).count());
            const bool full = type == v8::kGCTypeMarkSweepCompact;
            (full ? fullCollections : youngCollections).fetch_add(1, std::memory_order_relaxed);
            (full ? fullCollectionMicroseconds : youngCollectionMicroseconds).fetch_add(microseconds, std::memory_order_relaxed);
        },
        d, collections);
    // V8 stops the process when it finds no memory.  Its own message names
    // only the place ("Zone", "CodeRange"); this adds what asked and, on
    // Zephyr, which of the image's memories was full.
    d->isolate->SetOOMErrorHandler([](const char *location, const v8::OOMDetails &details) {
        // Engines on other threads often find no memory at the same moment.
        // Only the first one reports, so that its lines stay readable; V8
        // stops the process when this function returns.
        static std::atomic_flag reported;
        if (reported.test_and_set())
            for (;;)
                std::this_thread::sleep_for(std::chrono::hours(1));
        std::fprintf(stderr, "engine: V8 found no memory in %s (%s%s%s)\n", location, details.is_heap_oom ? "the JavaScript heap" : "outside the JavaScript heap",
                     details.detail ? ", " : "", details.detail ? details.detail : "");
        // Zones are V8's work memory for parsing and compiling; they come from
        // malloc.  A compiler's thread works for any engine, so every engine
        // is listed.  The figures are read from other engines' threads while
        // those run: V8 keeps them in atomic counters, and the process stops
        // after this anyway.
        const v8::Isolate *current = v8::Isolate::TryGetCurrent();
        platform->forEachIsolate([current](v8::Isolate *isolate) {
            v8::HeapStatistics statistics;
            isolate->GetHeapStatistics(&statistics);
            std::fprintf(stderr, "engine: %s engine's zones: %zu KB in use, at most %zu KB; its heap %zu KB in use, and %zu KB outside it\n",
                         isolate == current ? "this" : "another", statistics.malloced_memory() >> 10, statistics.peak_malloced_memory() >> 10,
                         statistics.used_heap_size() >> 10, statistics.external_memory() >> 10);
        });
        std::fprintf(stderr, "engine: all engines' ArrayBuffers: %zu KB in use, at most %zu KB\n", arrayBufferBytes.load(std::memory_order_relaxed) >> 10,
                     arrayBufferBytesMost.load(std::memory_order_relaxed) >> 10);
#if defined(__ZEPHYR__)
        ewgl_print_memory();
#endif
    });
    d->isolate->SetData(0, d);
    d->codeCacheDirectory = options.codeCacheDirectory;
    d->post = options.post;
    d->isolate->SetMicrotasksPolicy(v8::MicrotasksPolicy::kExplicit);
    d->isolate->SetPromiseRejectCallback(Private::promiseRejected);
    d->isolate->SetHostImportModuleDynamicallyCallback(Private::importDynamically);
    d->isolate->SetHostInitializeImportMetaObjectCallback(Private::initializeImportMeta);
    d->isolate->SetCaptureStackTraceForUncaughtExceptions(true, 32);
    v8::Isolate::Scope isolateScope(d->isolate);
    v8::HandleScope scope(d->isolate);
    d->context.Reset(d->isolate, v8::Context::New(d->isolate));
    if (options.cpuProfile)
        engine->startCpuProfile();
    return engine;
}

Engine::~Engine()
{
    *m_d->alive = false;
    m_d->measureCompilerMemory(true);
    m_d->uncached.clear();
    m_d->uncachedModules.clear();
    m_d->modulesByHash.clear();
    m_d->modules.clear();
    m_d->importHook.Reset();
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
    {
        const std::lock_guard lock(isolatesMutex);
        std::erase(isolates, m_d->isolate);
    }
    m_d->isolate->Dispose();
    platform->remove(m_d->isolate);
}

std::string Engine::version() const
{
    return std::string("V8 ") + v8::V8::GetVersion();
}

std::expected<Value, JsError> Engine::evaluate(std::string_view source, std::string_view name, int line)
{
    Private::Scope scope(m_d.get());
    v8::Isolate *isolate = m_d->isolate;
    v8::TryCatch tryCatch(isolate);
    v8::ScriptOrigin origin(newString(isolate, name), line);
    v8::Local<v8::Script> script;
    v8::Local<v8::Value> result;
    // A script inside a document is not kept: what is stored is found by the
    // text alone, and the same text at another line is another script.
    if (source.size() < codecache::smallest || m_d->codeCacheDirectory.empty() || line != 0) {
        if (!v8::Script::Compile(scope.context, newString(isolate, source), &origin).ToLocal(&script)
            || !script->Run(scope.context).ToLocal(&result))
            return std::unexpected(m_d->error(scope.context, tryCatch));
        return m_d->wrap(result);
    }
    const std::string key = codecache::key(source);
    const codecache::Data data = codecache::load(m_d->codeCacheDirectory, key);
    // The source owns the object, not the bytes, which `data` keeps until the script is compiled.
    v8::ScriptCompiler::Source compiled(
        newString(isolate, source), origin,
        data ? new v8::ScriptCompiler::CachedData(data->bytes, int(data->size), v8::ScriptCompiler::CachedData::BufferNotOwned) : nullptr);
    v8::Local<v8::UnboundScript> unbound;
    if (!v8::ScriptCompiler::CompileUnboundScript(isolate, &compiled, data ? v8::ScriptCompiler::kConsumeCodeCache : v8::ScriptCompiler::kNoCompileOptions)
             .ToLocal(&unbound))
        return std::unexpected(m_d->error(scope.context, tryCatch));
    // Refused (another V8, other flags): V8 has compiled the text instead.
    const bool refused = data && compiled.GetCachedData() && compiled.GetCachedData()->rejected;
    if (refused)
        codecache::forget(key);
    if (!unbound->BindToCurrentContext()->Run(scope.context).ToLocal(&result))
        return std::unexpected(m_d->error(scope.context, tryCatch));
    if ((!data || refused) && m_d->post) {
        // Not now: the functions V8 compiles as the script runs belong into
        // it, and the start of a map is no time for writing files.
        const int id = m_d->nextUncached++;
        m_d->uncached[id].Reset(isolate, unbound);
        m_d->post([d = m_d.get(), alive = m_d->alive, id, key] {
            if (!*alive)
                return;
            Private::Scope scope(d);
            const auto found = d->uncached.find(id);
            if (found == d->uncached.end())
                return;
            const std::unique_ptr<v8::ScriptCompiler::CachedData> made(v8::ScriptCompiler::CreateCodeCache(found->second.Get(d->isolate)));
            d->uncached.erase(found);
            if (made && made->length > 0)
                codecache::store(d->codeCacheDirectory, key, made->data, size_t(made->length));
        }, 10000);
    }
    return m_d->wrap(result);
}

// ------------------------------------------------------------- modules

Engine::Private::ModuleRecord *Engine::Private::recordOf(v8::Local<v8::Module> module)
{
    const auto range = modulesByHash.equal_range(module->GetIdentityHash());
    for (auto it = range.first; it != range.second; ++it) {
        if (it->second->module == module)
            return it->second;
    }
    return nullptr;
}

v8::MaybeLocal<v8::Module> Engine::Private::resolveModule(v8::Local<v8::Context> context, v8::Local<v8::String> specifier, v8::Local<v8::FixedArray>,
                                                          v8::Local<v8::Module> referrer)
{
    v8::Isolate *isolate = v8::Isolate::GetCurrent();
    auto *d = static_cast<Private *>(isolate->GetData(0));
    const v8::String::Utf8Value text(isolate, specifier);
    const std::string name(*text ? *text : "", size_t(text.length()));
    const ModuleRecord *from = d->recordOf(referrer);
    if (from) {
        const auto resolved = d->moduleResolutions.find(from->url + "\n" + name);
        if (resolved != d->moduleResolutions.end()) {
            const auto found = d->modules.find(resolved->second);
            if (found != d->modules.end())
                return found->second->module.Get(isolate);
        }
    }
    isolate->ThrowException(v8::Exception::TypeError(
        newString(isolate, "The module \"" + name + "\" imported by " + (from ? from->url : std::string("a module")) + " was not loaded")));
    (void)context;
    return {};
}

v8::MaybeLocal<v8::Promise> Engine::Private::importDynamically(v8::Local<v8::Context> context, v8::Local<v8::Data>, v8::Local<v8::Value> resourceName,
                                                               v8::Local<v8::String> specifier, v8::Local<v8::FixedArray>)
{
    v8::Isolate *isolate = v8::Isolate::GetCurrent();
    auto *d = static_cast<Private *>(isolate->GetData(0));
    v8::Local<v8::Promise::Resolver> resolver;
    if (!v8::Promise::Resolver::New(context).ToLocal(&resolver))
        return {};
    v8::TryCatch tryCatch(isolate);
    v8::Local<v8::Value> result;
    if (d->importHook.IsEmpty()) {
        resolver->Reject(context, v8::Exception::TypeError(newString(isolate, "import() is not available here"))).Check();
    } else {
        v8::Local<v8::Value> args[] = {specifier, resourceName};
        if (d->importHook.Get(isolate)->Call(context, v8::Undefined(isolate), 2, args).ToLocal(&result))
            resolver->Resolve(context, result).Check(); // a promise: the result follows it
        else if (tryCatch.HasCaught() && tryCatch.CanContinue())
            resolver->Reject(context, tryCatch.Exception()).Check();
        else
            return {};
    }
    return resolver->GetPromise();
}

void Engine::Private::initializeImportMeta(v8::Local<v8::Context> context, v8::Local<v8::Module> module, v8::Local<v8::Object> meta)
{
    v8::Isolate *isolate = v8::Isolate::GetCurrent();
    auto *d = static_cast<Private *>(isolate->GetData(0));
    if (const ModuleRecord *record = d->recordOf(module))
        meta->CreateDataProperty(context, newString(isolate, "url"), newString(isolate, record->metaUrl.empty() ? record->url : record->metaUrl)).Check();
}

std::expected<std::vector<std::string>, JsError> Engine::compileModule(std::string_view source, std::string_view url, const InlineModule *inlineOf)
{
    Private::Scope scope(m_d.get());
    v8::Isolate *isolate = m_d->isolate;
    v8::TryCatch tryCatch(isolate);
    const std::string address(url);
    v8::Local<v8::Module> module;
    const auto known = m_d->modules.find(address);
    if (known != m_d->modules.end()) {
        module = known->second->module.Get(isolate);
    } else {
        const v8::ScriptOrigin origin(newString(isolate, inlineOf ? std::string_view(inlineOf->name) : url), inlineOf ? inlineOf->line : 0, 0, false, -1,
                                      v8::Local<v8::Value>(), false, false, true);
        // As for a classic script, a module inside a document is not kept.
        const bool cache = source.size() >= codecache::smallest && !m_d->codeCacheDirectory.empty() && !inlineOf;
        // Not the key of the same text compiled as a classic script.
        const std::string key = cache ? codecache::key(source) + "-m" : std::string();
        const codecache::Data data = cache ? codecache::load(m_d->codeCacheDirectory, key) : codecache::Data();
        v8::ScriptCompiler::Source compiled(
            newString(isolate, source), origin,
            data ? new v8::ScriptCompiler::CachedData(data->bytes, int(data->size), v8::ScriptCompiler::CachedData::BufferNotOwned) : nullptr);
        if (!v8::ScriptCompiler::CompileModule(isolate, &compiled, data ? v8::ScriptCompiler::kConsumeCodeCache : v8::ScriptCompiler::kNoCompileOptions)
                 .ToLocal(&module))
            return std::unexpected(m_d->error(scope.context, tryCatch));
        const bool refused = data && compiled.GetCachedData() && compiled.GetCachedData()->rejected;
        if (refused)
            codecache::forget(key);
        auto record = std::make_unique<Private::ModuleRecord>();
        record->url = address;
        if (inlineOf)
            record->metaUrl = inlineOf->metaUrl;
        record->module.Reset(isolate, module);
        m_d->modulesByHash.emplace(module->GetIdentityHash(), record.get());
        m_d->modules.emplace(address, std::move(record));
        if (cache && (!data || refused) && m_d->post) {
            // As for a classic script: later, with the functions compiled while it ran.
            const int id = m_d->nextUncached++;
            m_d->uncachedModules[id].Reset(isolate, module->GetUnboundModuleScript());
            m_d->post([d = m_d.get(), alive = m_d->alive, id, key] {
                if (!*alive)
                    return;
                Private::Scope scope(d);
                const auto found = d->uncachedModules.find(id);
                if (found == d->uncachedModules.end())
                    return;
                const std::unique_ptr<v8::ScriptCompiler::CachedData> made(v8::ScriptCompiler::CreateCodeCache(found->second.Get(d->isolate)));
                d->uncachedModules.erase(found);
                if (made && made->length > 0)
                    codecache::store(d->codeCacheDirectory, key, made->data, size_t(made->length));
            }, 10000);
        }
    }
    std::vector<std::string> specifiers;
    v8::Local<v8::FixedArray> requests = module->GetModuleRequests();
    for (int i = 0; i < requests->Length(); ++i) {
        const v8::String::Utf8Value text(isolate, requests->Get(i).As<v8::ModuleRequest>()->GetSpecifier());
        specifiers.emplace_back(*text ? *text : "", size_t(text.length()));
    }
    return specifiers;
}

bool Engine::hasModule(std::string_view url) const
{
    return m_d->modules.contains(std::string(url));
}

void Engine::resolveModule(std::string_view referrer, std::string_view specifier, std::string_view url)
{
    m_d->moduleResolutions[std::string(referrer) + "\n" + std::string(specifier)] = std::string(url);
}

std::expected<Value, JsError> Engine::evaluateModule(std::string_view url)
{
    Private::Scope scope(m_d.get());
    v8::Isolate *isolate = m_d->isolate;
    v8::TryCatch tryCatch(isolate);
    const auto found = m_d->modules.find(std::string(url));
    if (found == m_d->modules.end())
        return std::unexpected(JsError{"TypeError: the module " + std::string(url) + " was not loaded", {}, {}});
    v8::Local<v8::Module> module = found->second->module.Get(isolate);
    if (module->GetStatus() == v8::Module::kErrored)
        return std::unexpected(m_d->error(scope.context, module->GetException()));
    v8::Local<v8::Value> result;
    if (!module->InstantiateModule(scope.context, Private::resolveModule).FromMaybe(false) || !module->Evaluate(scope.context).ToLocal(&result))
        return std::unexpected(m_d->error(scope.context, tryCatch));
    return m_d->wrap(result);
}

Value Engine::moduleNamespace(std::string_view url)
{
    Private::Scope scope(m_d.get());
    const auto found = m_d->modules.find(std::string(url));
    if (found == m_d->modules.end())
        return Value();
    v8::Local<v8::Module> module = found->second->module.Get(m_d->isolate);
    if (module->GetStatus() < v8::Module::kInstantiated)
        return Value();
    return m_d->wrap(module->GetModuleNamespace());
}

void Engine::setImportHook(const Value &function)
{
    Private::Scope scope(m_d.get());
    v8::Local<v8::Value> value = local(m_d->isolate, function);
    if (value->IsFunction())
        m_d->importHook.Reset(m_d->isolate, value.As<v8::Function>());
    else
        m_d->importHook.Reset();
}

void Engine::memoryPressure(bool critical)
{
    // The critical count first: an engine that sees the new call then also
    // sees that it is critical.
    if (critical)
        memoryPressureCriticalCalls.fetch_add(1, std::memory_order_relaxed);
    memoryPressureCalls.fetch_add(1, std::memory_order_relaxed);
}

void Engine::memoryPressureNow(bool critical)
{
    // From another thread V8 asks the isolate's thread to interrupt its
    // script and posts a task to it; whichever comes first collects (at once,
    // or it starts a collection in steps) and sets the level back to none.
    // A call that is not critical while a critical one still waits makes it
    // a collection in steps; the watch asks again when the use grows.
    const std::lock_guard lock(isolatesMutex);
    for (v8::Isolate *isolate : isolates)
        isolate->MemoryPressureNotification(critical ? v8::MemoryPressureLevel::kCritical : v8::MemoryPressureLevel::kModerate);
}

bool Engine::collectGarbageNow()
{
    if (m_d->collectedNow)
        return false;
    m_d->collectedNow = true;
    Private::Scope scope(m_d.get());
    // On the isolate's thread V8 collects inside the call, all that it can,
    // and runs the natives' finalizers before it returns.
    m_d->isolate->MemoryPressureNotification(v8::MemoryPressureLevel::kCritical);
    m_d->isolate->MemoryPressureNotification(v8::MemoryPressureLevel::kNone);
    return true;
}

Engine::ArrayBufferMemory Engine::arrayBufferMemory()
{
    return {arrayBufferBytes.load(std::memory_order_relaxed), arrayBufferBytesMost.load(std::memory_order_relaxed)};
}

Engine::CompilerMemory Engine::compilerMemory()
{
    return {compilerCodeBytes.load(std::memory_order_relaxed), compilerCodeBytesMost.load(std::memory_order_relaxed),
            compilerZoneBytes.load(std::memory_order_relaxed), compilerZoneBytesMost.load(std::memory_order_relaxed)};
}

Engine::Collections Engine::collections()
{
    return {youngCollections.load(std::memory_order_relaxed), fullCollections.load(std::memory_order_relaxed),
            youngCollectionMicroseconds.load(std::memory_order_relaxed), fullCollectionMicroseconds.load(std::memory_order_relaxed)};
}

// On the engine's own thread.  `gone`: the engine ends, and takes its part
// out of the sums.
void Engine::Private::measureCompilerMemory(bool gone)
{
    size_t code = 0, zones = 0;
    if (!gone) {
        const auto now = std::chrono::steady_clock::now();
        if (now - compilerMeasured < std::chrono::milliseconds(50))
            return;
        compilerMeasured = now;
        v8::HeapStatistics statistics;
        isolate->GetHeapStatistics(&statistics);
        code = statistics.total_heap_size_executable();
        zones = statistics.malloced_memory();
    }
    replaceInSum(compilerCodeBytes, compilerCodeBytesMost, compilerCode, code);
    replaceInSum(compilerZoneBytes, compilerZoneBytesMost, compilerZones, zones);
    compilerCode = code;
    compilerZones = zones;
}

void Engine::runMicrotasks()
{
    Private::Scope scope(m_d.get());
    m_d->measureCompilerMemory();
    m_d->collectedNow = false;
    // Pressure is noticed inside an allocation, maybe on another thread, where
    // no collection can start; the end of a task is the first point on this
    // engine's own thread.  A critical call runs one or two whole collections
    // here, in every engine, and such a collection keeps none of the maps
    // that optimized code needs: the code of every class without a live
    // object is thrown away and compiled again.  So a call that is not
    // critical is moderate pressure: V8 starts a collection in steps, which
    // keeps those maps (V8 patch 0017).  Then back to none: V8 would
    // otherwise keep its limits low for the rest of the run.
    if (const unsigned calls = memoryPressureCalls.load(std::memory_order_relaxed); calls != m_d->memoryPressureSeen) {
        m_d->memoryPressureSeen = calls;
        const unsigned criticalCalls = memoryPressureCriticalCalls.load(std::memory_order_relaxed);
        const bool critical = criticalCalls != m_d->memoryPressureCriticalSeen;
        m_d->memoryPressureCriticalSeen = criticalCalls;
        m_d->isolate->MemoryPressureNotification(critical ? v8::MemoryPressureLevel::kCritical : v8::MemoryPressureLevel::kModerate);
        m_d->isolate->MemoryPressureNotification(v8::MemoryPressureLevel::kNone);
    }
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

void Engine::startCpuProfile()
{
    if (m_d->profiler)
        return;
    Private::Scope scope(m_d.get());
    m_d->profiler = v8::CpuProfiler::New(m_d->isolate);
    m_d->profiler->SetSamplingInterval(500); // microseconds
    m_d->profiler->StartProfiling(newString(m_d->isolate, "ewgl"), true);
}

std::string Engine::stopCpuProfile()
{
    if (!m_d->profiler)
        return {};
    Private::Scope scope(m_d.get());
    v8::CpuProfile *profile = m_d->profiler->StopProfiling(newString(m_d->isolate, "ewgl"));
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
    v8::HeapCodeStatistics code;
    m_d->isolate->GetHeapCodeAndMetadataStatistics(&code);
    return {statistics.used_heap_size(),         statistics.total_physical_size(),     statistics.external_memory(),
            statistics.malloced_memory(),        code.external_script_source_size(),  code.bytecode_and_metadata_size(),
            code.code_and_metadata_size()};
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
    return ewgl::local(engine.d()->isolate, value);
}

} // namespace ewgl
