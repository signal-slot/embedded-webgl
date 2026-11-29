// TextDecoder for UTF-8 and UTF-16LE, the two encodings Mapbox GL JS asks
// for.  Other labels throw a RangeError, as an unsupported label does in a
// browser.

#include "host.h"

#include <memory>
#include <string>

namespace mbrt {

namespace {

struct Decoded {
    std::string utf8;
    size_t leftover = 0; // bytes of an incomplete sequence at the end
    bool malformed = false;
};

// Checks UTF-8 the way the WHATWG decoder does and finds an incomplete
// sequence at the end.  The text itself is handed to the engine unchanged:
// V8 replaces each malformed sequence by U+FFFD when it builds the string.
Decoded scanUtf8(std::span<const uint8_t> in)
{
    Decoded out;
    size_t i = 0;
    while (i < in.size()) {
        const uint8_t b = in[i];
        size_t need = 0;
        uint8_t lower = 0x80, upper = 0xBF;
        if (b < 0x80) { ++i; continue; }
        if (b >= 0xC2 && b <= 0xDF) need = 1;
        else if (b >= 0xE0 && b <= 0xEF) { need = 2; if (b == 0xE0) lower = 0xA0; if (b == 0xED) upper = 0x9F; }
        else if (b >= 0xF0 && b <= 0xF4) { need = 3; if (b == 0xF0) lower = 0x90; if (b == 0xF4) upper = 0x8F; }
        else { out.malformed = true; ++i; continue; }
        size_t have = 0;
        bool bad = false;
        while (have < need && i + 1 + have < in.size()) {
            const uint8_t c = in[i + 1 + have];
            if (c < lower || c > upper) { bad = true; break; }
            lower = 0x80;
            upper = 0xBF;
            ++have;
        }
        if (bad) { out.malformed = true; i += 1 + have; continue; }
        if (have < need) { out.leftover = in.size() - i; break; }
        i += 1 + need;
    }
    return out;
}

void appendCodePoint(std::string &out, uint32_t c)
{
    if (c < 0x80) out += char(c);
    else if (c < 0x800) { out += char(0xC0 | (c >> 6)); out += char(0x80 | (c & 0x3F)); }
    else if (c < 0x10000) { out += char(0xE0 | (c >> 12)); out += char(0x80 | ((c >> 6) & 0x3F)); out += char(0x80 | (c & 0x3F)); }
    else { out += char(0xF0 | (c >> 18)); out += char(0x80 | ((c >> 12) & 0x3F)); out += char(0x80 | ((c >> 6) & 0x3F)); out += char(0x80 | (c & 0x3F)); }
}

Decoded utf16leToUtf8(std::span<const uint8_t> in, bool stream)
{
    Decoded out;
    out.utf8.reserve(in.size());
    const auto unit = [&](size_t i) { return uint32_t(in[i] | (in[i + 1] << 8)); };
    size_t i = 0;
    while (i + 1 < in.size()) {
        const uint32_t u = unit(i);
        if (u >= 0xD800 && u <= 0xDBFF) {
            if (i + 3 >= in.size()) {
                if (stream) break; // wait for the low surrogate
                out.malformed = true;
                appendCodePoint(out.utf8, 0xFFFD);
                i += 2;
                continue;
            }
            const uint32_t v = unit(i + 2);
            if (v >= 0xDC00 && v <= 0xDFFF) {
                appendCodePoint(out.utf8, 0x10000 + ((u - 0xD800) << 10) + (v - 0xDC00));
                i += 4;
                continue;
            }
            out.malformed = true;
            appendCodePoint(out.utf8, 0xFFFD);
            i += 2;
        } else if (u >= 0xDC00 && u <= 0xDFFF) {
            out.malformed = true;
            appendCodePoint(out.utf8, 0xFFFD);
            i += 2;
        } else {
            appendCodePoint(out.utf8, u);
            i += 2;
        }
    }
    out.leftover = in.size() - i;
    if (out.leftover && !stream) {
        out.malformed = true;
        appendCodePoint(out.utf8, 0xFFFD);
        out.leftover = 0;
    }
    return out;
}

const char script[] = R"JS((function (native) {
    'use strict';
    const labels = new Map([['utf-8', 'utf-8'], ['utf8', 'utf-8'], ['unicode-1-1-utf-8', 'utf-8'], ['utf-16le', 'utf-16le'], ['utf-16', 'utf-16le']]);
    const empty = new Uint8Array(0);
    globalThis.TextDecoder = class TextDecoder {
        #encoding; #fatal; #ignoreBOM; #pending = empty; #started = false;
        constructor(label = 'utf-8', options = {}) {
            const encoding = labels.get(String(label).trim().toLowerCase());
            if (!encoding) throw new RangeError(`Failed to construct 'TextDecoder': The encoding label provided ('${label}') is invalid.`);
            this.#encoding = encoding;
            this.#fatal = !!options.fatal;
            this.#ignoreBOM = !!options.ignoreBOM;
        }
        get encoding() { return this.#encoding; }
        get fatal() { return this.#fatal; }
        get ignoreBOM() { return this.#ignoreBOM; }
        decode(input = empty, options = {}) {
            let bytes;
            if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
            else if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) bytes = new Uint8Array(input);
            else throw new TypeError("Failed to execute 'decode' on 'TextDecoder': parameter 1 is not of type 'ArrayBuffer'.");
            const stream = !!options.stream;
            if (this.#pending.length) {
                const joined = new Uint8Array(this.#pending.length + bytes.length);
                joined.set(this.#pending);
                joined.set(bytes, this.#pending.length);
                bytes = joined;
                this.#pending = empty;
            }
            let text = native.decode(bytes, this.#encoding === 'utf-16le', this.#fatal, stream);
            const leftover = native.leftover();
            if (leftover) this.#pending = bytes.slice(bytes.length - leftover);
            if (!this.#started && text.length) {
                if (!this.#ignoreBOM && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
                this.#started = true;
            }
            if (!stream) this.#started = false;
            return text;
        }
    };
}))JS";

} // namespace

void installTextDecoder(Host &host)
{
    Engine &engine = host.engine();
    auto leftover = std::make_shared<size_t>(0);
    Value native = engine.object();
    native.set("decode", engine.function("decode", [leftover](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        const bool utf16 = call.arg(1).toBoolean(), fatal = call.arg(2).toBoolean(), stream = call.arg(3).toBoolean();
        *leftover = 0;
        Decoded decoded;
        std::string_view text;
        if (utf16) {
            decoded = utf16leToUtf8(bytes, stream);
            text = decoded.utf8;
        } else {
            decoded = scanUtf8(bytes);
            // An incomplete sequence at the end of the input is malformed unless more input may follow.
            if (decoded.leftover && !stream) {
                decoded.malformed = true;
                decoded.leftover = 0;
            }
            text = std::string_view(reinterpret_cast<const char *>(bytes.data()), bytes.size() - decoded.leftover);
        }
        if (fatal && decoded.malformed) {
            call.throwTypeError("Failed to execute 'decode' on 'TextDecoder': The encoded data was not valid.");
            return Value();
        }
        *leftover = decoded.leftover;
        return call.engine.string(text);
    }));
    native.set("leftover", engine.function("leftover", [leftover](CallInfo &call) { return call.engine.number(double(*leftover)); }));
    runInternal(host, "mbrt:TextDecoder", script, native);
    // utf8EncodeNative(string) -> ArrayBuffer; lone surrogates become U+FFFD (js/20-url.js has TextEncoder).
    host.internal().set("utf8EncodeNative", engine.function("utf8EncodeNative", [](CallInfo &call) {
        auto text = std::make_shared<std::string>(call.arg(0).toString());
        return call.engine.arrayBuffer(text->data(), text->size(), [text] {});
    }));
}

} // namespace mbrt
