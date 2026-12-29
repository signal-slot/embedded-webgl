// The JavaScript engine as the rest of the runtime sees it.
//
// Web API code is written against this interface and never includes an
// engine's own headers, so that the engine can be replaced.
// The interface is deliberately small and grows with the Web APIs that
// need it.  Calls that happen thousands of times per frame (WebGL) will get a
// dedicated binding path instead of going through Value.
//
// An Engine and every Value made from it belong to the thread that created the
// Engine.

#pragma once

#include <cstddef>
#include <cstdint>
#include <expected>
#include <functional>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace ewgl {

class Engine;
struct JsError;

// The type of a native object that a JavaScript object carries (Engine::wrap).
// One static instance per type; it is compared by address.
struct NativeType {
    const char *name;
    // Whether a structured clone may carry the object to another engine.  The
    // clone shares the native object, so the object must not change once it
    // is wrapped and must be usable from any thread.
    bool cloneable = false;
};

// A strong reference to a JavaScript value.  Copies refer to the same value.
// A default-constructed Value is `undefined`.
class Value {
public:
    Value();
    ~Value();
    Value(const Value &);
    Value(Value &&) noexcept;
    Value &operator=(const Value &);
    Value &operator=(Value &&) noexcept;

    bool isUndefined() const;
    bool isNull() const;
    bool isNullish() const { return isUndefined() || isNull(); }
    bool isBoolean() const;
    bool isNumber() const;
    bool isString() const;
    bool isObject() const;
    bool isFunction() const;

    bool toBoolean() const;
    double toNumber() const;      // NaN when the conversion throws
    std::string toString() const; // UTF-8; empty when the conversion throws

    Value get(std::string_view key) const;
    void set(std::string_view key, const Value &value) const;

    // Calls this value as a function.
    std::expected<Value, JsError> call(const Value &thisValue, std::span<const Value> args = {}) const;

    // The bytes behind an ArrayBuffer or an ArrayBuffer view, without copying.
    // Empty for any other value.  Valid until the buffer is detached or collected.
    std::span<uint8_t> bytes() const;

    // The native object of a value made by Engine::wrap with this type; null
    // for anything else, and after releaseNative().
    std::shared_ptr<void> native(const NativeType &type) const;
    template <typename T> std::shared_ptr<T> native(const NativeType &type) const { return std::static_pointer_cast<T>(native(type)); }
    // Lets go of the native object now instead of when the value is collected.
    void releaseNative() const;

    struct Impl;
    explicit Value(std::shared_ptr<Impl> impl);
    const std::shared_ptr<Impl> &impl() const { return m_impl; }

private:
    std::shared_ptr<Impl> m_impl;
};

// A JavaScript exception as reported to the host.
struct JsError {
    std::string message; // "TypeError: x is not a function"
    std::string stack;   // may be empty
    // The value that was thrown, when the error comes from running script.
    // Like every Value it must stay on the engine's thread: drop it before
    // the error is handed to another thread.
    Value exception;
};

// A value in the form it travels between engines: the result of the HTML
// structured clone algorithm, together with the memory of the ArrayBuffers
// that were transferred.  It belongs to no engine and may cross threads.  It
// can be turned back into a value once.
class SerializedValue {
public:
    virtual ~SerializedValue() = default;
};

// What a native function receives.
class CallInfo {
public:
    CallInfo(Engine &engine, Value thisValue, std::span<const Value> args)
        : engine(engine), thisValue(std::move(thisValue)), args(args)
    {
    }

    Engine &engine;
    Value thisValue;
    std::span<const Value> args;

    // `undefined` when the argument is missing.
    Value arg(size_t index) const { return index < args.size() ? args[index] : Value(); }

    // Makes the call throw when the native function returns.
    void throwTypeError(std::string_view message);
    void throwRangeError(std::string_view message);
    void throwError(std::string_view message);
    // The same with a value that is at hand: an exception caught before.
    void throwValue(const Value &exception);

    bool threw() const { return m_threw; }

private:
    bool m_threw = false;
};

using NativeFunction = std::function<Value(CallInfo &)>;

struct EngineOptions {
    // File with the ICU data that Intl needs (V8: icudtl.dat).
    std::string icuDataFile;

    // Runs a task on the engine's thread after `delayMs` milliseconds.  The
    // engine calls this from any thread, for work of its own that must finish
    // on the engine's thread (for example, the result of compiling
    // WebAssembly on a background thread).  Required.
    std::function<void(std::function<void()> task, double delayMs)> post;

