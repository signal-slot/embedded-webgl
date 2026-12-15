// V8 on Zephyr: creates an isolate, runs a few scripts and prints what they
// give back, with the time each took.

#include <libplatform/libplatform.h>
#include <v8.h>

#include <chrono>
#include <cstdio>
#include <memory>

namespace {

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

void run(v8::Isolate *isolate, const char *name, const char *source)
{
    v8::HandleScope handles(isolate);
    v8::Local<v8::Context> context = isolate->GetCurrentContext();
    v8::TryCatch tryCatch(isolate);
    const double start = now();
    v8::Local<v8::String> text = v8::String::NewFromUtf8(isolate, source).ToLocalChecked();
    v8::Local<v8::Script> script;
    v8::Local<v8::Value> result;
    if (!v8::Script::Compile(context, text).ToLocal(&script) || !script->Run(context).ToLocal(&result)) {
        v8::String::Utf8Value error(isolate, tryCatch.Exception());
        std::printf("v8-hello: %s: exception: %s\n", name, *error ? *error : "?");
        return;
    }
    v8::String::Utf8Value value(isolate, result);
    std::printf("v8-hello: %s = %s (%.1f ms)\n", name, *value ? *value : "?", now() - start);
}

int runV8()
{
    std::printf("v8-hello: V8 %s\n", v8::V8::GetVersion());
    // -DV8_HELLO_FLAGS=--jitless runs the same scripts without the compilers.
    v8::V8::SetFlagsFromString(V8_HELLO_FLAGS);
    std::unique_ptr<v8::Platform> platform = v8::platform::NewDefaultPlatform(1);
    v8::V8::InitializePlatform(platform.get());
    if (!v8::V8::Initialize()) {
        std::printf("v8-hello: V8 did not initialize\n");
        return 1;
    }
    std::printf("v8-hello: initialized\n");

    v8::Isolate::CreateParams params;
    params.array_buffer_allocator = v8::ArrayBuffer::Allocator::NewDefaultAllocator();
    params.constraints.ConfigureDefaultsFromHeapSize(0, size_t(256) << 20);
    // The code range is real RAM on Zephyr (ConfigureDefaultsFromHeapSize asks
    // for 256 MB).
    params.constraints.set_code_range_size_in_bytes(size_t(8) << 20);
    v8::Isolate *isolate = v8::Isolate::New(params);
    {
        v8::Isolate::Scope isolateScope(isolate);
        v8::HandleScope handles(isolate);
        v8::Local<v8::Context> context = v8::Context::New(isolate);
        v8::Context::Scope contextScope(context);
        run(isolate, "sum", "1 + 2");
        run(isolate, "string", "'Zephyr ' + [1, 2, 3].map(x => x * 2).join(',')");
        run(isolate, "json", "JSON.stringify({a: [1, {b: 2}], c: 'x'})");
        run(isolate, "fib(25)", "(function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); })(25)");
        run(isolate, "fib(30)", "(function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); })(30)");
        // Code that is compiled for small integers, and then meets others: the
        // optimized code is thrown away and made again.
        run(isolate, "matrices", "function mul(a, b, r) { for (let i = 0; i < 4; ++i) for (let j = 0; j < 4; ++j) { let s = 0; for (let k = 0; k < 4; ++k) s += a[k * 4 + i] * b[j * 4 + k]; r[j * 4 + i] = s; } return r; }"
                                 "let m = [1,0,0,0, 0,1,0,0, 0,0,1,0, 1,2,3,1], q = m.slice(); for (let i = 0; i < 50000; ++i) mul(m, m, q); const ints = q.join();"
                                 "m[0] = 0.5; for (let i = 0; i < 50000; ++i) mul(m, m, q); ints + ' ' + q.join()");
        run(isolate, "typed arrays", "const f = new Float32Array(1 << 20); for (let i = 0; i < f.length; ++i) f[i] = i; f[12345]");
        run(isolate, "promise", "let r; Promise.resolve(41).then(x => r = x + 1); 'queued'");
        isolate->PerformMicrotaskCheckpoint();
        run(isolate, "promise result", "r");
        run(isolate, "gc", "let a = []; for (let i = 0; i < 200000; ++i) a.push({i, s: 'x' + i}); a = null; 'ok'");
    }
    isolate->Dispose();
    v8::V8::Dispose();
    v8::V8::DisposePlatform();
    delete params.array_buffer_allocator;
    std::printf("v8-hello: done\n");
    return 0;
}

} // namespace

int main()
{
    return runV8();
}
