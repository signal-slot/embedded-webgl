// The blob: URLs of URL.createObjectURL, kept where a window and its workers
// all reach them (HostOptions::objectUrls).  The scripts (js/20-url.js) mint
// the addresses; this keeps a copy of the bytes, which a blob never changes.

#include "host.h"

#include <cstring>

namespace mbrt {

void ObjectUrls::add(const std::string &url, Entry entry)
{
    std::lock_guard lock(m_mutex);
    m_entries[url] = std::move(entry);
}

void ObjectUrls::remove(const std::string &url)
{
    std::lock_guard lock(m_mutex);
    m_entries.erase(url);
}

std::optional<ObjectUrls::Entry> ObjectUrls::find(const std::string &url) const
{
    std::lock_guard lock(m_mutex);
    const auto found = m_entries.find(url);
    if (found == m_entries.end())
        return std::nullopt;
    return found->second;
}

void ObjectUrls::forget(const void *owner)
{
    std::lock_guard lock(m_mutex);
    std::erase_if(m_entries, [owner](const auto &entry) { return entry.second.owner == owner; });
}

void installObjectUrls(Host &host)
{
    Engine &engine = host.engine();
    const std::shared_ptr<ObjectUrls> urls = host.options().objectUrls;
    const Value internal = host.internal();

    // objectUrlAdd(url, bytes, type): `bytes` is an ArrayBuffer view, copied.
    internal.set("objectUrlAdd", engine.function("objectUrlAdd", [urls, &host](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(1).bytes();
        urls->add(call.arg(0).toString(),
                  {std::make_shared<const std::vector<uint8_t>>(bytes.begin(), bytes.end()), call.arg(2).toString(), &host});
        return Value();
    }));
    internal.set("objectUrlRevoke", engine.function("objectUrlRevoke", [urls](CallInfo &call) {
        urls->remove(call.arg(0).toString());
        return Value();
    }));
    // objectUrlFind(url) -> {bytes: ArrayBuffer (a copy of its own), type}, or null.
    internal.set("objectUrlFind", engine.function("objectUrlFind", [urls](CallInfo &call) {
        const std::optional<ObjectUrls::Entry> entry = urls->find(call.arg(0).toString());
        if (!entry)
            return call.engine.null();
        const size_t size = entry->bytes->size();
        auto *copy = new uint8_t[size ? size : 1];
        if (size)
            memcpy(copy, entry->bytes->data(), size);
        Value result = call.engine.object();
        result.set("bytes", call.engine.arrayBuffer(copy, size, [copy] { delete[] copy; }));
        result.set("type", call.engine.string(entry->type));
        return result;
    }));
}

} // namespace mbrt
