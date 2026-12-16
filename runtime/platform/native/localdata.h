// Map data that comes with the device instead of over the network: a style,
// its tiles, glyphs and sprites packed into one block of memory (made by
// zephyr/map-quick/tools/mkpack.py).  LocalDataHttpClient answers the
// requests for those files from it and hands every other request to the
// client it wraps.
//
// The block (little-endian):
//   0   "MBRTDATA"
//   8   u32 version (1)       12  u32 number of files
//   16  u64 size of the block 24  u32 CRC-32 of the bytes from 32 to the end
//   28  u32 0
//   32  per file: u32 path length, u32 0, u64 offset, u64 size, the path
//       padded with zeros to a multiple of 8
//   then the files' bytes, each at its offset from the start of the block.
// A path is the part of the URL after LocalData::urlPrefix, without a query.

#pragma once

#include "platform/eventloop.h"
#include "platform/httpclient.h"
#include "platform/native/offlinehttpclient.h"

#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>

namespace ewgl {

class LocalData {
public:
    // The URLs the files are known by.  .invalid never resolves (RFC 2606),
    // so a request that escapes to the network fails instead of fetching.
    static constexpr std::string_view urlPrefix = "https://local-data.invalid/";

    // Reads a block at `data` of at most `available` bytes.  Returns an empty
    // string when it is usable, otherwise what is wrong with it.  The block
    // must stay where it is while this object is used.
    std::string open(const uint8_t *data, uint64_t available)
    {
        m_files.clear();
        if (available < 32 || std::memcmp(data, "MBRTDATA", 8) != 0)
            return "no data block";
        if (read32(data + 8) != 1)
            return "unknown version";
        const uint32_t count = read32(data + 12);
        const uint64_t size = read64(data + 16);
        if (size < 32 || size > available)
            return "the block is larger than the memory given for it";
        if (crc32(data + 32, size - 32) != read32(data + 24))
            return "the block is damaged (CRC-32 mismatch)";
        uint64_t at = 32;
        for (uint32_t i = 0; i < count; ++i) {
            if (at + 24 > size)
                return "the file list runs past the block";
            const uint32_t length = read32(data + at);
            const uint64_t offset = read64(data + at + 8), bytes = read64(data + at + 16);
            if (at + 24 + length > size || offset > size || bytes > size - offset)
                return "a file runs past the block";
            m_files.emplace(std::string_view(reinterpret_cast<const char *>(data + at + 24), length),
                            std::string_view(reinterpret_cast<const char *>(data + offset), bytes));
            at += 24 + ((uint64_t(length) + 7) & ~uint64_t(7));
        }
        m_size = size;
        return {};
    }

    size_t fileCount() const { return m_files.size(); }
    uint64_t size() const { return m_size; }

    // The bytes of the file `url` names, or nullptr when the block has none.
    const std::string_view *find(std::string_view url) const
    {
        if (url.substr(0, urlPrefix.size()) != urlPrefix)
            return nullptr;
        url.remove_prefix(urlPrefix.size());
        url = url.substr(0, url.find_first_of("?#"));
        // Paths are stored as they are on disk; a URL escapes some characters
        // (Mapbox GL JS asks for "fonts/Noto%20Sans%20Regular/0-255.pbf").
        std::string decoded;
        if (url.find('%') != std::string_view::npos) {
            decoded.reserve(url.size());
            for (size_t i = 0; i < url.size(); i++) {
                const int high = i + 2 < url.size() && url[i] == '%' ? hexDigit(url[i + 1]) : -1;
                const int low = high >= 0 ? hexDigit(url[i + 2]) : -1;
                if (low >= 0) {
                    decoded.push_back(char(high << 4 | low));
                    i += 2;
                } else {
                    decoded.push_back(url[i]);
                }
            }
            url = decoded;
        }
        const auto found = m_files.find(url);
        return found == m_files.end() ? nullptr : &found->second;
    }

    // The block the process uses, set once before any map starts.
    static const LocalData *&installed()
    {
        static const LocalData *data = nullptr;
        return data;
    }

private:
    static int hexDigit(char c)
    {
        if (c >= '0' && c <= '9')
            return c - '0';
        if (c >= 'a' && c <= 'f')
            return c - 'a' + 10;
        if (c >= 'A' && c <= 'F')
            return c - 'A' + 10;
        return -1;
    }
    static uint32_t read32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | uint32_t(p[3]) << 24; }
    static uint64_t read64(const uint8_t *p) { return read32(p) | uint64_t(read32(p + 4)) << 32; }

