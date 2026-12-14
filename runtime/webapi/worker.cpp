// Worker: a second Host on a thread of its own, and the messages between the
// two (js/45-worker.js on the creating side, js/50-worker-scope.js inside).
//
// A message is serialized on the sending thread, crosses as a SerializedValue,
// and is deserialized on the receiving thread.  Transferred ArrayBuffers
// change owner without being copied.

#include "host.h"

#include <atomic>
#include <cstdio>
#include <memory>
#include <mutex>
#include <unordered_map>

namespace ewgl {

namespace {

// What both threads see of one worker.
struct Shared {
    std::atomic<bool> terminated{false};
    // The worker's engine while it exists, for terminate().  Guarded by `mutex`.
    std::mutex mutex;
    Engine *engine = nullptr;
    // Worker thread only.
    std::unique_ptr<Host> host;
};

// Main thread only.
struct Record {
    std::shared_ptr<Shared> shared;
    std::unique_ptr<WorkerThread> thread;
    Value onMessage, onError;
    bool started = false;
    std::vector<std::shared_ptr<SerializedValue>> queued;
};

struct Workers {
    Host &host;
    std::unordered_map<uint32_t, Record> records;
    uint32_t nextId = 0;
    // False once the creating Host is gone; read and written on its thread only.
    std::shared_ptr<bool> alive = std::make_shared<bool>(true);

    explicit Workers(Host &host) : host(host) {}