    // Flags for the engine itself, in its own syntax (V8: "--perf-basic-prof
    // --max-semi-space-size=1").  They apply to the whole process and only
    // the first engine's are used.  For measurements and tuning.
    std::string flags;

    // The most memory for the machine code an engine makes of the scripts; 0
    // leaves it to the engine.  On Zephyr all of it is taken at the start, for
    // the page and for each worker: 0 is 8 MB there.
    size_t codeBytes = 0;

    // A directory of the user's own where the engine keeps what it made of
    // the scripts it compiled, and reads it again at the next start instead
    // of compiling them.  Empty: nothing is kept, not in the process either.
    // The files are read as trusted.
    std::string codeCacheDirectory;

    // Samples where the engine's thread spends its time, from the creation of
    // the engine until Engine::stopCpuProfile().
    bool cpuProfile = false;
};

// The memory of an engine, in bytes.
struct MemoryUsage {
    size_t heapUsed = 0;  // live JavaScript objects
    size_t heapTotal = 0; // reserved for the JavaScript heap
    size_t external = 0;  // outside the heap but kept alive by it: ArrayBuffers, images
    size_t malloced = 0;  // allocated by the engine for itself, outside the heap
    // Parts of heapUsed: the texts of scripts, and compiled code with what describes it.
    size_t sources = 0;
    size_t bytecode = 0;
    size_t code = 0; // bytecode included
};

class Engine {
public:
    static std::unique_ptr<Engine> create(const EngineOptions &options);
    ~Engine();

    std::string version() const;

    // Evaluates a classic script.  `line`: the line of `name` at which the
    // source begins, counted from 0, for a script inside a document: stack
    // traces then give the lines of the document.
    std::expected<Value, JsError> evaluate(std::string_view source, std::string_view name, int line = 0);

    // ES modules.  The engine compiles, links and runs them; finding and
    // reading them is the work of the host (runtime/webapi/js/28-modules.js).
    //
    // Compiles `source` as the module with the address `url` and returns the
    // specifiers of its static imports, in the order of the source.
    // `inlineOf`: the module is written in a document
    // (<script type="module"> without src).  Then `url` only tells it from
    // other modules, and the document says what the module calls itself.
    struct InlineModule {
        std::string name;    // what stack traces call it: the address of the document
        int line = 0;        // the line of the document at which the source begins, from 0
        std::string metaUrl; // import.meta.url: the base address of the document
    };
    std::expected<std::vector<std::string>, JsError> compileModule(std::string_view source, std::string_view url, const InlineModule *inlineOf = nullptr);
    bool hasModule(std::string_view url) const;
    // Says which module the module `referrer` means by `specifier`.
    void resolveModule(std::string_view referrer, std::string_view specifier, std::string_view url);
    // Links the module with everything it imports, all compiled and resolved
    // before, and runs it.  The result is a promise that settles when the
    // module has run; it is the same for every call.
    std::expected<Value, JsError> evaluateModule(std::string_view url);
    // The namespace object of a module that was evaluated.
    Value moduleNamespace(std::string_view url);
    // What import() calls: function (specifier, referrer) -> promise of the
    // namespace, where `referrer` is the name of the script or the address
    // of the module that asks.
    void setImportHook(const Value &function);

    // Runs the microtask queue until it is empty.  The host calls this after
    // every task; the engine never runs microtasks on its own.
    void runMicrotasks();

    // Memory is short: every engine collects its garbage from the end of its
    // next task (in runMicrotasks), on its own thread: in steps between its
    // tasks, or with `critical` at once, before the next task.  Any thread
    // may call this, also code that runs inside an engine's own allocation:
    // it only counts the call.  For engines that share one limited store of
    // memory, where each one's own limits do not know of the others (the
    // page pool on Zephyr, zephyr/v8/application.c).
    static void memoryPressure(bool critical = true);

    // The same from a thread that is in no engine, for memory that the
    // engines do not share a limit for (the machine's, platform/memorywatch.h):
    // every engine is told at once.  One that runs script collects inside its
    // task, where the script next checks for interrupts; an idle one in a
    // task of its own.  So a page that loads in one long task collects while
    // it loads.  Not from inside an engine: V8 takes its locks here.
    static void memoryPressureNow(bool critical = true);