    // CRC-32 as zlib computes it (IEEE 802.3, reflected).
    static uint32_t crc32(const uint8_t *p, uint64_t n)
    {
        static const auto table = [] {
            struct Table { uint32_t v[256]; } t{};
            for (uint32_t i = 0; i < 256; ++i) {
                uint32_t c = i;
                for (int k = 0; k < 8; ++k)
                    c = c & 1 ? 0xedb88320u ^ (c >> 1) : c >> 1;
                t.v[i] = c;
            }
            return t;
        }();
        uint32_t c = 0xffffffffu;
        while (n--)
            c = table.v[(c ^ *p++) & 0xff] ^ (c >> 8);
        return c ^ 0xffffffffu;
    }

    std::unordered_map<std::string_view, std::string_view> m_files;
    uint64_t m_size = 0;
};

// Answers GET requests for the installed block's files (a moment later, on
// the caller's event loop, as a network answer would come); passes the
// others to `next`.
class LocalDataHttpClient : public HttpClient {
public:
    LocalDataHttpClient(EventLoop &loop, HttpClient &next) : m_loop(loop), m_next(next) {}
    ~LocalDataHttpClient() override
    {
        for (const auto &[id, request] : m_pending)
            if (request.local)
                m_loop.cancel(request.timer);
    }

    RequestId send(const HttpRequest &request, Callback done) override
    {
        const RequestId id = ++m_lastId;
        const LocalData *data = LocalData::installed();
        const std::string_view *file = data && request.method == "GET" ? data->find(request.url) : nullptr;
        if (file) {
            const EventLoop::TimerId timer = m_loop.postDelayed(0, [this, id, file, url = request.url] { answer(id, file, url); });
            m_pending.emplace(id, Pending{true, timer, 0, std::move(done)});
            return id;
        }
        m_pending.emplace(id, Pending{false, 0, 0, {}});
        const RequestId next = m_next.send(request, [this, id, done = std::move(done)](HttpResponse response) {
            m_pending.erase(id);
            done(std::move(response));
        });
        if (const auto found = m_pending.find(id); found != m_pending.end())
            found->second.next = next;
        return id;
    }

    void abort(RequestId id) override
    {
        const auto found = m_pending.find(id);
        if (found == m_pending.end())
            return;
        if (!found->second.local) {
            m_next.abort(found->second.next);
            return;
        }
        m_loop.cancel(found->second.timer);
        Callback done = std::move(found->second.done);
        m_pending.erase(found);
        m_loop.postDelayed(0, [done = std::move(done)] {
            HttpResponse response;
            response.error = "aborted";
            response.aborted = true;
            done(std::move(response));
        });
    }

private:
    struct Pending {
        bool local;
        EventLoop::TimerId timer;
        RequestId next;
        Callback done;
    };

    static std::string contentType(std::string_view url)
    {
        url = url.substr(0, url.find_first_of("?#"));
        const auto ends = [url](std::string_view tail) { return url.size() >= tail.size() && url.substr(url.size() - tail.size()) == tail; };
        if (ends(".json"))
            return "application/json";
        if (ends(".png"))
            return "image/png";
        if (ends(".pbf") || ends(".mvt"))
            return "application/x-protobuf";
        return "application/octet-stream";
    }

    void answer(RequestId id, const std::string_view *file, const std::string &url)
    {
        const auto found = m_pending.find(id);
        if (found == m_pending.end())
            return;
        Callback done = std::move(found->second.done);
        m_pending.erase(found);
        HttpResponse response;
        response.status = 200;
        response.statusText = "OK";
        response.url = url;
        response.headers = {{"content-type", contentType(url)}, {"content-length", std::to_string(file->size())}};
        response.body = std::make_shared<std::string>(*file);
        done(std::move(response));
    }

    EventLoop &m_loop;
    HttpClient &m_next;
    RequestId m_lastId = 0;
    std::unordered_map<RequestId, Pending> m_pending;
};

// The HTTP client of a device without a network, for one thread: the
// installed block's files, and for every other request the failure of a
// network that is down (OfflineHttpClient).  Each worker thread needs one of
// its own, as a module worker loads its script with it.
class OfflineLocalDataHttpClient : public HttpClient {
public:
    explicit OfflineLocalDataHttpClient(EventLoop &loop) : m_offline(loop), m_local(loop, m_offline) {}

    RequestId send(const HttpRequest &request, Callback done) override { return m_local.send(request, std::move(done)); }
    void abort(RequestId id) override { m_local.abort(id); }

private:
    OfflineHttpClient m_offline;
    LocalDataHttpClient m_local; // declared after m_offline, which it wraps
};

} // namespace ewgl