    void stop(Record &record)
    {
        host.log("worker", "a worker is terminated");
        record.shared->terminated = true;
        {
            // Cut short whatever script the worker is running, so that the join below does not wait for it.
            std::lock_guard lock(record.shared->mutex);
            if (record.shared->engine)
                record.shared->engine->terminate();
        }
        record.thread.reset();
    }
};

void deliverToWorker(const std::shared_ptr<Shared> &shared, const std::shared_ptr<SerializedValue> &message)
{
    Host *host = shared->host.get();
    if (!host || shared->terminated)
        return;
    host->runTask([&] {
        auto value = host->engine().deserialize(*message);
        if (!value) {
            host->reportUncaught(value.error());
            return;
        }
        const Value args[] = {*value};
        if (auto result = host->internal().get("deliverMessage").call({}, args); !result)
            host->reportUncaught(result.error());
    });
}

} // namespace

void installWorkers(Host &host)
{
    ThreadFactory *threads = host.platform().threads;
    if (!threads)
        return; // the script half then has no Worker to offer
    Engine &engine = host.engine();
    auto workers = std::make_shared<Workers>(host);
    host.addCleanup([workers] {
        *workers->alive = false;
        for (auto &[id, record] : workers->records)
            workers->stop(record);
        workers->records.clear();
    });

    // workerCreate(name, scriptUrl, onMessage, onError, pageUrl) -> id
    host.internal().set("workerCreate", engine.function("workerCreate", [workers, threads](CallInfo &call) {
        Host &parent = workers->host;
        const uint32_t id = ++workers->nextId;
        Record &record = workers->records[id];
        record.shared = std::make_shared<Shared>();
        record.onMessage = call.arg(2);
        record.onError = call.arg(3);

        HostOptions options = parent.options();
        options.kind = HostOptions::Kind::Worker;
        options.environment.workerName = call.arg(0).toString();
        options.environment.workerScriptUrl = call.arg(1).toString();
        // The address of the page now: it is not the one the window started with when a page was loaded (Host::loadPage).
        if (call.arg(4).isString())
            options.environment.url = call.arg(4).toString();
        // The import map belongs to the window (host.h).
        options.environment.importMap.clear();
        options.environment.importMapBase.clear();

        EventLoop *parentLoop = &parent.loop();
        const std::shared_ptr<bool> alive = workers->alive;
        const std::shared_ptr<Shared> shared = record.shared;
        // Runs `task` on the creating thread, unless that side is gone or the worker was terminated.
        const auto toParent = [parentLoop, alive, shared, workers, id](std::function<void(Record &)> task) {
            parentLoop->postFromAnyThread([alive, shared, workers, id, task = std::move(task)] {
                if (!*alive || shared->terminated)
                    return;
                const auto it = workers->records.find(id);
                if (it != workers->records.end())
                    task(it->second);
            });
        };

        record.thread = threads->start(
            [shared, options, toParent, workers, graphics = parent.platform().graphics](const Platform &threadPlatform) {
                // The thread has a loop and a network of its own; painting is shared with the window.
                Platform platform = threadPlatform;
                platform.graphics = graphics;
                shared->host = std::make_unique<Host>(platform, options);
                Host &self = *shared->host;
                // The log of a worker is part of the log of its window.
                if (workers->host.onLog) {
                    const std::string name = options.environment.workerName.empty() ? "worker" : "worker " + options.environment.workerName;
                    self.onLog = [toParent, workers, name, &self](std::string_view category, const std::string &message) {
                        // The window takes it when it is free, which may be long after: say how long.
                        const double at = self.loop().timeOrigin() + self.loop().now();
                        toParent([workers, at, category = std::string(category), text = name + ": " + message](Record &) {
                            const double late = workers->host.loop().timeOrigin() + workers->host.loop().now() - at;
                            if (late < 1.0) {
                                workers->host.log(category, text);
                                return;
                            }
                            char suffix[48];
                            snprintf(suffix, sizeof suffix, " (%.1f ms before this line)", late);
                            workers->host.log(category, text + suffix);
                        });
                    };
                    char text[96];
                    snprintf(text, sizeof text, "started: engine %.1f ms, Web APIs %.1f ms", self.engineStartMs, self.webApiStartMs);
                    self.log("worker", text);
                    self.logMemory("at the start", 10000);
                }
                {
                    std::lock_guard lock(shared->mutex);
                    shared->engine = &self.engine();
                }
                // Console output and uncaught errors surface on the creating thread.
                self.onConsole = [toParent, workers](LogLevel level, const std::string &text) {
                    toParent([workers, level, text](Record &) { workers->host.onConsole(level, text); });
                };
                self.onUncaught = [toParent, workers](const JsError &error) {
                    toParent([workers, error](Record &record) {
                        Engine &engine = workers->host.engine();
                        const Value args[] = {engine.string(error.message), engine.string(error.stack)};
                        workers->host.callback(record.onError, {}, args);
                    });
                };
                self.internal().set("workerPostToParent", self.engine().function("workerPostToParent", [toParent, workers](CallInfo &call) {
                    const std::span<const Value> transfer = call.args.size() > 1 ? call.args.subspan(1) : std::span<const Value>();
                    auto message = call.engine.serialize(call.arg(0), transfer);
                    if (!message) {
                        call.throwError(message.error().message);
                        return Value();
                    }
                    toParent([workers, message = *message](Record &record) {
                        Host &parent = workers->host;
                        parent.runTask([&] {
                            auto value = parent.engine().deserialize(*message);
                            if (!value) {
                                parent.reportUncaught(value.error());
                                return;
                            }
                            const Value args[] = {*value};
                            if (auto result = record.onMessage.call({}, args); !result)
                                parent.reportUncaught(result.error());
                        });
                    });
                    return Value();
                }));
                // close(): the worker asks to be ended.  The creating thread does it.
                self.internal().set("workerClose", self.engine().function("workerClose", [toParent, workers, shared](CallInfo &) {
                    toParent([workers, shared](Record &record) {
                        workers->stop(record);
                        std::erase_if(workers->records, [&](const auto &entry) { return entry.second.shared == shared; });
                    });
                    return Value();
                }));
            },
            [shared] {
                {
                    std::lock_guard lock(shared->mutex);
                    shared->engine = nullptr;
                }
                shared->host.reset();
            });
        return call.engine.number(id);
    }));

    // workerStart(id, source): evaluates the worker's script, then releases the messages posted so far.
    host.internal().set("workerStart", engine.function("workerStart", [workers](CallInfo &call) {
        const auto it = workers->records.find(uint32_t(call.arg(0).toNumber()));
        if (it == workers->records.end())
            return Value();
        Record &record = it->second;
        const std::shared_ptr<Shared> shared = record.shared;
        record.thread->post([shared, source = call.arg(1).toString(), name = call.arg(2).toString()] {
            Host *host = shared->host.get();
            if (!host || shared->terminated)
                return;
            // The bundle is evaluated as a classic script, whatever `type` the page asked for
            // (docs/research/web-platform.md, 3.3).
            const double start = host->loop().now();
            const auto result = host->evaluate(source, name);
            if (!result && !shared->terminated)
                host->reportUncaught(result.error());
            if (host->onLog) {
                char text[96];
                snprintf(text, sizeof text, "script of %zu bytes evaluated in %.1f ms%s", source.size(), host->loop().now() - start, result ? "" : " (failed)");
                host->log("worker", text);
            }
        });
        record.started = true;
        for (const std::shared_ptr<SerializedValue> &message : record.queued)
            record.thread->post([shared, message] { deliverToWorker(shared, message); });
        record.queued.clear();
        return Value();
    }));

    // workerStartModule(id, url, mayReadFiles[, source]): the worker loads and runs its script as an ES
    // module; with `source` it has the text already.
    host.internal().set("workerStartModule", engine.function("workerStartModule", [workers](CallInfo &call) {
        const auto it = workers->records.find(uint32_t(call.arg(0).toNumber()));
        if (it == workers->records.end())
            return Value();
        Record &record = it->second;
        const std::shared_ptr<Shared> shared = record.shared;
        const bool given = call.arg(3).isString();
        record.thread->post([shared, url = call.arg(1).toString(), files = call.arg(2).toBoolean(), given, source = given ? call.arg(3).toString() : std::string()] {
            Host *host = shared->host.get();
            if (!host || shared->terminated)
                return;
            host->log("worker", "module script " + url);
            host->runTask([&] {
                const Value args[] = {host->engine().string(url), host->engine().boolean(files), given ? host->engine().string(source) : host->engine().undefined()};
                if (auto result = host->internal().get("runModuleWorker").call({}, args); !result)
                    host->reportUncaught(result.error());
            });
        });
        record.started = true;
        for (const std::shared_ptr<SerializedValue> &message : record.queued)
            record.thread->post([shared, message] { deliverToWorker(shared, message); });
        record.queued.clear();
        return Value();
    }));

    // workerPost(id, value, ...transfer)
    host.internal().set("workerPost", engine.function("workerPost", [workers](CallInfo &call) {
        const auto it = workers->records.find(uint32_t(call.arg(0).toNumber()));
        if (it == workers->records.end())
            return Value(); // terminated: the message is dropped, as in a browser
        const std::span<const Value> transfer = call.args.size() > 2 ? call.args.subspan(2) : std::span<const Value>();
        auto message = call.engine.serialize(call.arg(1), transfer);
        if (!message) {
            call.throwError(message.error().message);
            return Value();
        }
        Record &record = it->second;
        if (record.started)
            record.thread->post([shared = record.shared, message = *message] { deliverToWorker(shared, message); });
        else
            record.queued.push_back(*message);
        return Value();
    }));

    host.internal().set("workerTerminate", engine.function("workerTerminate", [workers](CallInfo &call) {
        const auto it = workers->records.find(uint32_t(call.arg(0).toNumber()));
        if (it != workers->records.end()) {
            workers->stop(it->second);
            workers->records.erase(it);
        }
        return Value();
    }));
}

} // namespace ewgl
