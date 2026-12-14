// Web Audio: the native half of runtime/webapi/js/37-webaudio.js.
//
// The audio graph and all signal processing are a library in Rust (src/,
// with the C interface ewgl_webaudio.h).  This file is only the way there,
// and the tie between a context and the device that plays it:
//
//   internal.audio.create(...)        a context, with its sink when it plays in real time
//   internal.audio.call(context, op, ...)   one operation of that library
//   internal.audio.start/stop/close(context)   the sink of the context: the device
//
// The script decides everything else: which classes exist, what a call
// checks, what a promise resolves with.

#include "host.h"
#include "platform/audio.h"
#include "webaudio/ewgl_webaudio.h"

#include <algorithm>
#include <atomic>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace ewgl {

namespace {

struct Module;

// One AudioContext or OfflineAudioContext of the page.
struct Context : AudioSource {
    ~Context() override { close(); }

    // The audio thread of the sink.
    void render(float *out, size_t frames) override
    {
        ewa_render(context, out, frames, uint32_t(channels));
        // For tests: keep what was played, until the store is full.  This
        // thread is the only one that writes, and what it wrote stays.
        const size_t have = captured.load(std::memory_order_relaxed);
        const size_t count = std::min(frames * size_t(channels), capture.size() - have);
        if (count) {
            memcpy(capture.data() + have, out, count * sizeof(float));
            captured.store(have + count, std::memory_order_release);
        }
    }

    // Stops the sound and frees the graph.
    void close()
    {
        sink.reset();
        ewa_context_free(context);
        context = nullptr;
    }

    // Called by a thread of the library: the page's thread is to take the events.
    static void notify(void *user);

    ewa_context *context = nullptr;
    std::unique_ptr<AudioSink> sink; // of a real-time context
    int channels = 2;
    double sampleRate = 0;
    std::vector<float> capture;      // HostOptions::audioCaptureSeconds
    std::atomic<size_t> captured{0}; // samples in `capture`
    std::weak_ptr<Module> module;
    EventLoop *loop = nullptr;
    double number = 0; // what the script knows the context by; given to its `events` hook
};

const NativeType contextType{"AudioContext"};
// An object that only tells the garbage collector how much memory an AudioBuffer holds outside its heap.
const NativeType tokenType{"AudioBufferMemory"};

struct Module : std::enable_shared_from_this<Module> {
    explicit Module(Host &host) : host(host) {}

    Host &host;
    // Functions of the script (internal.audio.hooks): fail(name, message)
    // throws the exception of a failed call; events(number) takes the
    // events that wait in the context of that number.
    Value fail, events;
    // Every context that was made and not collected.  The contexts that play are
    // closed with the host, whatever the script still holds.
    std::vector<std::weak_ptr<Context>> contexts;

    Value create(CallInfo &info);
    Value call(CallInfo &info);
};

void Context::notify(void *user)
{
    Context *self = static_cast<Context *>(user);
    // The context is alive here: ewa_context_free() waits for this call
    // to return.  The task may run after it is gone, so it takes only the number.
    self->loop->postFromAnyThread([module = self->module, number = self->number] {
        const std::shared_ptr<Module> alive = module.lock();
        if (!alive || !alive->events.isFunction())
            return;
        const Value args[] = {alive->host.engine().number(number)};
        alive->host.callback(alive->events, {}, args);
    });
}

// create(sampleRate, channels, length, latency, number) -> {context, sampleRate, channels, latency}
// `length` 0: an AudioContext.  `sampleRate` 0 then means the rate of the
// device.  Else an OfflineAudioContext of that many frames.  `number` is
// what the `events` hook of the script gets for this context.
Value Module::create(CallInfo &info)
{
    const double length = info.arg(2).toNumber();
    auto context = std::make_shared<Context>();
    context->module = weak_from_this();
    context->loop = &host.loop();
    context->sampleRate = info.arg(0).toNumber();
    context->channels = int(info.arg(1).toNumber());
    context->number = info.arg(4).toNumber();
    double latency = 0;
    if (!(length > 0)) {
        AudioOutput::Request request;
        request.sampleRate = context->sampleRate;
        request.channels = context->channels;
        request.latency = info.arg(3).toNumber();
        // EWGL_AUDIO=null: no context of this process is heard, whatever the
        // embedder set.  tools/run-headless.sh sets it for the tests.
        const char *setting = getenv("EWGL_AUDIO");
        const bool silent = !host.options().audioOutput || (setting && !strcmp(setting, "null"));
        if (AudioOutput *output = silent ? nullptr : host.platform().audio) {
            context->sink = output->open(request, *context);
            if (!context->sink)
                host.log("audio", "the audio device cannot be opened; the context plays into nothing");
        }
        if (!context->sink)
            context->sink = makeNullAudioSink(request, *context);
        context->sampleRate = context->sink->sampleRate();
        context->channels = context->sink->channels();
        latency = context->sink->latency();
        const double seconds = host.options().audioCaptureSeconds;
        if (seconds > 0)
            context->capture.resize(size_t(seconds * context->sampleRate) * size_t(context->channels));
    }
    context->context = ewa_context_new(context->sampleRate, uint32_t(context->channels), length > 0 ? uint64_t(length) : 0, &Context::notify, context.get());
    if (!context->context) {
        info.throwError("Web Audio: the context cannot be made");
        return Value();
    }
    std::erase_if(contexts, [](const std::weak_ptr<Context> &entry) { return entry.expired(); });
    contexts.push_back(context);

    // The context lives as long as this object, which the script keeps with its AudioContext.
    Engine &engine = info.engine;
    const Value result = engine.object();
    result.set("context", engine.wrap(context, contextType));
    result.set("sampleRate", engine.number(context->sampleRate));
    result.set("channels", engine.number(context->channels));
    result.set("latency", engine.number(latency));
    return result;
}

// call(context, op, ...): each further argument is a number, or an
// ArrayBuffer or a view of one, in any order.  Undefined and null are skipped.
Value Module::call(CallInfo &info)
{
    const std::shared_ptr<Context> context = info.arg(0).native<Context>(contextType);
    if (!context || !context->context)
        return Value();
    double numberStore[8];
    ewa_span spanStore[4];
    std::vector<double> manyNumbers;
    std::vector<ewa_span> manySpans;
    const size_t count = info.args.size();
    double *numbers = numberStore;
    ewa_span *spans = spanStore;
    if (count > std::size(numberStore)) {
        manyNumbers.resize(count);
        numbers = manyNumbers.data();
    }
    if (count > std::size(spanStore)) {
        manySpans.resize(count);
        spans = manySpans.data();
    }
    size_t numberCount = 0, spanCount = 0;
    for (size_t i = 2; i < count; ++i) {
        const Value &arg = info.args[i];
        if (arg.isNumber()) {
            numbers[numberCount++] = arg.toNumber();
        } else if (arg.isBoolean()) {
            numbers[numberCount++] = arg.toBoolean() ? 1 : 0;
        } else if (arg.isObject()) {
            const std::span<uint8_t> bytes = arg.bytes();
            spans[spanCount++] = {bytes.data(), bytes.size()};
        }
    }
    ewa_result result;
    ewa_call(context->context, uint32_t(info.arg(1).toNumber()), numbers, numberCount, spans, spanCount, &result);
    switch (result.status) {
    case EWA_NUMBER:
        return info.engine.number(result.number);
    case EWA_TEXT:
        return info.engine.string(std::string_view(result.text, result.text_size));
    case EWA_EXCEPTION: {
        // The script makes the exception: a DOMException is its class.
        const std::string_view text(result.text, result.text_size);
        const size_t split = text.find('\n');
        const Value args[] = {info.engine.string(text.substr(0, split)), info.engine.string(split == std::string_view::npos ? std::string_view() : text.substr(split + 1))};
        if (const auto thrown = fail.call({}, args); !thrown)
            info.throwValue(thrown.error().exception);
        break;
    }
    default:
        break;
    }
    return Value();
}

} // namespace