    // Collects this engine's garbage at once and gives the memory back, on
    // the engine's thread; a native function may call it.  For memory that
    // is needed now: what memoryPressure() asks for comes too late for the
    // allocation that has just failed.  Once in a task: a page that loads
    // in one task and fails a hundred allocations would spend a second in
    // each of them on a board, for garbage that the first call has taken.
    // Answers whether it collected.
    bool collectGarbageNow();

    // The memory of all ArrayBuffers of every engine, in bytes.  It comes from
    // malloc and is outside V8's heap limits.
    struct ArrayBufferMemory {
        size_t inUse = 0, most = 0;
    };
    static ArrayBufferMemory arrayBufferMemory();

    // What V8's compilers hold for every engine, in bytes, as each engine
    // last measured it (at the end of a task, at most every 50 ms): the
    // machine code they made (in V8's code range), and the zones, their work
    // memory, which comes from malloc and is outside V8's heap limits.
    struct CompilerMemory {
        size_t code = 0, codeMost = 0, zones = 0, zonesMost = 0;
    };
    static CompilerMemory compilerMemory();

    // The garbage collections of every engine since the program started:
    // how many there were, and for how long they stopped their engine's
    // thread, in microseconds (from V8's call before a collection to its
    // call after it).  `young` are the collections of new objects only,
    // `full` the ones of a whole heap.  The marking that V8 does in steps
    // between an engine's tasks, before a full collection, is not in these
    // times; neither is the work of V8's helper threads.
    struct Collections {
        unsigned young = 0, full = 0;
        uint64_t youngMicroseconds = 0, fullMicroseconds = 0;
    };
    static Collections collections();

    Value global();
    Value undefined();
    Value null();
    Value boolean(bool value);
    Value number(double value);
    Value string(std::string_view utf8);
    Value object();
    Value function(std::string_view name, NativeFunction function);

    // An object that carries `native`.  The native object is released when the
    // object is collected, and at the latest with the engine.  `bytes` tells
    // the garbage collector how much memory the native object holds.
    Value wrap(std::shared_ptr<void> native, const NativeType &type, size_t bytes = 0);

    // An object that script code marks as its own kind of host object (for
    // example ImageData): a structured clone hands it to the hooks below
    // instead of copying its properties.
    Value scriptHostObject();

    // How structured clone treats host objects.
    //   write(object) -> a value that can be cloned; called for a script host object.
    //   read(object, value, typeName) makes `object`, which the receiver
    //   already has, what it stands for.  For a script host object `value` is
    //   what write() returned and typeName is undefined; for a wrapped native
    //   object of a cloneable type `value` is undefined and typeName is
    //   NativeType::name.  It runs after the whole value has been read.
    void setCloneHooks(const Value &write, const Value &read);

    // Structured clone, first half.  The ArrayBuffers in `transfer` are moved
    // rather than copied: they are detached here and their memory arrives with
    // the result.  A wrapped native object of a cloneable type in `transfer`
    // loses its native object here.  Fails with a DataCloneError for values
    // that cannot be cloned.
    std::expected<std::shared_ptr<SerializedValue>, JsError> serialize(const Value &value, std::span<const Value> transfer = {});

    // Structured clone, second half: a value in this engine.
    std::expected<Value, JsError> deserialize(SerializedValue &serialized);

    // Begins to sample where the engine's thread spends its time, when
    // EngineOptions::cpuProfile did not begin it already.
    void startCpuProfile();

    // Ends the profile that EngineOptions::cpuProfile or startCpuProfile() began and returns it in
    // the .cpuprofile format (JSON) that Chrome DevTools and other tools
    // load.  Empty when no profile is running.
    std::string stopCpuProfile();

    MemoryUsage memoryUsage() const;

    // Stops JavaScript that is running in this engine, from any thread.  The
    // running script ends with an exception that it cannot catch.
    void terminate();

    // An ArrayBuffer over memory the host owns, without copying.  `release`
    // runs when the engine no longer needs the memory, on any thread.
    Value arrayBuffer(void *data, size_t size, std::function<void()> release);

    // Called for an exception that nothing caught: a rejected promise without
    // a handler.
    std::function<void(const JsError &)> onUnhandledRejection;

    struct Private;
    Private *d() const { return m_d.get(); }

private:
    Engine();
    std::unique_ptr<Private> m_d;
};

} // namespace ewgl
