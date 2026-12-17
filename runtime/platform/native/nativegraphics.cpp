// The native functions of Canvas 2D and ImageBitmap on the graphics library
// in Rust (graphics/ewgl_graphics.h).  js/29-canvas.js calls them; the Qt
// adapter has the same functions in platform/qt/qtgraphics.cpp, and the two
// must behave alike.
//
// Where the logic is: in the Rust library.  It keeps the drawing state and
// knows the rules of Canvas (colours, the `font` property, paths, text,
// images), so that each rule is in one place and is tested there.  This file
// only does what needs the JavaScript engine or the event loop:
// - it takes numbers, strings and bytes out of the JavaScript values;
// - it ties the lifetime of a native object to its JavaScript object;
// - it decodes images on other threads and calls back on the Host's thread.

#include "platform/native/nativegraphics.h"

#include "host.h"
#include "platform/native/graphics/ewgl_graphics.h"

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <new>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace ewgl {

// The threads that decode images.  They start with the first image.
class NativeGraphics::DecodeThreads {
public:
    ~DecodeThreads()
    {
        {
            std::lock_guard lock(m_mutex);
            m_stopping = true;
        }
        m_wake.notify_all();
        // What is still queued runs first: a Host may wait for it.
        for (std::thread &thread : m_threads)
            thread.join();
    }

    void run(std::function<void()> task)
    {
        {
            std::lock_guard lock(m_mutex);
            m_tasks.push_back(std::move(task));
            // One thread more while there is more work than idle threads.
            const size_t most = std::clamp<size_t>(std::thread::hardware_concurrency(), 1, 4);
            if (m_idle < m_tasks.size() && m_threads.size() < most)
                m_threads.emplace_back([this] { work(); });
        }
        m_wake.notify_one();
    }

private:
    void work()
    {
        std::unique_lock lock(m_mutex);
        while (true) {
            ++m_idle;
            m_wake.wait(lock, [this] { return m_stopping || !m_tasks.empty(); });
            --m_idle;
            if (m_tasks.empty())
                return; // stopping
            std::function<void()> task = std::move(m_tasks.front());
            m_tasks.pop_front();
            lock.unlock();
            task();
            task = nullptr; // what it holds goes away outside the lock
            lock.lock();
        }
    }

    std::mutex m_mutex;
    std::condition_variable m_wake;
    std::deque<std::function<void()>> m_tasks;
    std::vector<std::thread> m_threads;
    size_t m_idle = 0;
    bool m_stopping = false;
};

namespace {

const NativeType canvasType{"Canvas"};
const NativeType pathType{"Path2D"};
const NativeType gradientType{"CanvasGradient"};
const NativeType bitmapType{"ImageBitmap", true};

// What one Host owns.
struct Module {
    explicit Module(Host &host) : host(host) {}
    Host &host;
    std::shared_ptr<bool> alive = std::make_shared<bool>(true);
    // Decoding runs on other threads; its callbacks stay here, on the Host's thread.
    std::unordered_map<uint32_t, Value> callbacks;
    uint32_t nextId = 0;
    struct Pending {
        std::mutex mutex;
        std::condition_variable idle;
        int count = 0;
    };
    std::shared_ptr<Pending> pending = std::make_shared<Pending>();
};

// A coordinate or a size from script, kept where sums of two cannot overflow.
int32_t toInt(const Value &value)
{
    const double number = value.toNumber();
    if (!(number == number))
        return 0;
    return int32_t(std::clamp(number, -1073741824.0, 1073741824.0));
}

// Memory from the library as a string; frees it.
std::string takeString(ewgfx_bytes bytes)
{
    std::string out(reinterpret_cast<const char *>(bytes.data), bytes.size);
    ewgfx_bytes_free(bytes);
    return out;
}

// Memory from the library as an ArrayBuffer, which frees it when it is collected.
Value takeBuffer(Engine &engine, ewgfx_bytes bytes)
{
    return engine.arrayBuffer(bytes.data, bytes.size, [bytes] { ewgfx_bytes_free(bytes); });
}

ewgfx_canvas *canvasOf(CallInfo &call, size_t index = 0)
{
    const std::shared_ptr<ewgfx_canvas> canvas = call.arg(index).native<ewgfx_canvas>(canvasType);
    if (!canvas)
        call.throwTypeError("Illegal invocation");
    return canvas.get(); // the argument keeps it alive for the call
}

// The rectangle (x, y, w, h) at arguments `from`.., or null (the whole image) when they are missing.
const int32_t *rectAt(CallInfo &call, size_t from, int32_t rect[4])
{
    if (call.arg(from).isUndefined())
        return nullptr;
    for (size_t i = 0; i < 4; ++i)
        rect[i] = toInt(call.arg(from + i));
    return rect;
}

// The JavaScript object of a bitmap from the library, or null when there is none.
Value newBitmap(Engine &engine, ewgfx_bitmap *bitmap)
{
    if (!bitmap)
        return engine.null();
    size_t bytes = 0;
    ewgfx_bitmap_pixels(bitmap, &bytes);
    return engine.wrap(std::shared_ptr<ewgfx_bitmap>(bitmap, ewgfx_bitmap_free), bitmapType, bytes);
}

} // namespace

NativeGraphics::NativeGraphics() : m_threads(std::make_unique<DecodeThreads>()) {}

NativeGraphics::~NativeGraphics() = default;

void NativeGraphics::install(Host &host)
{
    Engine &engine = host.engine();
    const auto m = std::make_shared<Module>(host);
    host.addCleanup([m] {
        *m->alive = false;
        std::unique_lock lock(m->pending->mutex);
        m->pending->idle.wait(lock, [&] { return m->pending->count == 0; });
        m->callbacks.clear();
    });
    const Value api = engine.object();
    const auto def = [&](const char *name, NativeFunction function) { api.set(name, engine.function(name, std::move(function))); };

    // ---- contexts

    // create(width, height) -> canvas
    def("create", [](CallInfo &call) {
        std::shared_ptr<ewgfx_canvas> canvas(ewgfx_canvas_new(toInt(call.arg(0)), toInt(call.arg(1))), ewgfx_canvas_free);
        if (!canvas) {
            call.throwError("The canvas could not be created.");
            return Value();
        }
        const size_t bytes = ewgfx_canvas_byte_size(canvas.get());
        return call.engine.wrap(std::move(canvas), canvasType, bytes);
    });
    // resize(canvas, width, height): new pixels and the default state, as assigning canvas.width does.
    def("resize", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_resize(c, toInt(call.arg(1)), toInt(call.arg(2)));
        return Value();
    });
    def("save", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_save(c);
        return Value();
    });
    def("restore", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_restore(c);
        return Value();
    });
    // setTransform(canvas, a, b, c, d, e, f)
    def("setTransform", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call)) {
            double matrix[6];
            for (size_t i = 0; i < 6; ++i)
                matrix[i] = call.arg(i + 1).toNumber();
            ewgfx_canvas_set_transform(c, matrix);
        }
        return Value();
    });
    // set(canvas, name, value) -> the value as the getter reports it, or undefined when the value is not accepted
    def("set", [](CallInfo &call) -> Value {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return Value();
        Engine &engine = call.engine;
        const std::string key = call.arg(1).toString();
        const Value value = call.arg(2);
        const bool style = key == "fillStyle" || key == "strokeStyle";
        if (style) {
            if (const auto gradient = value.native<ewgfx_gradient>(gradientType)) {
                ewgfx_canvas_set_gradient(c, key == "strokeStyle", gradient.get());
                return value;
            }
            if (!value.isString())
                return Value();
        }
        if (key == "globalAlpha" || key == "lineWidth" || key == "miterLimit" || key == "lineDashOffset") {
            const double number = value.toNumber();
            return ewgfx_canvas_set_number(c, key.c_str(), number) ? engine.number(number) : Value();
        }
        if (key == "imageSmoothingEnabled") {
            const bool on = value.toBoolean();
            ewgfx_canvas_set_number(c, key.c_str(), on ? 1 : 0);
            return engine.boolean(on);
        }
        if (key == "lineDash") {
            std::vector<double> dash;
            const int length = int(value.get("length").toNumber());
            for (int i = 0; i < length; ++i)
                dash.push_back(value.get(std::to_string(i)).toNumber());
            return ewgfx_canvas_set_line_dash(c, dash.data(), dash.size()) ? engine.boolean(true) : Value();
        }
        // A colour, the font, or one of a few words.
        const std::string text = value.toString();
        ewgfx_bytes reported{};
        if (!ewgfx_canvas_set_string(c, key.c_str(), text.data(), text.size(), &reported))
            return Value();
        return engine.string(takeString(reported));
    });

    // ---- paths

    // newPath(other?) -> a Path2D, empty or a copy
    def("newPath", [](CallInfo &call) {
        const auto other = call.arg(0).native<ewgfx_path>(pathType);
        std::shared_ptr<ewgfx_path> path(ewgfx_path_new(other.get()), ewgfx_path_free);
        if (!path) {
            call.throwError("The path could not be created.");
            return Value();
        }
        return call.engine.wrap(std::move(path), pathType);
    });
    // path(target, op, a0..a7): one path call on a context's current path or on a Path2D.
    // False for a negative radius.
    def("path", [](CallInfo &call) {
        double a[8] = {};
        for (size_t i = 0; i < 8 && i + 2 < call.args.size(); ++i)
            a[i] = call.args[i + 2].toNumber();
        const int32_t op = toInt(call.arg(1));
        bool ok = true;
        if (const auto path = call.arg(0).native<ewgfx_path>(pathType))
            ok = ewgfx_path_op(path.get(), op, a);
        else if (ewgfx_canvas *c = canvasOf(call))
            ok = ewgfx_canvas_path_op(c, op, a);
        return call.engine.boolean(ok);
    });
    // addPath(path, other, a, b, c, d, e, f)
    def("addPath", [](CallInfo &call) {
        const auto path = call.arg(0).native<ewgfx_path>(pathType);
        const auto other = call.arg(1).native<ewgfx_path>(pathType);
        if (!path || !other) {
            call.throwTypeError("Failed to execute 'addPath' on 'Path2D': parameter 1 is not of type 'Path2D'.");
            return Value();
        }
        double matrix[6];
        for (size_t i = 0; i < 6; ++i)
            matrix[i] = call.arg(i + 2).toNumber();
        ewgfx_path_add(path.get(), other.get(), matrix);
        return Value();
    });
    def("beginPath", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_begin_path(c);
        return Value();
    });

    // ---- drawing

    // fill(canvas, path or null, evenOdd)
    def("fill", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_fill(c, call.arg(1).native<ewgfx_path>(pathType).get(), call.arg(2).toBoolean());
        return Value();
    });
    // stroke(canvas, path or null)
    def("stroke", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_stroke(c, call.arg(1).native<ewgfx_path>(pathType).get());
        return Value();
    });
    // clip(canvas, path or null, evenOdd)
    def("clip", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call))
            ewgfx_canvas_clip(c, call.arg(1).native<ewgfx_path>(pathType).get(), call.arg(2).toBoolean());
        return Value();
    });
    // rect(canvas, mode, x, y, w, h): mode 0 fillRect, 1 strokeRect, 2 clearRect
    def("rect", [](CallInfo &call) {
        if (ewgfx_canvas *c = canvasOf(call)) {
            ewgfx_canvas_rect(c, toInt(call.arg(1)), call.arg(2).toNumber(), call.arg(3).toNumber(), call.arg(4).toNumber(),
                              call.arg(5).toNumber());
        }
        return Value();
    });
    // drawImage(canvas, source, sx, sy, sw, sh, dx, dy, dw, dh): the source is a canvas or a bitmap.
    def("drawImage", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return Value();
        double rects[8];
        for (size_t i = 0; i < 8; ++i)
            rects[i] = call.arg(i + 2).toNumber();
        if (const auto bitmap = call.arg(1).native<ewgfx_bitmap>(bitmapType))
            ewgfx_canvas_draw_bitmap(c, bitmap.get(), rects);
        else if (const auto canvas = call.arg(1).native<ewgfx_canvas>(canvasType))
            ewgfx_canvas_draw_canvas(c, canvas.get(), rects);
        return Value();
    });
    // getImageData(canvas, x, y, w, h) -> ArrayBuffer of RGBA, not premultiplied; transparent outside the canvas
    def("getImageData", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return Value();
        // The JavaScript half always gives the rectangle.
        ewgfx_bytes pixels{};
        if (!ewgfx_canvas_get_image_data(c, toInt(call.arg(1)), toInt(call.arg(2)), toInt(call.arg(3)), toInt(call.arg(4)), &pixels)) {
            call.throwRangeError("Failed to execute 'getImageData': the size is out of range.");
            return Value();
        }
        return takeBuffer(call.engine, pixels);
    });
    // putImageData(canvas, bytes, width, height, dx, dy, dirtyX, dirtyY, dirtyWidth, dirtyHeight)
    def("putImageData", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const std::span<const uint8_t> bytes = call.arg(1).bytes();
        int32_t dirty[4];
        if (!ewgfx_canvas_put_image_data(c, bytes.data(), bytes.size(), toInt(call.arg(2)), toInt(call.arg(3)), toInt(call.arg(4)),
                                         toInt(call.arg(5)), rectAt(call, 6, dirty)))
            call.throwTypeError("Failed to execute 'putImageData': the image data is detached or too small.");
        return Value();
    });

    // ---- text

    // measureText(canvas, text) -> {width, left, right, ascent, descent, fontAscent, fontDescent}
    def("measureText", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const std::string text = call.arg(1).toString();
        ewgfx_text_metrics metrics{};
        ewgfx_canvas_measure_text(c, text.data(), text.size(), &metrics);
        Engine &engine = call.engine;
        const Value out = engine.object();
        out.set("width", engine.number(metrics.width));
        out.set("left", engine.number(metrics.left));
        out.set("right", engine.number(metrics.right));
        out.set("ascent", engine.number(metrics.ascent));
        out.set("descent", engine.number(metrics.descent));
        out.set("fontAscent", engine.number(metrics.font_ascent));
        out.set("fontDescent", engine.number(metrics.font_descent));
        return out;
    });
    // text(canvas, stroke, text, x, y, maxWidth?)
    def("text", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const std::string text = call.arg(2).toString();
        const double maxWidth = call.arg(5).toNumber();
        ewgfx_canvas_text(c, call.arg(1).toBoolean(), text.data(), text.size(), call.arg(3).toNumber(), call.arg(4).toNumber(),
                          call.arg(5).isUndefined() ? nullptr : &maxWidth);
        return Value();
    });

    // ---- gradients

    // gradient(radial, v0..v5) -> a CanvasGradient
    def("gradient", [](CallInfo &call) {
        double values[6];
        for (size_t i = 0; i < 6; ++i)
            values[i] = call.arg(i + 1).isUndefined() ? 0 : call.arg(i + 1).toNumber();
        std::shared_ptr<ewgfx_gradient> gradient(ewgfx_gradient_new(call.arg(0).toBoolean(), values), ewgfx_gradient_free);
        return call.engine.wrap(std::move(gradient), gradientType);
    });
    // addColorStop(gradient, offset, color) -> false when the colour cannot be parsed
    def("addColorStop", [](CallInfo &call) {
        const auto gradient = call.arg(0).native<ewgfx_gradient>(gradientType);
        const std::string color = call.arg(2).toString();
        return call.engine.boolean(gradient && ewgfx_gradient_add_stop(gradient.get(), call.arg(1).toNumber(), color.data(), color.size()));
    });

    // ---- images

    // decode(bytes, callback): callback(error) or callback(null, bitmap), in a later task.
    // The image is decoded on another thread.
    def("decode", [m, threads = m_threads.get()](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        std::vector<uint8_t> data(bytes.begin(), bytes.end());
        const uint32_t id = ++m->nextId;
        m->callbacks[id] = call.arg(1);
        {
            std::lock_guard lock(m->pending->mutex);
            ++m->pending->count;
        }
        EventLoop *loop = &m->host.loop();
        // The task must not hold `m`: its last reference would then go away on the wrong thread.
        Module *module = m.get();
        threads->run([data = std::move(data), id, loop, module, alive = m->alive, pending = m->pending] {
            ewgfx_bytes error{};
            // Shared, so that the task below can be copied; it frees the bitmap if the Host is gone.
            const std::shared_ptr<ewgfx_bitmap> bitmap(ewgfx_bitmap_decode(data.data(), data.size(), &error), ewgfx_bitmap_free);
            const std::string message = takeString(error);
            // Posted before the count drops, so the loop still exists (the cleanup waits for the count).
            loop->postFromAnyThread([bitmap, message, id, module, alive] {
                if (!*alive)
                    return;
                const auto it = module->callbacks.find(id);
                if (it == module->callbacks.end())
                    return;
                const Value callback = it->second;
                module->callbacks.erase(it);
                Engine &engine = module->host.engine();
                if (!bitmap) {
                    const Value args[] = {engine.string(message)};
                    module->host.callback(callback, {}, args);
                } else {
                    size_t size = 0;
                    ewgfx_bitmap_pixels(bitmap.get(), &size);
                    const Value args[] = {engine.null(), engine.wrap(bitmap, bitmapType, size)};
                    module->host.callback(callback, {}, args);
                }
            });
            std::lock_guard lock(pending->mutex);
            if (--pending->count == 0)
                pending->idle.notify_all();
        });
        return Value();
    });
    // bitmapInfo(bitmap) -> {width, height, straightAlpha}, or null for anything else and for a closed bitmap
    def("bitmapInfo", [](CallInfo &call) {
        const auto bitmap = call.arg(0).native<ewgfx_bitmap>(bitmapType);
        if (!bitmap)
            return call.engine.null();
        const Value out = call.engine.object();
        out.set("width", call.engine.number(ewgfx_bitmap_width(bitmap.get())));
        out.set("height", call.engine.number(ewgfx_bitmap_height(bitmap.get())));
        out.set("straightAlpha", call.engine.boolean(ewgfx_bitmap_straight_alpha(bitmap.get())));
        return out;
    });
    // bitmapSetStraightAlpha(bitmap, straight): createImageBitmap's premultiplyAlpha, right after the bitmap is made
    def("bitmapSetStraightAlpha", [](CallInfo &call) {
        if (const auto bitmap = call.arg(0).native<ewgfx_bitmap>(bitmapType))
            ewgfx_bitmap_set_straight_alpha(bitmap.get(), call.arg(1).toBoolean());
        return Value();
    });
    // bitmapFromPixels(bytes, width, height, flipY, sx?, sy?, sw?, sh?): from RGBA that is not premultiplied
    def("bitmapFromPixels", [](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        int32_t rect[4];
        return newBitmap(call.engine, ewgfx_bitmap_from_pixels(bytes.data(), bytes.size(), toInt(call.arg(1)), toInt(call.arg(2)),
                                                               call.arg(3).toBoolean(), rectAt(call, 4, rect)));
    });
    // bitmapFromCanvas(canvas, flipY, sx?, sy?, sw?, sh?)
    def("bitmapFromCanvas", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        if (!c)
            return call.engine.null();
        int32_t rect[4];
        return newBitmap(call.engine, ewgfx_bitmap_from_canvas(c, call.arg(1).toBoolean(), rectAt(call, 2, rect)));
    });
    // bitmapCrop(bitmap, flipY, sx?, sy?, sw?, sh?)
    def("bitmapCrop", [](CallInfo &call) {
        const auto bitmap = call.arg(0).native<ewgfx_bitmap>(bitmapType);
        if (!bitmap)
            return call.engine.null();
        int32_t rect[4];
        return newBitmap(call.engine, ewgfx_bitmap_crop(bitmap.get(), call.arg(1).toBoolean(), rectAt(call, 2, rect)));
    });
    // bitmapPixels(bitmap) -> ArrayBuffer of RGBA, not premultiplied.  It shares the bitmap's memory: read only.
    def("bitmapPixels", [](CallInfo &call) {
        const auto bitmap = call.arg(0).native<ewgfx_bitmap>(bitmapType);
        if (!bitmap)
            return call.engine.null();
        size_t size = 0;
        const uint8_t *pixels = ewgfx_bitmap_pixels(bitmap.get(), &size);
        // The buffer keeps the bitmap alive.
        return call.engine.arrayBuffer(const_cast<uint8_t *>(pixels), size, [bitmap] {});
    });
    // canvasPixels(canvas) -> ArrayBuffer of premultiplied RGBA, a copy
    def("canvasPixels", [](CallInfo &call) {
        ewgfx_canvas *c = canvasOf(call);
        ewgfx_bytes pixels{};
        if (!c || !ewgfx_canvas_pixels(c, &pixels))
            return call.engine.null();
        return takeBuffer(call.engine, pixels);
    });
    // close(bitmap)
    def("close", [](CallInfo &call) {
        if (call.arg(0).native(bitmapType))
            call.arg(0).releaseNative();
        return Value();
    });

    // encode(bytes, width, height, premultiplied, format, quality) -> ArrayBuffer of the image
    // file, or null when the format cannot be written.  `bytes` are RGBA rows, top row
    // first.  `format`: "png", "jpeg" or "webp".  `quality`: 0..1, or negative for the
    // default of the format.  WebP is written without loss (graphics/src/image.rs).
    def("encode", [](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        const std::string format = call.arg(4).toString();
        ewgfx_bytes file{};
        if (!ewgfx_encode(bytes.data(), bytes.size(), toInt(call.arg(1)), toInt(call.arg(2)), call.arg(3).toBoolean(), format.c_str(),
                          call.arg(5).toNumber(), &file))
            return call.engine.null();
        return takeBuffer(call.engine, file);
    });

    host.internal().set("canvas2d", api);
}

} // namespace ewgl

// The locks of the graphics library when it is built without std (its
// feature `embedded`, for Zephyr; graphics/src/sync.rs).  The build with std
// does not use them.
extern "C" void *ewgfx_platform_mutex_new(void)
{
    return new (std::nothrow) std::mutex;
}

extern "C" void ewgfx_platform_mutex_free(void *mutex)
{
    delete static_cast<std::mutex *>(mutex);
}

extern "C" void ewgfx_platform_mutex_lock(void *mutex)
{
    static_cast<std::mutex *>(mutex)->lock();
}

extern "C" void ewgfx_platform_mutex_unlock(void *mutex)
{
    static_cast<std::mutex *>(mutex)->unlock();
}
