#include "webgl/glqueue.h"
#include "webgl/pixels.h"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <pthread.h>
#include <tuple>
#include <type_traits>
#include <utility>

namespace ewgl {

namespace {

thread_local GlQueue *t_current = nullptr;

// GlQueue::batchMemory(): the capacity of all batches that exist, now and at most.
std::atomic<size_t> batchBytes{0};
std::atomic<size_t> batchBytesMost{0};
// GlQueue::writtenBytes().
std::atomic<uint64_t> writtenTotal{0};

// A batch is handed to the GL thread once this much is in it, so that the GL
// thread starts on a frame while the page is still writing it.
constexpr size_t batchSize = 64 * 1024, handOver = 16 * 1024, alignment = 16;
// How much of the batches that were executed is kept for writing again.
constexpr size_t keptBatches = 2 * 1024 * 1024;
// Batches the GL thread may have waiting before the calling thread waits.
constexpr size_t maxReady = 8;
// A buffer upload larger than this goes in pieces of this size, each in a
// batch of its own (docs/glthread.md, 2.2): what the uploads hold in the
// queue stays within about maxReady pieces however large they are, and no
// block larger than a piece is asked of malloc.
constexpr size_t uploadPiece = 256 * 1024;
// Names: made this many at a time, and again when fewer than half are left;
// per kind (buffers, textures, framebuffers, renderbuffers, vertex arrays).
// A page makes buffers and textures by the hundred but only a few of the
// others, and a driver with fixed tables can hold few of them (yakogl: 255
// framebuffers, 63 renderbuffers, 15 vertex arrays a context): every name made
// ahead takes a slot.
constexpr size_t namesAhead[] = {256, 256, 8, 8, 8};

// A driver whose table is full gives 0 for the names it could not make.
void keepNames(std::vector<unsigned> &pool, const std::vector<GLuint> &made)
{
    for (auto it = made.rbegin(); it != made.rend(); ++it)
        if (*it)
            pool.push_back(*it);
}

constexpr size_t aligned(size_t size) { return (size + alignment - 1) & ~(alignment - 1); }

using Record = GlQueue::Record;
using Run = void (*)(Record *, GlQueue &);

// A record of type T with `extra` bytes after it, in the batch being written.
template <class T>
T *record(GlQueue &queue, size_t extra, Run run)
{
    const size_t size = aligned(aligned(sizeof(T)) + extra);
    T *t = new (queue.allocate(size)) T;
    // Through the base: a record type may have members of the same names.
    Record *base = t;
    base->run = run;
    base->size = uint32_t(size);
    base->what = "?";
    return t;
}

template <class T>
std::byte *after(T *t) { return reinterpret_cast<std::byte *>(t) + aligned(sizeof(T)); }

template <class... A>
constexpr bool onlyValues = (!std::is_pointer_v<A> && ...);

// The name of the member M ("GetIntegerv"), from the compiler's name of the
// function: for the statistics only.
template <auto M>
const char *memberName()
{
    static const std::string name = [] {
        const std::string pretty = __PRETTY_FUNCTION__;
        const size_t at = pretty.find("Gl::");
        if (at == std::string::npos)
            return std::string("?");
        size_t end = at + 4;
        while (end < pretty.size() && (isalnum(static_cast<unsigned char>(pretty[end])) || pretty[end] == '_'))
            ++end;
        return pretty.substr(at + 4, end - at - 4);
    }();
    return name.c_str();
}

// A call whose arguments are all values: they are copied into the record.
template <auto M, class P> struct Deferred;
template <auto M, class R, class... A>
struct Deferred<M, R (*Gl::*)(A...)> {
    struct Call : Record {
        std::tuple<A...> args;
    };
    static void function(A... args)
    {
        GlQueue &queue = *GlQueue::current();
        Call *call = record<Call>(queue, 0, [](Record *r, GlQueue &q) {
            if (!q.failed())
                std::apply(q.functions().*M, static_cast<Call *>(r)->args);
        });
        call->args = std::tuple<A...>(args...);
        static_cast<Record *>(call)->what = memberName<M>();
        queue.written();
    }
};

// A call that returns something or writes through a pointer: it waits for
// the GL thread.
template <auto M, class P> struct Synced;
template <auto M, class R, class... A>
struct Synced<M, R (*Gl::*)(A...)> {
    static R function(A... args)
    {
        GlQueue &queue = *GlQueue::current();
        if constexpr (std::is_void_v<R>) {
            queue.run([&] {
                if (!queue.failed())
                    (queue.functions().*M)(args...);
            }, memberName<M>());
        } else {
            R result{};
            queue.run([&] {
                if (!queue.failed())
                    result = (queue.functions().*M)(args...);
            }, memberName<M>());
            return result;
        }
    }
};

template <class P> struct Traits;
template <class R, class... A>
struct Traits<R (*Gl::*)(A...)> {
    static constexpr bool deferrable = std::is_void_v<R> && onlyValues<A...>;
};

// Which function stands for M: by default a deferred call for values only
// and a synchronous one for everything else; the specializations below say
// otherwise where a pointer is known to be read only, or is an offset.
template <auto M>
struct Choose {
    static void *get()
    {
        using P = decltype(M);
        if constexpr (Traits<P>::deferrable)
            return reinterpret_cast<void *>(&Deferred<M, P>::function);
        else
            return reinterpret_cast<void *>(&Synced<M, P>::function);
    }
};
#define EWGL_CHOOSE(member, fn)                                                   \
    template <>                                                                   \
    struct Choose<&Gl::member> {                                                  \
        static void *get() { return reinterpret_cast<void *>(fn); }               \
    };
// WebGL draws and points attributes only with buffers bound: the pointer is an offset.
EWGL_CHOOSE(DrawElements, (&Deferred<&Gl::DrawElements, decltype(&Gl::DrawElements)>::function))
EWGL_CHOOSE(DrawElementsInstanced, (&Deferred<&Gl::DrawElementsInstanced, decltype(&Gl::DrawElementsInstanced)>::function))
EWGL_CHOOSE(VertexAttribPointer, (&Deferred<&Gl::VertexAttribPointer, decltype(&Gl::VertexAttribPointer)>::function))
EWGL_CHOOSE(VertexAttribIPointer, (&Deferred<&Gl::VertexAttribIPointer, decltype(&Gl::VertexAttribIPointer)>::function))

// --- calls that read data: the data is copied after the record

// `bytes(args...)` is the size of what the pointer at `index` points to.
template <auto M, size_t Index, class Bytes, class P> struct CopyArgument;
template <auto M, size_t Index, class Bytes, class R, class... A>
struct CopyArgument<M, Index, Bytes, R (*Gl::*)(A...)> {
    struct Call : Record {
        std::tuple<A...> args;
        size_t bytes;
    };
    static void function(A... args)
    {
        GlQueue &queue = *GlQueue::current();
        std::tuple<A...> values(args...);
        const void *source = std::get<Index>(values);
        const size_t bytes = source ? Bytes()(args...) : 0;
        Call *call = record<Call>(queue, bytes, [](Record *r, GlQueue &q) {
            Call *c = static_cast<Call *>(r);
            if (q.failed())
                return;
            if (c->bytes)
                std::get<Index>(c->args) = reinterpret_cast<std::tuple_element_t<Index, std::tuple<A...>>>(after(c));
            std::apply(q.functions().*M, c->args);
        });
        call->args = values;
        call->bytes = bytes;
        static_cast<Record *>(call)->what = memberName<M>();
        if (bytes)
            memcpy(after(call), source, bytes);
        queue.written();
    }
};

template <int N, class T>
struct VectorBytes {
    size_t operator()(GLint, GLsizei count, const T *) const { return count > 0 ? size_t(count) * N * sizeof(T) : 0; }
};
// A matrix of C columns and R rows.
template <int C, int R = C>
struct MatrixBytes {
    size_t operator()(GLint, GLsizei count, GLboolean, const GLfloat *) const { return count > 0 ? size_t(count) * C * R * sizeof(GLfloat) : 0; }
};
struct NamesBytes {
    size_t operator()(GLsizei n, const GLuint *) const { return n > 0 ? size_t(n) * sizeof(GLuint) : 0; }
};
struct SubDataBytes {
    size_t operator()(GLenum, GLintptr, GLsizeiptr size, const void *) const { return size > 0 ? size_t(size) : 0; }
};
struct DrawBuffersBytes {
    size_t operator()(GLsizei n, const GLenum *) const { return n > 0 ? size_t(n) * sizeof(GLenum) : 0; }
};
struct InvalidateBytes {
    size_t operator()(GLenum, GLsizei n, const GLenum *) const { return n > 0 ? size_t(n) * sizeof(GLenum) : 0; }
};
struct InvalidateSubBytes {
    size_t operator()(GLenum, GLsizei n, const GLenum *, GLint, GLint, GLsizei, GLsizei) const { return n > 0 ? size_t(n) * sizeof(GLenum) : 0; }
};
struct StringBytes {
    size_t operator()(GLuint, GLuint, const GLchar *name) const { return strlen(name) + 1; }
};
// clearBuffer{f,i,ui}v: four values for a colour buffer, one for the depth or the stencil.
template <class T>
struct ClearBufferBytes {
    size_t operator()(GLenum buffer, GLint, const T *) const { return (buffer == GL_COLOR ? 4 : 1) * sizeof(T); }
};

using Vector1fBytes = VectorBytes<1, GLfloat>;
using Vector2fBytes = VectorBytes<2, GLfloat>;
using Vector3fBytes = VectorBytes<3, GLfloat>;
using Vector4fBytes = VectorBytes<4, GLfloat>;
using Vector1iBytes = VectorBytes<1, GLint>;
using Vector2iBytes = VectorBytes<2, GLint>;
using Vector3iBytes = VectorBytes<3, GLint>;
using Vector4iBytes = VectorBytes<4, GLint>;
using Vector1uiBytes = VectorBytes<1, GLuint>;
using Vector2uiBytes = VectorBytes<2, GLuint>;
using Vector3uiBytes = VectorBytes<3, GLuint>;
using Vector4uiBytes = VectorBytes<4, GLuint>;
using Matrix2Bytes = MatrixBytes<2>;
using Matrix3Bytes = MatrixBytes<3>;
using Matrix4Bytes = MatrixBytes<4>;
using Matrix2x3Bytes = MatrixBytes<2, 3>;
using Matrix2x4Bytes = MatrixBytes<2, 4>;
using Matrix3x2Bytes = MatrixBytes<3, 2>;
using Matrix3x4Bytes = MatrixBytes<3, 4>;
using Matrix4x2Bytes = MatrixBytes<4, 2>;
using Matrix4x3Bytes = MatrixBytes<4, 3>;

#define EWGL_COPY(member, index, bytes) \
    EWGL_CHOOSE(member, (&CopyArgument<&Gl::member, index, bytes, decltype(&Gl::member)>::function))
EWGL_COPY(Uniform1fv, 2, Vector1fBytes)
EWGL_COPY(Uniform2fv, 2, Vector2fBytes)
EWGL_COPY(Uniform3fv, 2, Vector3fBytes)
EWGL_COPY(Uniform4fv, 2, Vector4fBytes)
EWGL_COPY(Uniform1iv, 2, Vector1iBytes)
EWGL_COPY(Uniform2iv, 2, Vector2iBytes)
EWGL_COPY(Uniform3iv, 2, Vector3iBytes)
EWGL_COPY(Uniform4iv, 2, Vector4iBytes)
EWGL_COPY(Uniform1uiv, 2, Vector1uiBytes)
EWGL_COPY(Uniform2uiv, 2, Vector2uiBytes)
EWGL_COPY(Uniform3uiv, 2, Vector3uiBytes)
EWGL_COPY(Uniform4uiv, 2, Vector4uiBytes)
EWGL_COPY(UniformMatrix2fv, 3, Matrix2Bytes)
EWGL_COPY(UniformMatrix3fv, 3, Matrix3Bytes)
EWGL_COPY(UniformMatrix4fv, 3, Matrix4Bytes)
EWGL_COPY(UniformMatrix2x3fv, 3, Matrix2x3Bytes)
EWGL_COPY(UniformMatrix2x4fv, 3, Matrix2x4Bytes)
EWGL_COPY(UniformMatrix3x2fv, 3, Matrix3x2Bytes)
EWGL_COPY(UniformMatrix3x4fv, 3, Matrix3x4Bytes)
EWGL_COPY(UniformMatrix4x2fv, 3, Matrix4x2Bytes)
EWGL_COPY(UniformMatrix4x3fv, 3, Matrix4x3Bytes)
EWGL_COPY(DeleteBuffers, 1, NamesBytes)
EWGL_COPY(DeleteFramebuffers, 1, NamesBytes)
EWGL_COPY(DeleteRenderbuffers, 1, NamesBytes)
EWGL_COPY(DeleteTextures, 1, NamesBytes)
EWGL_COPY(DeleteVertexArrays, 1, NamesBytes)
EWGL_COPY(DrawBuffers, 1, DrawBuffersBytes)
EWGL_COPY(InvalidateFramebuffer, 2, InvalidateBytes)
EWGL_COPY(InvalidateSubFramebuffer, 2, InvalidateSubBytes)
EWGL_COPY(BindAttribLocation, 2, StringBytes)
EWGL_COPY(ClearBufferfv, 2, ClearBufferBytes<GLfloat>)
EWGL_COPY(ClearBufferiv, 2, ClearBufferBytes<GLint>)
EWGL_COPY(ClearBufferuiv, 2, ClearBufferBytes<GLuint>)

// bufferSubData, in pieces of at most uploadPiece bytes.
void bufferSubData(GLenum target, GLintptr offset, GLsizeiptr size, const void *data)
{
    using Copy = CopyArgument<&Gl::BufferSubData, 3, SubDataBytes, decltype(&Gl::BufferSubData)>;
    const auto *bytes = static_cast<const std::byte *>(data);
    GLsizeiptr done = 0;
    do {
        const GLsizeiptr piece = std::min<GLsizeiptr>(size - done, GLsizeiptr(uploadPiece));
        Copy::function(target, offset + done, piece, bytes ? bytes + done : nullptr);
        done += piece;
    } while (done < size);
}
EWGL_CHOOSE(BufferSubData, &bufferSubData)

// bufferData: the size the runtime keeps for validation must be the size the
// driver gave the buffer.  The GL thread checks; when the driver refused, it
// runs no more calls and the runtime loses the context (docs/glthread.md, 2.4).
struct BufferDataCall : Record {
    GLenum target, usage;
    GLsizeiptr bytes;
    bool data;
};
void bufferData(GLenum target, GLsizeiptr size, const void *data, GLenum usage)
{
    GlQueue &queue = *GlQueue::current();
    // A large upload: the store first, then its data in pieces.  The page
    // sees the same buffer.
    const bool pieces = data && size > 0 && size_t(size) > uploadPiece;
    const size_t bytes = data && size > 0 && !pieces ? size_t(size) : 0;
    BufferDataCall *call = record<BufferDataCall>(queue, bytes, [](Record *r, GlQueue &q) {
        BufferDataCall *c = static_cast<BufferDataCall *>(r);
        if (q.failed())
            return;
        const Gl &gl = q.functions();
        while (const GLenum code = gl.GetError())
            if (q.m_driverError == GL_NO_ERROR)
                q.m_driverError = code;
        const bool refuse = q.m_refuseBufferBytes && static_cast<unsigned long long>(c->bytes) == q.m_refuseBufferBytes;
        if (!refuse)
            gl.BufferData(c->target, c->bytes, c->data ? after(c) : nullptr, c->usage);
        if (const GLenum code = refuse ? GLenum(GL_OUT_OF_MEMORY) : gl.GetError()) {
            if (q.m_driverError == GL_NO_ERROR)
                q.m_driverError = code;
            // A large buffer the runtime checks itself, with getError().
            if (static_cast<unsigned long long>(c->bytes) < glQueueCheckedBufferBytes)
                q.m_failed = true;
        }
    });
    static_cast<Record *>(call)->what = "BufferData";
    call->target = target;
    call->usage = usage;
    call->bytes = size;
    call->data = bytes != 0;
    if (bytes)
        memcpy(after(call), data, bytes);
    queue.written();
    if (pieces)
        bufferSubData(target, 0, size, data);
}
EWGL_CHOOSE(BufferData, &bufferData)

// Texture uploads from memory: the size follows from the unpack alignment,
// the only unpack parameter WebGL lets the page set here.  With a pixel
// unpack buffer the pointer is an offset.  A format whose size is not known
// is uploaded synchronously.
template <auto M, size_t Width, size_t Height, size_t Depth, size_t Format, size_t Type, size_t Pixels, class P> struct Upload;
template <auto M, size_t Width, size_t Height, size_t Depth, size_t Format, size_t Type, size_t Pixels, class R, class... A>
struct Upload<M, Width, Height, Depth, Format, Type, Pixels, R (*Gl::*)(A...)> {
    static void function(A... args)
    {
        GlQueue &queue = *GlQueue::current();
        std::tuple<A...> values(args...);
        const void *pixels = std::get<Pixels>(values);
        if (!pixels || queue.unpackBuffer)
            return Deferred<M, R (*Gl::*)(A...)>::function(args...);
        const int depth = Depth == 0 ? 1 : int(std::get<Depth == 0 ? Width : Depth>(values));
        const int bpp = pixels::bytesPerPixel(GLenum(std::get<Format>(values)), GLenum(std::get<Type>(values)));
        const auto bytes = bpp ? pixels::imageBytes(int(std::get<Width>(values)), int(std::get<Height>(values)), depth, bpp, queue.unpackAlignment) : std::nullopt;
        if (!bytes)
            return Synced<M, R (*Gl::*)(A...)>::function(args...);
        struct Call : Record {
            std::tuple<A...> args;
        };
        Call *call = record<Call>(queue, *bytes, [](Record *r, GlQueue &q) {
            Call *c = static_cast<Call *>(r);
            if (q.failed())
                return;
            std::get<Pixels>(c->args) = after(c);
            std::apply(q.functions().*M, c->args);
        });
        call->args = values;
        static_cast<Record *>(call)->what = memberName<M>();
        memcpy(after(call), pixels, *bytes);
        queue.written();
    }
};
// Compressed uploads say their size (the argument at `Size`).  With a pixel
// unpack buffer the pointer is an offset: nothing is copied and it is passed
// on as it is.
template <size_t Size>
struct CompressedBytes {
    template <class... A>
    size_t operator()(A... args) const
    {
        const GLsizei size = std::get<Size>(std::tuple<A...>(args...));
        return GlQueue::current()->unpackBuffer || size <= 0 ? 0 : size_t(size);
    }
};
EWGL_COPY(CompressedTexImage2D, 7, CompressedBytes<6>)
EWGL_COPY(CompressedTexImage3D, 8, CompressedBytes<7>)
EWGL_COPY(CompressedTexSubImage2D, 8, CompressedBytes<7>)
EWGL_COPY(CompressedTexSubImage3D, 10, CompressedBytes<9>)

//                                     width height depth format type pixels
EWGL_CHOOSE(TexImage2D, (&Upload<&Gl::TexImage2D, 3, 4, 0, 6, 7, 8, decltype(&Gl::TexImage2D)>::function))
EWGL_CHOOSE(TexSubImage2D, (&Upload<&Gl::TexSubImage2D, 4, 5, 0, 6, 7, 8, decltype(&Gl::TexSubImage2D)>::function))
EWGL_CHOOSE(TexImage3D, (&Upload<&Gl::TexImage3D, 3, 4, 5, 7, 8, 9, decltype(&Gl::TexImage3D)>::function))
EWGL_CHOOSE(TexSubImage3D, (&Upload<&Gl::TexSubImage3D, 5, 6, 7, 8, 9, 10, decltype(&Gl::TexSubImage3D)>::function))

// The state the sizes of uploads depend on is followed here.
void pixelStorei(GLenum name, GLint value)
{
    if (name == GL_UNPACK_ALIGNMENT)
        GlQueue::current()->unpackAlignment = value;
    Deferred<&Gl::PixelStorei, decltype(&Gl::PixelStorei)>::function(name, value);
}
EWGL_CHOOSE(PixelStorei, &pixelStorei)
void bindBuffer(GLenum target, GLuint buffer)
{
    if (target == GL_PIXEL_UNPACK_BUFFER)
        GlQueue::current()->unpackBuffer = buffer;
    Deferred<&Gl::BindBuffer, decltype(&Gl::BindBuffer)>::function(target, buffer);
}
EWGL_CHOOSE(BindBuffer, &bindBuffer)

// Names are made ahead on the GL thread and handed out here.  The GL thread
// makes more before they run out, so that a page that makes many objects
// (a buffer for every tile) does not wait for it; only when it has not caught
// up does this wait.
template <int Kind, auto M>
void generate(GLsizei n, GLuint *out)
{
    if (n <= 0)
        return;
    GlQueue &queue = *GlQueue::current();
    std::vector<unsigned> &pool = queue.names[Kind];
    if (pool.size() < size_t(n))
        queue.takeIncoming(Kind);
    if (pool.size() < size_t(n)) {
        std::vector<GLuint> made(std::max<size_t>(size_t(n), namesAhead[Kind]), 0);
        queue.run([&] {
            if (!queue.failed())
                (queue.functions().*M)(GLsizei(made.size()), made.data());
        }, memberName<M>());
        keepNames(pool, made);
    }
    for (GLsizei i = 0; i < n; ++i) {
        // The driver has no more: 0, as its own glGen* gives then.
        out[i] = pool.empty() ? 0 : pool.back();
        if (!pool.empty())
            pool.pop_back();
    }
    if (pool.size() < namesAhead[Kind] / 2 && !queue.refilling[Kind]) {
        queue.refilling[Kind] = true;
        const unsigned generation = queue.m_generation;
        queue.post([&queue, generation] {
            if (queue.failed() || generation != queue.m_generation)
                return;
            std::vector<GLuint> made(namesAhead[Kind], 0);
            (queue.functions().*M)(GLsizei(made.size()), made.data());
            std::lock_guard lock(queue.mutex());
            if (generation == queue.m_generation)
                keepNames(queue.m_incoming[Kind], made);
        }, memberName<M>());
    }
}
EWGL_CHOOSE(GenBuffers, (&generate<0, &Gl::GenBuffers>))
EWGL_CHOOSE(GenTextures, (&generate<1, &Gl::GenTextures>))
EWGL_CHOOSE(GenFramebuffers, (&generate<2, &Gl::GenFramebuffers>))
EWGL_CHOOSE(GenRenderbuffers, (&generate<3, &Gl::GenRenderbuffers>))
EWGL_CHOOSE(GenVertexArrays, (&generate<4, &Gl::GenVertexArrays>))

// The errors the GL thread saw itself come first.
GLenum getError()
{
    GlQueue &queue = *GlQueue::current();
    GLenum code = GL_NO_ERROR;
    queue.run([&] {
        code = std::exchange(queue.m_driverError, GLenum(GL_NO_ERROR));
        if (code == GL_NO_ERROR && !queue.failed())
            code = queue.functions().GetError();
    }, "GetError");
    return code;
}
EWGL_CHOOSE(GetError, &getError)

void flushCall()
{
    Deferred<&Gl::Flush, decltype(&Gl::Flush)>::function();
    GlQueue::current()->flush();
}
EWGL_CHOOSE(Flush, &flushCall)

bool queueFailed()
{
    const GlQueue *queue = GlQueue::current();
    return queue && queue->failed();
}

void queueFlush()
{
    if (GlQueue *queue = GlQueue::current())
        queue->flush();
}

void queueResume()
{
    if (GlQueue *queue = GlQueue::current())
        queue->post([queue] { queue->m_failed = false; }, "resume");
}

} // namespace

GlQueue::GlQueue() : m_stats(getenv("EWGL_GLQUEUE_STATS")), m_errors(getenv("EWGL_GLQUEUE_ERRORS")), m_statsSince(std::chrono::steady_clock::now())
{
    if (const char *bytes = getenv("EWGL_GLQUEUE_REFUSE_BUFFER"))
        m_refuseBufferBytes = strtoull(bytes, nullptr, 10);
#ifndef EWGL_SINGLE_THREAD
    m_thread = std::thread([this] { loop(); });
#endif
}

GlQueue::~GlQueue()
{
    flush();
    {
        std::lock_guard lock(m_mutex);
        m_stop = true;
    }
    m_wake.notify_all();
    if (m_thread.joinable())
        m_thread.join();
    if (t_current == this)
        t_current = nullptr;
}

void GlQueue::makeCurrent(GlQueue *queue) { t_current = queue; }
GlQueue *GlQueue::current() { return t_current; }

void *GlQueue::function(const char *name)
{
    if (!strcmp(name, "ewglQueueFailed"))
        return reinterpret_cast<void *>(&queueFailed);
    if (!strcmp(name, "ewglQueueFlush"))
        return reinterpret_cast<void *>(&queueFlush);
    if (!strcmp(name, "ewglQueueResume"))
        return reinterpret_cast<void *>(&queueResume);
#define X(result, member, args)          \
    if (!strcmp(name, "gl" #member))     \
        return Choose<&Gl::member>::get();
    EWGL_GL_FUNCTIONS(X)
#undef X
    // A function of an extension is there only when the driver of the
    // current queue has it: the caller offers the extension by that.
#define X(result, member, args)                                              \
    if (!strcmp(name, "gl" #member)) {                                       \
        const GlQueue *queue = current();                                    \
        return queue && queue->functions().member ? Choose<&Gl::member>::get() : nullptr; \
    }
    EWGL_GL_OPTIONAL_FUNCTIONS(X)
#undef X
    return nullptr;
}

void GlQueue::setFunctions(const Gl &functions)
{
    m_gl = functions;
    m_failed = false;
    m_driverError = GL_NO_ERROR;
}

void GlQueue::deleteNames()
{
    using Delete = void (*)(GLsizei, const GLuint *);
    const Delete functions[5] = {m_gl.DeleteBuffers, m_gl.DeleteTextures, m_gl.DeleteFramebuffers, m_gl.DeleteRenderbuffers, m_gl.DeleteVertexArrays};
    std::lock_guard lock(m_mutex);
    for (int kind = 0; kind < 5; ++kind) {
        for (std::vector<unsigned> *list : {&names[kind], &m_incoming[kind]}) {
            if (!list->empty() && functions[kind])
                functions[kind](GLsizei(list->size()), list->data());
            list->clear();
        }
    }
}

void GlQueue::reset()
{
    ++m_generation;
    for (auto &pool : names)
        pool.clear();
    for (bool &flag : refilling)
        flag = false;
    {
        std::lock_guard lock(m_mutex);
        for (auto &pool : m_incoming)
            pool.clear();
    }
    unpackAlignment = 4;
    unpackBuffer = 0;
}

void *GlQueue::allocate(size_t size)
{
    if (m_writing.capacity - m_writing.used < size) {
        flush();
        if (m_writing.capacity - m_writing.used < size)
            m_writing = takeBatch(size);
    }
    void *at = m_writing.data.get() + m_writing.used;
    m_writing.used += size;
    writtenTotal.fetch_add(size, std::memory_order_relaxed);
    return at;
}

void GlQueue::written()
{
    if (m_writing.used >= handOver)
        flush();
}

GlQueue::Batch GlQueue::takeBatch(size_t atLeast)
{
    {
        std::lock_guard lock(m_mutex);
        for (auto it = m_free.begin(); it != m_free.end(); ++it) {
            if (it->capacity >= atLeast) {
                Batch batch = std::move(*it);
                m_free.erase(it);
                batch.used = 0;
                return batch;
            }
        }
    }
    Batch batch;
    batch.capacity = std::max(batchSize, aligned(atLeast));
    // operator new aligns to 16 bytes on the platforms the runtime builds for.
    batch.data.reset(new std::byte[batch.capacity]);
    const size_t now = batchBytes.fetch_add(batch.capacity, std::memory_order_relaxed) + batch.capacity;
    size_t most = batchBytesMost.load(std::memory_order_relaxed);
    while (now > most && !batchBytesMost.compare_exchange_weak(most, now, std::memory_order_relaxed)) {
    }
    return batch;
}

GlQueue::Batch::~Batch()
{
    if (data)
        batchBytes.fetch_sub(capacity, std::memory_order_relaxed);
}

uint64_t GlQueue::writtenBytes()
{
    return writtenTotal.load(std::memory_order_relaxed);
}

GlQueue::BatchMemory GlQueue::batchMemory()
{
    return {batchBytes.load(std::memory_order_relaxed), batchBytesMost.load(std::memory_order_relaxed)};
}

void GlQueue::takeIncoming(int kind)
{
    std::lock_guard lock(m_mutex);
    std::vector<unsigned> &incoming = m_incoming[kind];
    if (incoming.empty())
        return;
    names[kind].insert(names[kind].begin(), incoming.begin(), incoming.end());
    incoming.clear();
    refilling[kind] = false;
}

void GlQueue::flush()
{
    if (m_writing.used == 0)
        return;
#ifdef EWGL_SINGLE_THREAD
    // The calling thread runs it, in the queue's context.  A task in it may
    // queue and flush again: it writes to another batch.
    Batch batch = std::exchange(m_writing, takeBatch(batchSize));
    if (m_bind)
        m_bind();
    execute(batch);
    if (m_poll) {
        if (m_bind)
            m_bind();
        m_poll();
    }
    std::lock_guard lock(m_mutex);
    recycle(std::move(batch));
    return;
#endif
    {
        std::unique_lock lock(m_mutex);
        m_room.wait(lock, [this] { return m_ready.size() < maxReady || m_stop; });
        m_ready.push_back(std::move(m_writing));
    }
    m_wake.notify_one();
    m_writing = takeBatch(batchSize);
}

namespace {
struct Task : Record {
    std::function<void()> task;
};
} // namespace

void GlQueue::post(std::function<void()> task, const char *what)
{
    Task *t = record<Task>(*this, 0, [](Record *r, GlQueue &) {
        Task *t = static_cast<Task *>(r);
        t->task();
        t->~Task();
    });
    t->task = std::move(task);
    static_cast<Record *>(t)->what = what;
    written();
}

void GlQueue::run(const std::function<void()> &task, const char *what)
{
#ifdef EWGL_SINGLE_THREAD
    // What was queued before it runs first.
    (void)what;
    flush();
    if (m_bind)
        m_bind();
    task();
    return;
#endif
    if (onGlThread()) {
        task();
        return;
    }
    const auto start = std::chrono::steady_clock::now();
    const uint64_t id = ++m_runsQueued;
    post([this, &task] {
        task();
        {
            std::lock_guard lock(m_mutex);
            ++m_runsDone;
        }
        m_done.notify_all();
    });
    flush();
    {
        std::unique_lock lock(m_mutex);
        m_done.wait(lock, [&] { return m_runsDone >= id; });
    }
    if (m_stats) {
        const auto now = std::chrono::steady_clock::now();
        auto &entry = m_waits[what];
        entry.first++;
        entry.second += std::chrono::duration<double, std::milli>(now - start).count();
        if (now - m_statsSince >= std::chrono::seconds(1)) {
            std::string line = "glqueue: waits in the last second:";
            char item[160];
            for (const auto &[name, value] : m_waits) {
                snprintf(item, sizeof item, " %s %d (%.1f ms)", name.c_str(), value.first, value.second);
                line += item;
            }
            fprintf(stderr, "%s\n", line.c_str());
            m_waits.clear();
            m_statsSince = now;
        }
    }
}

void GlQueue::setPoll(std::function<bool()> poll)
{
    run([&] { m_poll = std::move(poll); });
}

void GlQueue::execute(Batch &batch)
{
    size_t at = 0;
    while (at < batch.used) {
        auto *r = reinterpret_cast<Record *>(batch.data.get() + at);
        at += r->size;
        if (m_errors) {
            // For finding a call the driver refuses and the runtime let
            // through: slow, and the page no longer sees these errors.
            static const char *before[4] = {"", "", "", ""};
            static int shown = 0;
            const char *what = r->what; // the record may be gone after it ran
            r->run(r, *this);
            if (const GLenum code = functions().GetError(); code && shown++ < 100)
                fprintf(stderr, "glqueue: the driver reports 0x%04x after %s (before it: %s, %s, %s, %s)\n", code, what, before[3], before[2], before[1], before[0]);
            before[0] = before[1];
            before[1] = before[2];
            before[2] = before[3];
            before[3] = what;
            continue;
        }
        if (!m_stats) {
            r->run(r, *this);
            continue;
        }
        const char *what = r->what; // the record may be gone after it ran
        const auto start = std::chrono::steady_clock::now();
        r->run(r, *this);
        const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
        m_glBusyMs += ms;
        if (ms >= 1) {
            auto &entry = m_glSlow[what];
            entry.first++;
            entry.second += ms;
        }
    }
}

// With EWGL_GLQUEUE_STATS, once a second on the GL thread: how long the GL
// thread ran calls, and the calls that took a millisecond or more.
void GlQueue::reportGlThread()
{
    const auto now = std::chrono::steady_clock::now();
    const double elapsed = std::chrono::duration<double, std::milli>(now - m_glSince).count();
    if (elapsed < 1000)
        return;
    std::string line;
    char item[160];
    snprintf(item, sizeof item, "glqueue: GL thread ran calls %.0f ms of %.0f; slow calls:", m_glBusyMs, elapsed);
    line = item;
    for (const auto &[name, value] : m_glSlow) {
        snprintf(item, sizeof item, " %s %d (%.1f ms)", name.c_str(), value.first, value.second);
        line += item;
    }
    fprintf(stderr, "%s\n", line.c_str());
    m_glSlow.clear();
    m_glBusyMs = 0;
    m_glSince = now;
}

void GlQueue::recycle(Batch batch)
{
    batch.used = 0;
    m_free.push_back(std::move(batch));
    // A batch grows to hold a large upload (the buffers of a tile) and would
    // stay that large: the largest go first until what is kept for the next
    // frames is small again.
    size_t kept = 0;
    for (const Batch &free : m_free)
        kept += free.capacity;
    while (kept > keptBatches) {
        const auto largest = std::max_element(m_free.begin(), m_free.end(), [](const Batch &a, const Batch &b) { return a.capacity < b.capacity; });
        kept -= largest->capacity;
        m_free.erase(largest);
    }
}

void GlQueue::loop()
{
    // A name of its own, for tools that show threads (top, perf).
    pthread_setname_np(pthread_self(), "gl");
    std::unique_lock lock(m_mutex);
    for (;;) {
        if (!m_ready.empty()) {
            Batch batch = std::move(m_ready.front());
            m_ready.pop_front();
            lock.unlock();
            m_room.notify_one();
            execute(batch);
            if (m_poll)
                m_poll();
            if (m_stats)
                reportGlThread();
            lock.lock();
            recycle(std::move(batch));
            continue;
        }
        if (m_stop)
            break;
        bool watching = false;
        if (m_poll) {
            lock.unlock();
            watching = m_poll();
            lock.lock();
            if (!m_ready.empty() || m_stop)
                continue;
        }
        if (watching)
            m_wake.wait_for(lock, std::chrono::milliseconds(1));
        else
            m_wake.wait(lock);
    }
}

} // namespace ewgl
