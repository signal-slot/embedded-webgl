// v8-lab: embeds a V8 built from source (libv8_monolith.a, system libstdc++)
// and evaluates files in a bare context, the way the runtime would.
//
// Usage: v8-lab ICU_DATA_FILE PRELUDE FILE... [-e EXPR]...
//
// Globals named in the fixed stub list are recording stubs from the prelude;
// nothing here implements a Web API.

#include <libplatform/libplatform.h>
#include <v8.h>

#include <chrono>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <memory>
#include <sstream>
#include <string>
#include <vector>

namespace {

double nowMs()
{
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

std::string readFile(const std::string &path)
{
    std::ifstream file(path, std::ios::binary);
    if (!file) { fprintf(stderr, "cannot read %s\n", path.c_str()); exit(2); }
    std::ostringstream out;
    out << file.rdbuf();
    return out.str();
}

std::string toString(v8::Isolate *isolate, v8::Local<v8::Value> value)
{
    v8::String::Utf8Value utf8(isolate, value);
    return *utf8 ? std::string(*utf8, size_t(utf8.length())) : "<unprintable>";
}

// Returns false and prints the exception if evaluation throws.
bool run(v8::Isolate *isolate, v8::Local<v8::Context> context, const std::string &source, const std::string &name,
         std::string *result = nullptr, double *ms = nullptr)
{
    v8::HandleScope scope(isolate);
    v8::TryCatch tryCatch(isolate);
    v8::ScriptOrigin origin(v8::String::NewFromUtf8(isolate, name.c_str()).ToLocalChecked());
    v8::Local<v8::String> text =
        v8::String::NewFromUtf8(isolate, source.data(), v8::NewStringType::kNormal, int(source.size())).ToLocalChecked();
    const double t = nowMs();
    v8::Local<v8::Script> script;
    v8::Local<v8::Value> value;
    const bool ok = v8::Script::Compile(context, text, &origin).ToLocal(&script) && script->Run(context).ToLocal(&value);
    isolate->PerformMicrotaskCheckpoint();
    if (ms) *ms = nowMs() - t;
    if (!ok) {
        printf("  %s threw %s\n", name.c_str(), toString(isolate, tryCatch.Exception()).c_str());
        return false;
    }
    if (result) *result = toString(isolate, value);
    return true;
}

} // namespace

int main(int argc, char **argv)
{
    if (argc < 4) { fprintf(stderr, "usage: v8-lab ICU_DATA_FILE PRELUDE FILE... [-e EXPR]...\n"); return 2; }
    const bool icu = v8::V8::InitializeICU(argv[1]);
    std::unique_ptr<v8::Platform> platform = v8::platform::NewDefaultPlatform();
    v8::V8::InitializePlatform(platform.get());
    v8::V8::Initialize();
    printf("V8 %s, ICU data %s\n", v8::V8::GetVersion(), icu ? "loaded" : "NOT loaded");

    v8::Isolate::CreateParams params;
    params.array_buffer_allocator = v8::ArrayBuffer::Allocator::NewDefaultAllocator();
    v8::Isolate *isolate = v8::Isolate::New(params);
    int status = 0;
    {
        v8::Isolate::Scope isolateScope(isolate);
        v8::HandleScope scope(isolate);
        v8::Local<v8::Context> context = v8::Context::New(isolate);
        v8::Context::Scope contextScope(context);
        const std::string prelude = readFile(argv[2]);
        run(isolate, context, "var __stubNames = ['TextDecoder']; var console = {log() {}, warn() {}, error() {}};"
                              "var performance = {now() { return 0; }};", "setup");
        run(isolate, context, prelude, "prelude");

        v8::HeapStatistics before;
        isolate->GetHeapStatistics(&before);
        std::vector<std::string> expressions;
        for (int i = 3; i < argc; ++i) {
            if (std::string(argv[i]) == "-e" && i + 1 < argc) { expressions.push_back(argv[++i]); continue; }
            double ms = 0;
            const bool ok = run(isolate, context, readFile(argv[i]), argv[i], nullptr, &ms);
            printf("%s: %s, %.1f ms\n", argv[i], ok ? "OK" : "FAIL", ms);
            if (!ok) status = 1;
        }
        v8::HeapStatistics after;
        isolate->GetHeapStatistics(&after);
        printf("  heap used %.1f MB -> %.1f MB, committed %.1f MB, external %.1f MB\n", double(before.used_heap_size()) / 1048576,
               double(after.used_heap_size()) / 1048576, double(after.total_physical_size()) / 1048576,
               double(after.external_memory()) / 1048576);
        for (const std::string &expression : expressions) {
            std::string value;
            if (run(isolate, context, expression, "-e", &value))
                printf("  %s = %s\n", expression.c_str(), value.c_str());
        }
    }
    isolate->Dispose();
    v8::V8::Dispose();
    v8::V8::DisposePlatform();
    delete params.array_buffer_allocator;
    return status;
}