// Puts `internal.audio` in place for runtime/webapi/js/37-webaudio.js:
//   names                    the operations and kinds of nodes of the library, as JSON (ewa_names())
//   create(...)              see Module::create()
//   call(context, op, ...)   one operation (ewgl_webaudio.h); see Module::call()
//   start(context), stop(context)   the sink begins or ends to ask for frames: the time of the context runs or stands
//   close(context)           frees the sink: the device is let go, the graph stays for the script
//   hooks(fail, events)      the functions of the script that this file calls
//   memory(bytes)            an object that stands for so many bytes outside the heap of the engine
void installWebAudio(Host &host)
{
    Engine &engine = host.engine();
    auto module = std::make_shared<Module>(host);
    // Before the engine goes: the values, and every context, so that no
    // audio thread and no thread of the library runs any longer.
    host.addCleanup([module] {
        module->fail = module->events = Value();
        for (const std::weak_ptr<Context> &entry : module->contexts) {
            if (const std::shared_ptr<Context> context = entry.lock())
                context->close();
        }
        module->contexts.clear();
    });
    // What the destinations of the page's contexts received (HostOptions::audioCaptureSeconds).
    host.audioCapture = [module] {
        std::vector<Host::AudioCapture> result;
        for (const std::weak_ptr<Context> &entry : module->contexts) {
            const std::shared_ptr<Context> context = entry.lock();
            if (!context || context->capture.empty())
                continue;
            const size_t count = context->captured.load(std::memory_order_acquire);
            result.push_back({context->sampleRate, context->channels, std::vector<float>(context->capture.begin(), context->capture.begin() + ptrdiff_t(count))});
        }
        return result;
    };

    const auto sink = [](CallInfo &info) -> AudioSink * {
        const std::shared_ptr<Context> context = info.arg(0).native<Context>(contextType);
        return context ? context->sink.get() : nullptr;
    };
    const Value audio = engine.object();
    audio.set("names", engine.string(ewa_names()));
    audio.set("create", engine.function("create", [module](CallInfo &info) { return module->create(info); }));
    audio.set("call", engine.function("call", [module](CallInfo &info) { return module->call(info); }));
    audio.set("start", engine.function("start", [sink](CallInfo &info) {
        if (AudioSink *target = sink(info))
            target->start();
        return Value();
    }));
    audio.set("stop", engine.function("stop", [sink](CallInfo &info) {
        if (AudioSink *target = sink(info))
            target->stop();
        return Value();
    }));
    audio.set("close", engine.function("close", [](CallInfo &info) {
        if (const std::shared_ptr<Context> context = info.arg(0).native<Context>(contextType))
            context->sink.reset();
        return Value();
    }));
    audio.set("hooks", engine.function("hooks", [module](CallInfo &info) {
        module->fail = info.arg(0);
        module->events = info.arg(1);
        return Value();
    }));
    audio.set("memory", engine.function("memory", [](CallInfo &info) {
        const double bytes = info.arg(0).toNumber();
        return info.engine.wrap(std::make_shared<int>(0), tokenType, bytes > 0 ? size_t(bytes) : 0);
    }));
    host.internal().set("audio", audio);
}

} // namespace ewgl
