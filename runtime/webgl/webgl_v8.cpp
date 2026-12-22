// WebGL 2 on OpenGL ES 3.0, bound to V8 directly.
//
// The functions here are called thousands of times per frame, so they read
// their arguments from V8 without going through ewgl::Value
// (docs/architecture.md, 4.1 and 4.3).
//
// What this layer adds to forwarding the calls:
//  - the canvas' drawing buffer, a framebuffer object that stands for
//    WebGL's framebuffer `null`;
//  - JavaScript objects for the OpenGL names, and the bindings they are in,
//    so that a query returns the object that was bound;
//  - the checks that keep a call from reading or writing outside its data:
//    sizes of the arrays handed in, vertex and index ranges of a draw, and
//    the size of uniform buffers.  OpenGL ES leaves these undefined; WebGL
//    requires an error.  Arguments OpenGL ES rejects by itself (unknown
//    enums, wrong combinations) are left to the driver, and its error is
//    what getError() returns;
//  - the WebGL-only pixel store parameters, applied when a texture is
//    uploaded.
//
// One Host has at most one context at a time: the contexts of a Host would
// share one OpenGL context, and with it the state.
//
// Not implemented: transform feedback, samplers, queries, copyBufferSubData,
// the get* functions Mapbox GL JS and three.js do not call, and restoring a
// lost context.

#include "engine/v8/v8access.h"
#include "host.h"
#include "platform/surface.h"
#include "webgl/gl.h"
#include "webgl/pixels.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <map>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace ewgl {

namespace {

using v8access::NativeObject;
using Info = v8::FunctionCallbackInfo<v8::Value>;

// OpenGL ES constants that gl3.h lacks: extensions and WebGL's own.
enum : GLenum {
    UNPACK_FLIP_Y_WEBGL = 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL = 0x9241, CONTEXT_LOST_WEBGL = 0x9242,
    UNPACK_COLORSPACE_CONVERSION_WEBGL = 0x9243, BROWSER_DEFAULT_WEBGL = 0x9244,
    UNMASKED_VENDOR_WEBGL = 0x9245, UNMASKED_RENDERER_WEBGL = 0x9246,
    COMPLETION_STATUS_KHR = 0x91B1, MAX_TEXTURE_MAX_ANISOTROPY_EXT = 0x84FF, MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT = 0x88FC,
    MAX_CLIENT_WAIT_TIMEOUT_WEBGL = 0x9247,
    // WEBGL_clip_cull_distance (EXT_clip_cull_distance)
    MAX_CLIP_DISTANCES_EXT = 0x0D32, MAX_CULL_DISTANCES_EXT = 0x82F9, MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT = 0x82FA,
    CLIP_DISTANCE0_EXT = 0x3000, CLIP_DISTANCE7_EXT = 0x3007,
    // EXT_clip_control
    CLIP_ORIGIN_EXT = 0x935C, CLIP_DEPTH_MODE_EXT = 0x935D,
    // EXT_texture_norm16
    R16_EXT = 0x822A, RG16_EXT = 0x822C, RGB16_EXT = 0x8054, RGBA16_EXT = 0x805B,
    R16_SNORM_EXT = 0x8F98, RG16_SNORM_EXT = 0x8F99, RGB16_SNORM_EXT = 0x8F9A, RGBA16_SNORM_EXT = 0x8F9B
};

// The uniform that stands for gl_DrawID of WEBGL_multi_draw (translateShader()).
// WebGL keeps names that start with "webgl_" for itself: a page cannot have one.
constexpr char drawIdUniform[] = "webgl_DrawID";

enum Kind : uint32_t {
    KindContext = 0x57470000, KindBuffer, KindTexture, KindProgram, KindShader, KindFramebuffer, KindRenderbuffer,
    KindVertexArray, KindUniformLocation, KindSync, KindSampler, KindQuery, KindTransformFeedback
};
constexpr int objectKinds = 12;
const char *const kindNames[objectKinds] = {"WebGLBuffer", "WebGLTexture", "WebGLProgram", "WebGLShader", "WebGLFramebuffer",
                                             "WebGLRenderbuffer", "WebGLVertexArrayObject", "WebGLUniformLocation", "WebGLSync",
                                             "WebGLSampler", "WebGLQuery",
                                             "WebGLTransformFeedback"};

struct Context;

// The extensions whose use this layer checks itself, as bits of
// Context::enabled.  getExtension() sets the bit; until then the formats and
// functions of the extension are refused, as WebGL asks.
enum Extension : uint32_t {
    ExtS3tc = 1 << 0, ExtS3tcSrgb = 1 << 1, ExtRgtc = 1 << 2, ExtBptc = 1 << 3, ExtEtc = 1 << 4, ExtAstc = 1 << 5,
    ExtMultiDraw = 1 << 6, ExtClipCullDistance = 1 << 7, ExtClipControl = 1 << 8, ExtNorm16 = 1 << 9,
    ExtAnisotropic = 1 << 10
};

// A compressed texture format: blocks of `blockWidth` x `blockHeight` pixels,
// each `blockBytes` long.
struct CompressedFormat {
    GLenum format;
    uint8_t blockWidth, blockHeight, blockBytes;
    uint32_t extension;
};
// The two ASTC formats (RGBA and sRGB) of a block size.
#define ASTC(index, width, height) {0x93B0 + index, width, height, 16, ExtAstc}, {0x93D0 + index, width, height, 16, ExtAstc}
constexpr CompressedFormat compressedFormats[] = {
    // WEBGL_compressed_texture_s3tc: RGB and RGBA DXT1, DXT3, DXT5
    {0x83F0, 4, 4, 8, ExtS3tc}, {0x83F1, 4, 4, 8, ExtS3tc}, {0x83F2, 4, 4, 16, ExtS3tc}, {0x83F3, 4, 4, 16, ExtS3tc},
    // WEBGL_compressed_texture_s3tc_srgb: the same four
    {0x8C4C, 4, 4, 8, ExtS3tcSrgb}, {0x8C4D, 4, 4, 8, ExtS3tcSrgb}, {0x8C4E, 4, 4, 16, ExtS3tcSrgb}, {0x8C4F, 4, 4, 16, ExtS3tcSrgb},
    // EXT_texture_compression_rgtc: RED and SIGNED_RED RGTC1, RED_GREEN and SIGNED_RED_GREEN RGTC2
    {0x8DBB, 4, 4, 8, ExtRgtc}, {0x8DBC, 4, 4, 8, ExtRgtc}, {0x8DBD, 4, 4, 16, ExtRgtc}, {0x8DBE, 4, 4, 16, ExtRgtc},
    // EXT_texture_compression_bptc: RGBA and SRGB_ALPHA UNORM, RGB SIGNED_FLOAT and UNSIGNED_FLOAT
    {0x8E8C, 4, 4, 16, ExtBptc}, {0x8E8D, 4, 4, 16, ExtBptc}, {0x8E8E, 4, 4, 16, ExtBptc}, {0x8E8F, 4, 4, 16, ExtBptc},
    // WEBGL_compressed_texture_etc: R11, SIGNED_R11, RG11, SIGNED_RG11, RGB8 and SRGB8 ETC2, the same with
    // PUNCHTHROUGH_ALPHA1, RGBA8 and SRGB8_ALPHA8 ETC2_EAC
    {0x9270, 4, 4, 8, ExtEtc}, {0x9271, 4, 4, 8, ExtEtc}, {0x9272, 4, 4, 16, ExtEtc}, {0x9273, 4, 4, 16, ExtEtc},
    {0x9274, 4, 4, 8, ExtEtc}, {0x9275, 4, 4, 8, ExtEtc}, {0x9276, 4, 4, 8, ExtEtc}, {0x9277, 4, 4, 8, ExtEtc},
    {0x9278, 4, 4, 16, ExtEtc}, {0x9279, 4, 4, 16, ExtEtc},
    // WEBGL_compressed_texture_astc
    ASTC(0, 4, 4), ASTC(1, 5, 4), ASTC(2, 5, 5), ASTC(3, 6, 5), ASTC(4, 6, 6), ASTC(5, 8, 5), ASTC(6, 8, 6), ASTC(7, 8, 8),
    ASTC(8, 10, 5), ASTC(9, 10, 6), ASTC(10, 10, 8), ASTC(11, 10, 10), ASTC(12, 12, 10), ASTC(13, 12, 12),
};
#undef ASTC

const CompressedFormat *compressedFormat(GLenum format)
{
    for (const CompressedFormat &entry : compressedFormats)
        if (entry.format == format)
            return &entry;
    return nullptr;
}

// What a WebGL object (WebGLBuffer, ...) is on the native side.  It lives as
// long as its JavaScript object, which is held weakly while nothing in the
// context is bound to it, and strongly while something is.
struct Object : NativeObject {
    Context *context = nullptr;
    GLuint name = 0;
    bool deleted = false;
    int refs = 0;
    v8::Global<v8::Object> wrapper;

    void retain();
    void release();
    void makeWeak();
};

// A binding inside the context.
template <class T>
class Ref {
public:
    Ref() = default;
    Ref(Ref &&other) noexcept : m_p(other.m_p) { other.m_p = nullptr; }
    Ref &operator=(Ref &&other) noexcept
    {
        std::swap(m_p, other.m_p);
        return *this;
    }
    Ref(const Ref &) = delete;
    Ref &operator=(const Ref &) = delete;
    ~Ref() { reset(); }

    void reset(T *next = nullptr)
    {
        if (next)
            next->retain();
        if (m_p)
            m_p->release();
        m_p = next;
    }
    // Forgets the object without touching it; for tearing a context down.
    void drop() { m_p = nullptr; }
    T *get() const { return m_p; }
    T *operator->() const { return m_p; }
    explicit operator bool() const { return m_p; }

private:
    T *m_p = nullptr;
};

struct Buffer : Object {
    static constexpr Kind kindId = KindBuffer;
    enum class Use { None, Elements, Other } use = Use::None;
    size_t size = 0;
    GLenum usage = GL_STATIC_DRAW; // as the page gave it to bufferData
    // A copy of the contents: of an index buffer, to find the largest index a
    // draw refers to, and of a small buffer the page changes often, to give
    // it new storage when a part of it changes (bufferSubData).
    std::vector<uint8_t> shadow;
    bool copied = false; // `shadow` holds the contents
    bool packed = false; // readPixels has written into it: there is no copy from then on
    struct Range {
        size_t offset;
        GLsizei count;
        GLenum type;
        bool operator==(const Range &) const = default;
    };
    struct RangeHash {
        size_t operator()(const Range &r) const { return r.offset * 31 + size_t(r.count) * 7 + r.type; }
    };
    struct Indices {
        int64_t largest = -1; // not counting restart markers; -1 when there is no other index
        bool restarts = false; // there is a restart marker among them
    };
    std::unordered_map<Range, Indices, RangeHash> indices;
};

// A buffer bound to an indexed binding point: of a uniform block, or of
// transform feedback.  `whole` for bindBufferBase, else the range of
// bindBufferRange.
struct BufferRange {
    Ref<Buffer> buffer;
    size_t offset = 0;
    bool whole = true;
    size_t size = 0;
    // What can be read or written through it now.
    size_t available() const
    {
        const Buffer *b = buffer.get();
        return !b ? 0 : whole ? b->size : offset >= b->size ? 0 : std::min(size, b->size - offset);
    }
};

struct Texture : Object {
    static constexpr Kind kindId = KindTexture;
    GLenum target = 0;
};

struct Program : Object {
    static constexpr Kind kindId = KindProgram;
    uint32_t generation = 0; // counts links; a uniform location belongs to one
    bool inspected = false, linked = false;
    uint32_t attributes = 0; // locations the program reads
    // The uniform that stands for gl_DrawID: its location, and its index
    // among the active uniforms, which the page must not see.  -1 without.
    GLint drawId = -1, drawIdIndex = -1;
    struct Block {
        GLuint binding;
        GLint dataSize;
    };
    std::vector<Block> blocks;
    int feedbacks = 0; // active transform feedback objects that use the program
};

struct Shader : Object {
    static constexpr Kind kindId = KindShader;
    GLenum type = 0;
    std::string source; // as the page gave it to shaderSource
};

struct Renderbuffer : Object {
    static constexpr Kind kindId = KindRenderbuffer;
};

struct Framebuffer : Object {
    static constexpr Kind kindId = KindFramebuffer;
    std::map<GLenum, Ref<Object>> attachments;
    // As set with drawBuffers(): entry i is COLOR_ATTACHMENT0 + i or NONE.
    std::vector<GLenum> drawBuffers{GL_COLOR_ATTACHMENT0};
};

struct Attribute {
    bool enabled = false;
    Ref<Buffer> buffer;
    size_t elementBytes = 16, stride = 16, offset = 0;
    GLuint divisor = 0;
};

struct VertexArray : Object {
    static constexpr Kind kindId = KindVertexArray;
    std::vector<Attribute> attributes;
    uint32_t enabled = 0;
    Ref<Buffer> elements;
};

struct UniformLocation : Object {
    static constexpr Kind kindId = KindUniformLocation;
    Ref<Program> program;
    uint32_t generation = 0;
    GLint location = -1;
};

// When the result of a query or a fence may be seen.  WebGL lets it appear
// only after the task that asked for it has ended, and keeps the answer the
// same within one task, so that a page cannot depend on a GPU being fast
// (Context::task).
struct Pending {
    uint64_t readyTask = 0; // the first task in which the result may appear
    uint64_t checkedTask = 0; // the driver was asked in this task, and had no result
    bool done = false;
};

struct Sync : Object {
    static constexpr Kind kindId = KindSync;
    GLsync sync = nullptr;
    Pending pending;
};

struct Sampler : Object {
    static constexpr Kind kindId = KindSampler;
};

struct Query : Object {
    static constexpr Kind kindId = KindQuery;
    GLenum target = 0; // set by the first beginQuery; a query keeps it
    Pending pending;
    GLuint result = 0;
};

struct TransformFeedback : Object {
    static constexpr Kind kindId = KindTransformFeedback;
    std::vector<BufferRange> buffers; // TRANSFORM_FEEDBACK_BUFFER, by index
    int bound = 0; // how many of `buffers` hold a buffer
    // From beginTransformFeedback to endTransformFeedback:
    bool active = false, paused = false;
    GLenum mode = 0; // POINTS, LINES or TRIANGLES
    Ref<Program> program;
    std::vector<size_t> vertexBytes; // written into each buffer for one vertex
    uint64_t vertices = 0; // recorded so far
    bool recording() const { return active && !paused; }
    void count()
    {
        bound = 0;
        for (const BufferRange &binding : buffers)
            bound += binding.buffer ? 1 : 0;
    }
};

struct Module {
    Host &host;
    Surface &surface;
    v8::Isolate *isolate;
    Gl gl;
    v8::Global<v8::ObjectTemplate> contextTemplate;
    v8::Global<v8::FunctionTemplate> templates[objectKinds];
    Context *context = nullptr;
    // Lost contexts whose JavaScript objects may still be called.
    std::vector<Context *> retired;
    std::shared_ptr<bool> alive = std::make_shared<bool>(true);
    // runtime/webapi/js/35-webgl.js: function (context), told of a loss the
    // page did not ask for, so that it can tell the page.
    v8::Global<v8::Function> lostHandler;

    Module(Host &host, Surface &surface, v8::Isolate *isolate) : host(host), surface(surface), isolate(isolate) {}
    ~Module();
    void tellLost(Context *c);
};

struct Context : NativeObject {
    Module &m;
    Gl &gl;
    v8::Global<v8::Object> wrapper;
    bool lost = false, lostReported = false;
    GLenum error = GL_NO_ERROR; // raised by this layer; the driver keeps its own
    int warnings = 0;

    // The drawing buffer.  `color` is the surface's texture for this frame
    // (Surface::drawingTexture()), or `ownColor` when the surface has none.
    // With `window` it is framebuffer 0 of the context instead, and these are
    // not used (Surface::drawsIntoWindow()).
    GLuint fbo = 0, color = 0, ownColor = 0, depthStencil = 0;
    bool window = false;
    GLuint drawingFramebuffer() const { return window ? 0 : fbo; }
    // What OpenGL ES calls the colour of the drawing buffer.
    GLenum drawingColor() const { return window ? GL_BACK : GL_COLOR_ATTACHMENT0; }
    int width = 0, height = 0;
    bool alpha = true, dirty = false, presentPosted = false;

    GLint maxAttributes = 0, maxUnits = 0, maxUniformBindings = 0, maxTextureSize = 0, maxRenderbufferSize = 0;
    GLint maxDrawBuffers = 1;
    GLint uniformOffsetAlignment = 1;
    std::vector<std::string> extensions; // WebGL names
    uint32_t enabled = 0; // Extension bits
    bool astcHdr = false; // the driver decodes the HDR profile of ASTC too

    // The bindings.
    Ref<Buffer> arrayBuffer, uniformBuffer, pixelPackBuffer, pixelUnpackBuffer, copyReadBuffer, copyWriteBuffer;
    using Indexed = BufferRange;
    std::vector<Indexed> uniformBindings;
    // The current value of each attribute (vertexAttrib*), for
    // getVertexAttrib: OpenGL ES cannot tell which of the three types it was.
    struct AttributeValue {
        GLenum type = GL_FLOAT; // GL_FLOAT, GL_INT or GL_UNSIGNED_INT
        uint32_t bits[4] = {0, 0, 0, 0x3f800000u}; // 0, 0, 0, 1.0f
    };
    std::vector<AttributeValue> attributeValues;
    VertexArray defaultVertexArray;
    Ref<VertexArray> boundVertexArray;
    VertexArray *vertexArray = &defaultVertexArray;
    struct Unit {
        Ref<Texture> textures[4];
        Ref<Sampler> sampler;
    };
    std::vector<Unit> units;
    int activeUnit = 0;
    Ref<Framebuffer> drawFramebuffer, readFramebuffer;
    Ref<Renderbuffer> renderbuffer;
    Ref<Program> program;
    // The active queries: ANY_SAMPLES_PASSED and its CONSERVATIVE form share one.
    Ref<Query> occlusionQuery, primitivesQuery;
    // Transform feedback.  The indexed TRANSFORM_FEEDBACK_BUFFER bindings
    // belong to the object; the generic binding to the context.
    TransformFeedback defaultTransformFeedback;
    Ref<TransformFeedback> boundTransformFeedback;
    TransformFeedback *transformFeedback = &defaultTransformFeedback;
    Ref<Buffer> transformFeedbackBuffer;
    int activeFeedbacks = 0; // active transform feedback objects, paused or not

    // State this layer needs to know.
    bool flipY = false, premultiply = false;
    GLint unpackAlignment = 4, packAlignment = 4;
    bool scissorTest = false, rasterizerDiscard = false;
    // readBuffer() and drawBuffers() of the drawing buffer: BACK, or NONE.
    bool readBack = true, drawBack = true;
    // A frame was shown: the drawing buffer is to be cleared before the page
    // uses it again (touchDrawingBuffer()).
    bool clearPending = false;
    // Counts the tasks of the event loop that this context has seen end; a
    // posted task advances it (nextTask()).  Queries and fences use it
    // (Pending).
    uint64_t task = 1;
    bool taskPosted = false;
    GLboolean colorMask[4] = {GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE}, depthMask = GL_TRUE;
    GLuint stencilMaskFront = ~0u, stencilMaskBack = ~0u;
    GLfloat clearColor[4] = {0, 0, 0, 0}, clearDepth = 1;
    GLint clearStencil = 0;

    std::unordered_set<Object *> objects;
    struct Garbage {
        uint32_t kind;
        GLuint name;
        GLsync sync;
    };
    std::vector<Garbage> garbage; // collected by the engine, not yet deleted in OpenGL

    explicit Context(Module &module) : m(module), gl(module.gl) { kind = KindContext; }
    ~Context();

    void fail(GLenum code, const char *function, const char *message);
    // Moves the driver's pending errors here, so that the next one can be
    // attributed to the call that follows.
    void drainDriverErrors()
    {
        while (const GLenum code = gl.GetError())
            if (error == GL_NO_ERROR)
                error = code;
    }
    bool createDrawingBuffer(int w, int h);
    void clearDrawingBuffer();
    void bindDrawingBuffer();
    void bindPageFramebuffers();
    void touchDrawingBuffer(bool draw, bool read);
    void markDirty();
    void nextTask();
    void present();
    void endFrame();
    bool queueRefused();
    void lose();
    void releaseNative();
    void collectGarbage();
    void destroyNative(uint32_t kind, GLuint name, GLsync sync);
    void inspect(Program *program);
    // `recorded`: the vertices that transform feedback would record, or
    // -1 for a draw of indices.
    bool validateDraw(const char *function, int64_t maxVertex, int64_t instances, GLenum mode, int64_t recorded);
    // Primitive restart is always on in WebGL 2.  It is turned on in OpenGL ES
    // only for the draws whose indices have a marker: with it on, a driver may
    // have to read all the indices again in each draw to look for markers
    // (YakoGL does), and we know already that there is none.
    bool primitiveRestart = false;
    void setPrimitiveRestart(bool on)
    {
        if (on == primitiveRestart)
            return;
        primitiveRestart = on;
        if (on)
            gl.Enable(GL_PRIMITIVE_RESTART_FIXED_INDEX);
        else
            gl.Disable(GL_PRIMITIVE_RESTART_FIXED_INDEX);
    }
    bool hasExtension(const char *name) const { return std::find(extensions.begin(), extensions.end(), name) != extensions.end(); }
};

void deleteObject(Object *object)
{
    switch (object->kind) {
    case KindBuffer: delete static_cast<Buffer *>(object); break;
    case KindTexture: delete static_cast<Texture *>(object); break;
    case KindProgram: delete static_cast<Program *>(object); break;
    case KindShader: delete static_cast<Shader *>(object); break;
    case KindFramebuffer: delete static_cast<Framebuffer *>(object); break;
    case KindRenderbuffer: delete static_cast<Renderbuffer *>(object); break;
    case KindVertexArray: delete static_cast<VertexArray *>(object); break;
    case KindUniformLocation: delete static_cast<UniformLocation *>(object); break;
    case KindSync: delete static_cast<Sync *>(object); break;
    case KindSampler: delete static_cast<Sampler *>(object); break;
    case KindQuery: delete static_cast<Query *>(object); break;
    case KindTransformFeedback: delete static_cast<TransformFeedback *>(object); break;
    }
}

// Runs when the engine has collected the JavaScript object: nothing can name
// the WebGL object any more.  V8 allows no calls into it from here, and the
// OpenGL context may not be current, so the name is only queued.
void objectCollected(const v8::WeakCallbackInfo<Object> &info)
{
    Object *object = info.GetParameter();
    object->wrapper.Reset();
    Context *context = object->context;
    context->objects.erase(object);
    if (!object->deleted && (object->name || object->kind == KindSync))
        context->garbage.push_back({object->kind, object->name, object->kind == KindSync ? static_cast<Sync *>(object)->sync : nullptr});
    deleteObject(object);
}

void Object::makeWeak()
{
    if (!wrapper.IsEmpty())
        wrapper.SetWeak(this, objectCollected, v8::WeakCallbackType::kParameter);
}

void Object::retain()
{
    if (refs++ == 0 && !wrapper.IsEmpty())
        wrapper.ClearWeak<Object>();
}

void Object::release()
{
    if (--refs == 0)
        makeWeak();
}

// Removes every reference between objects, so that they can be deleted in any order.
void dropReferences(Object *object)
{
    switch (object->kind) {
    case KindFramebuffer:
        for (auto &entry : static_cast<Framebuffer *>(object)->attachments)
            entry.second.drop();
        break;
    case KindVertexArray: {
        auto *array = static_cast<VertexArray *>(object);
        for (Attribute &attribute : array->attributes)
            attribute.buffer.drop();
        array->elements.drop();
        break;
    }
    case KindUniformLocation:
        static_cast<UniformLocation *>(object)->program.drop();
        break;
    case KindTransformFeedback: {
        auto *feedback = static_cast<TransformFeedback *>(object);
        for (BufferRange &binding : feedback->buffers)
            binding.buffer.drop();
        feedback->program.drop();
        break;
    }
    default:
        break;
    }
}

Context::~Context()
{
    arrayBuffer.drop(); uniformBuffer.drop(); pixelPackBuffer.drop(); pixelUnpackBuffer.drop(); copyReadBuffer.drop(); copyWriteBuffer.drop();
    for (Indexed &binding : uniformBindings)
        binding.buffer.drop();
    dropReferences(&defaultVertexArray);
    boundVertexArray.drop();
    for (Unit &unit : units) {
        for (Ref<Texture> &texture : unit.textures)
            texture.drop();
        unit.sampler.drop();
    }
    drawFramebuffer.drop(); readFramebuffer.drop(); renderbuffer.drop(); program.drop();
    occlusionQuery.drop(); primitivesQuery.drop();
    dropReferences(&defaultTransformFeedback);
    boundTransformFeedback.drop();
    transformFeedbackBuffer.drop();
    for (Object *object : objects)
        dropReferences(object);
    for (Object *object : objects) {
        object->wrapper.Reset();
        deleteObject(object);
    }
    wrapper.Reset();
}

Module::~Module()
{
    *alive = false;
    if (context) {
        const bool hadContext = !context->lost;
        if (hadContext)
            context->releaseNative();
        delete context;
        if (hadContext)
            surface.destroyGlContext();
    }
    for (Context *old : retired)
        delete old;
    lostHandler.Reset();
    contextTemplate.Reset();
    for (auto &entry : templates)
        entry.Reset();
}

const char *errorName(GLenum code)
{
    switch (code) {
    case GL_INVALID_ENUM: return "INVALID_ENUM";
    case GL_INVALID_VALUE: return "INVALID_VALUE";
    case GL_INVALID_OPERATION: return "INVALID_OPERATION";
    case GL_INVALID_FRAMEBUFFER_OPERATION: return "INVALID_FRAMEBUFFER_OPERATION";
    case GL_OUT_OF_MEMORY: return "OUT_OF_MEMORY";
    default: return "error";
    }
}

void Context::fail(GLenum code, const char *function, const char *message)
{
    if (error == GL_NO_ERROR)
        error = code;
    // Like a browser, say what went wrong, but not for ever.
    if (warnings < 32) {
        ++warnings;
        m.host.onConsole(LogLevel::Warn, std::string("WebGL: ") + errorName(code) + ": " + function + ": " + message);
    }
}

// ------------------------------------------------------ the drawing buffer

bool Context::createDrawingBuffer(int w, int h)
{
    w = std::clamp(w, 1, std::min(maxTextureSize, maxRenderbufferSize));
    h = std::clamp(h, 1, std::min(maxTextureSize, maxRenderbufferSize));
    if (w == width && h == height && (fbo || window))
        return true;
    width = w;
    height = h;
    window = m.surface.drawsIntoWindow(w, h, alpha);
    if (window) {
        color = 0;
        bindDrawingBuffer();
        clearDrawingBuffer();
        clearPending = false;
        bindPageFramebuffers();
        return true;
    }
    if (!fbo) {
        gl.GenFramebuffers(1, &fbo);
        gl.GenRenderbuffers(1, &depthStencil);
    }
    // A surface that gives the texture of each frame shows it without a copy.
    color = m.surface.drawingTexture(w, h, alpha);
    if (!color) {
        if (!ownColor)
            gl.GenTextures(1, &ownColor);
        color = ownColor;
        gl.BindTexture(GL_TEXTURE_2D, color);
        // With a pixel unpack buffer bound, null would be an offset into it.
        if (pixelUnpackBuffer)
            gl.BindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);
        gl.TexImage2D(GL_TEXTURE_2D, 0, alpha ? GL_RGBA8 : GL_RGB8, w, h, 0, alpha ? GL_RGBA : GL_RGB, GL_UNSIGNED_BYTE, nullptr);
        if (pixelUnpackBuffer)
            gl.BindBuffer(GL_PIXEL_UNPACK_BUFFER, pixelUnpackBuffer->name);
        gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        gl.TexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    }
    // Mapbox GL JS copies the depth of the drawing buffer into a DEPTH24_STENCIL8
    // texture, and OpenGL ES wants both sides of such a copy to have one format
    // (docs/research/webgl2.md, 4.3).
    gl.BindRenderbuffer(GL_RENDERBUFFER, depthStencil);
    gl.RenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH24_STENCIL8, w, h);
    gl.BindFramebuffer(GL_FRAMEBUFFER, fbo);
    gl.FramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, color, 0);
    gl.FramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_STENCIL_ATTACHMENT, GL_RENDERBUFFER, depthStencil);
    bindDrawingBuffer();
    const bool complete = gl.CheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE;
    if (complete)
        clearDrawingBuffer();
    clearPending = false;
    // Put back what the page had bound.
    Texture *texture = units[size_t(activeUnit)].textures[0].get();
    gl.BindTexture(GL_TEXTURE_2D, texture ? texture->name : 0);
    gl.BindRenderbuffer(GL_RENDERBUFFER, renderbuffer ? renderbuffer->name : 0);
    bindPageFramebuffers();
    return complete;
}

// Binds the drawing buffer, which may have become another framebuffer, and
// tells it the page's drawBuffers() and readBuffer().
void Context::bindDrawingBuffer()
{
    gl.BindFramebuffer(GL_FRAMEBUFFER, drawingFramebuffer());
    const GLenum draw = drawBack ? drawingColor() : GLenum(GL_NONE);
    gl.DrawBuffers(1, &draw);
    gl.ReadBuffer(readBack ? drawingColor() : GLenum(GL_NONE));
}

void Context::bindPageFramebuffers()
{
    gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, drawFramebuffer ? drawFramebuffer->name : drawingFramebuffer());
    gl.BindFramebuffer(GL_READ_FRAMEBUFFER, readFramebuffer ? readFramebuffer->name : drawingFramebuffer());
}

// Clears the drawing buffer, which is bound, to transparent black, whatever
// the page has set up.
void Context::clearDrawingBuffer()
{
    if (scissorTest) gl.Disable(GL_SCISSOR_TEST);
    if (rasterizerDiscard) gl.Disable(GL_RASTERIZER_DISCARD);
    gl.ColorMask(GL_TRUE, GL_TRUE, GL_TRUE, GL_TRUE);
    gl.DepthMask(GL_TRUE);
    gl.StencilMask(~0u);
    gl.ClearColor(0, 0, 0, 0);
    gl.ClearDepthf(1);
    gl.ClearStencil(0);
    gl.Clear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);
    gl.ClearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
    gl.ClearDepthf(clearDepth);
    gl.ClearStencil(clearStencil);
    gl.ColorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]);
    gl.DepthMask(depthMask);
    gl.StencilMaskSeparate(GL_FRONT, stencilMaskFront);
    gl.StencilMaskSeparate(GL_BACK, stencilMaskBack);
    if (scissorTest) gl.Enable(GL_SCISSOR_TEST);
    if (rasterizerDiscard) gl.Enable(GL_RASTERIZER_DISCARD);
}

// Before the page draws into the drawing buffer (`draw`) or reads from it
// (`read`): after a frame was shown, the buffer is cleared, as WebGL wants
// without preserveDrawingBuffer.  It is cleared only now, not when the frame
// is shown, because a surface may still read the frame from it until the
// next one (Surface::present()).
void Context::touchDrawingBuffer(bool draw, bool read)
{
    if (!clearPending || !((draw && !drawFramebuffer) || (read && !readFramebuffer)))
        return;
    clearPending = false;
    if (drawFramebuffer)
        gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, drawingFramebuffer());
    clearDrawingBuffer();
    if (drawFramebuffer)
        gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, drawFramebuffer->name);
}

// Whether the GL thread refused a call (docs/glthread.md, 2.4): the context
// is lost then, and the page is told.
bool Context::queueRefused()
{
    if (!gl.queueFailed || !gl.queueFailed())
        return false;
    m.host.log("webgl", "the GL thread refused a call");
    lose();
    m.tellLost(this);
    return true;
}

void Context::present()
{
    if (!dirty || lost || queueRefused())
        return;
    dirty = false;
    // The depth and the stencil of this frame are not needed any more: a GPU
    // that draws in tiles need not write them to memory.
    static const GLenum depthStencil[] = {GL_DEPTH_STENCIL_ATTACHMENT};
    static const GLenum windowDepthStencil[] = {GL_DEPTH, GL_STENCIL};
    if (drawFramebuffer)
        gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, drawingFramebuffer());
    if (window)
        gl.InvalidateFramebuffer(GL_DRAW_FRAMEBUFFER, 2, windowDepthStencil);
    else
        gl.InvalidateFramebuffer(GL_DRAW_FRAMEBUFFER, 1, depthStencil);
    if (drawFramebuffer)
        gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, drawFramebuffer->name);
    clearPending = true;
    if (window)
        return m.surface.presentWindow();
    m.surface.present(color, width, height);
    // The next frame goes into another texture while the scene shows this one.
    // The page cannot tell: without preserveDrawingBuffer the drawing buffer
    // has no defined content after a frame is shown.
    const GLuint next = m.surface.drawingTexture(width, height, alpha);
    if (next && next != color) {
        color = next;
        gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, fbo);
        gl.FramebufferTexture2D(GL_DRAW_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, color, 0);
        gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, drawFramebuffer ? drawFramebuffer->name : fbo);
    }
}

// An animation frame ends: what the page drew is shown.  When it drew
// nothing, no call of the surface hands the frame's other calls (uploads,
// deletions) to the GL thread, and none asks whether that thread refused
// one.  Without this, they waited for the next frame that draws: a page that
// frees its objects and stops drawing kept them in the driver, and a refused
// call was never told.
void Context::endFrame()
{
    collectGarbage();
    if (dirty)
        return present();
    if (lost || queueRefused())
        return;
    if (gl.queueFlush)
        gl.queueFlush();
}

// Makes `task` advance once the running task of the event loop has ended:
// a task posted now runs after it.
void Context::nextTask()
{
    if (taskPosted)
        return;
    taskPosted = true;
    m.host.loop().postDelayed(0, [this, alive = m.alive] {
        if (!*alive)
            return;
        taskPosted = false;
        ++task;
    });
}

// Whether the result that `pending` waits for may be seen now.  `driverHas`
// asks the driver whether it has the result; it is asked at most once a
// task, and not before `readyTask`.
template <class Ask>
bool resultReady(Context *c, Pending &pending, Ask driverHas)
{
    if (pending.done)
        return true;
    if (c->task >= pending.readyTask && pending.checkedTask != c->task) {
        if (driverHas()) {
            pending.done = true;
            return true;
        }
        pending.checkedTask = c->task;
    }
    c->nextTask(); // so that a later task may see the result
    return false;
}

// Something was drawn into the drawing buffer.  It is shown at the end of
// the animation frame, or of the task when there is no frame.
void Context::markDirty()
{
    dirty = true;
    if (presentPosted)
        return;
    presentPosted = true;
    m.host.loop().postDelayed(0, [this, alive = m.alive] {
        if (!*alive)
            return;
        presentPosted = false;
        collectGarbage();
        present();
    });
}

void Context::destroyNative(uint32_t kind, GLuint name, GLsync sync)
{
    switch (kind) {
    case KindBuffer: gl.DeleteBuffers(1, &name); break;
    case KindTexture: gl.DeleteTextures(1, &name); break;
    case KindProgram: gl.DeleteProgram(name); break;
    case KindShader: gl.DeleteShader(name); break;
    case KindFramebuffer: gl.DeleteFramebuffers(1, &name); break;
    case KindRenderbuffer: gl.DeleteRenderbuffers(1, &name); break;
    case KindVertexArray: gl.DeleteVertexArrays(1, &name); break;
    case KindSync: gl.DeleteSync(sync); break;
    case KindSampler: gl.DeleteSamplers(1, &name); break;
    case KindQuery: gl.DeleteQueries(1, &name); break;
    case KindTransformFeedback: gl.DeleteTransformFeedbacks(1, &name); break;
    default: break;
    }
}

void Context::collectGarbage()
{
    if (garbage.empty() || lost)
        return;
    for (const Garbage &entry : garbage)
        destroyNative(entry.kind, entry.name, entry.sync);
    garbage.clear();
}

// The context is gone for the page: every call becomes a no-op and every
// object is invalid.  The OpenGL context goes away with all its objects.
// Deletes what the context has in the driver.  The end of the OpenGL context
// is not enough: a surface may make it share its objects with another context
// that stays (the one that shows the map), and every buffer, texture, program,
// shader and renderbuffer that is not deleted by its name then stays as well.
void Context::releaseNative()
{
    // A GL thread that refused a call runs none after it.
    if (gl.queueResume && gl.queueFailed())
        gl.queueResume();
    for (const Object *object : objects) {
        if (!object->deleted && (object->name || object->kind == KindSync))
            destroyNative(object->kind, object->name, object->kind == KindSync ? static_cast<const Sync *>(object)->sync : nullptr);
    }
    for (const Garbage &entry : garbage)
        destroyNative(entry.kind, entry.name, entry.sync);
    garbage.clear();
    if (fbo)
        gl.DeleteFramebuffers(1, &fbo);
    if (depthStencil)
        gl.DeleteRenderbuffers(1, &depthStencil);
    if (ownColor)
        gl.DeleteTextures(1, &ownColor);
}

void Context::lose()
{
    if (lost)
        return;
    lost = true;
    m.host.log("webgl", "context lost");
    releaseNative();
    arrayBuffer.reset(); uniformBuffer.reset(); pixelPackBuffer.reset(); pixelUnpackBuffer.reset(); copyReadBuffer.reset(); copyWriteBuffer.reset();
    for (Indexed &binding : uniformBindings)
        binding.buffer.reset();
    boundVertexArray.reset();
    vertexArray = &defaultVertexArray;
    for (Attribute &attribute : defaultVertexArray.attributes)
        attribute.buffer.reset();
    defaultVertexArray.elements.reset();
    for (Unit &unit : units) {
        for (Ref<Texture> &texture : unit.textures)
            texture.reset();
        unit.sampler.reset();
    }
    drawFramebuffer.reset(); readFramebuffer.reset(); renderbuffer.reset(); program.reset();
    occlusionQuery.reset(); primitivesQuery.reset();
    for (BufferRange &binding : defaultTransformFeedback.buffers)
        binding.buffer.reset();
    defaultTransformFeedback.program.reset();
    defaultTransformFeedback.active = defaultTransformFeedback.paused = false;
    defaultTransformFeedback.bound = 0;
    boundTransformFeedback.reset();
    transformFeedback = &defaultTransformFeedback;
    transformFeedbackBuffer.reset();
    activeFeedbacks = 0;
    for (Object *object : objects) {
        object->deleted = true;
        object->name = 0;
    }
    garbage.clear();
    fbo = color = ownColor = depthStencil = 0;
    window = false;
    m.surface.destroyGlContext();
}

void Module::tellLost(Context *c)
{
    if (lostHandler.IsEmpty() || c->wrapper.IsEmpty())
        return;
    v8::Isolate::Scope isolateScope(isolate);
    v8::HandleScope handleScope(isolate);
    v8::Local<v8::Context> context = v8access::context(host.engine());
    v8::Context::Scope contextScope(context);
    v8::TryCatch tryCatch(isolate); // the handler only queues a task; nothing of it may escape into the frame's end
    v8::Local<v8::Value> args[] = {c->wrapper.Get(isolate)};
    (void)lostHandler.Get(isolate)->Call(context, v8::Undefined(isolate), 1, args);
}

// ------------------------------------------------------------- arguments

inline v8::Local<v8::Context> current(const Info &a) { return a.GetIsolate()->GetCurrentContext(); }

inline GLint I(const Info &a, int i)
{
    v8::Local<v8::Value> v = a[i];
    return v->IsInt32() ? v.As<v8::Int32>()->Value() : v->Int32Value(current(a)).FromMaybe(0);
}
inline GLuint U(const Info &a, int i)
{
    v8::Local<v8::Value> v = a[i];
    return v->IsUint32() ? v.As<v8::Uint32>()->Value() : v->Uint32Value(current(a)).FromMaybe(0);
}
inline double D(const Info &a, int i)
{
    v8::Local<v8::Value> v = a[i];
    return v->IsNumber() ? v.As<v8::Number>()->Value() : v->NumberValue(current(a)).FromMaybe(0);
}
inline GLfloat F(const Info &a, int i) { return GLfloat(D(a, i)); }
inline GLboolean B(const Info &a, int i) { return a[i]->BooleanValue(a.GetIsolate()) ? GL_TRUE : GL_FALSE; }
inline bool nullish(const Info &a, int i) { return a[i]->IsNullOrUndefined(); }

// A WebIDL `long long` that must not be negative: byte offsets and sizes.
inline bool offsetArg(const Info &a, int i, size_t &out)
{
    const double value = D(a, i);
    if (!(value >= 0) || value > 9007199254740991.0)
        return false;
    out = size_t(value);
    return true;
}

void throwTypeError(const Info &a, const char *message)
{
    v8::Isolate *isolate = a.GetIsolate();
    isolate->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8(isolate, message).ToLocalChecked()));
}

v8::Local<v8::String> str(v8::Isolate *isolate, const char *text)
{
    return v8::String::NewFromUtf8(isolate, text).ToLocalChecked();
}

std::string utf8(const Info &a, int i)
{
    v8::String::Utf8Value value(a.GetIsolate(), a[i]);
    return *value ? std::string(*value, size_t(value.length())) : std::string();
}

// The context a method was called on, whether lost or not.
inline Context *anySelf(const Info &a)
{
    NativeObject *native = v8access::nativeObject(a.This());
    if (!native || native->kind != KindContext) {
        throwTypeError(a, "Illegal invocation");
        return nullptr;
    }
    return static_cast<Context *>(native);
}

// The context a method was called on, or null when the call must do nothing.
inline Context *self(const Info &a)
{
    Context *c = anySelf(a);
    return c && !c->lost ? c : nullptr;
}

// A WebGL object argument.  Null and undefined give null with `ok` true; an
// object of another context or a deleted one raises INVALID_OPERATION.
template <class T>
T *object(Context *c, const Info &a, int i, const char *function, bool &ok)
{
    ok = true;
    if (nullish(a, i))
        return nullptr;
    NativeObject *native = v8access::nativeObject(a[i]);
    if (!native || native->kind != T::kindId) {
        ok = false;
        throwTypeError(a, "parameter is not a WebGL object of the expected type");
        return nullptr;
    }
    T *result = static_cast<T *>(native);
    if (result->context != c || result->deleted) {
        ok = false;
        c->fail(GL_INVALID_OPERATION, function, "the object was deleted or belongs to another context");
        return nullptr;
    }
    return result;
}

// The argument of a delete call.  WebGL makes deleting an object a second
// time a call without effect and without an error (Mapbox GL JS does so with
// its buffers when a program did not link); only an object of another
// context raises INVALID_OPERATION.
template <class T>
T *toDelete(Context *c, const Info &a, int i, const char *function, bool &ok)
{
    ok = true;
    if (nullish(a, i))
        return nullptr;
    NativeObject *native = v8access::nativeObject(a[i]);
    if (native && native->kind == T::kindId && static_cast<T *>(native)->context == c && static_cast<T *>(native)->deleted)
        return nullptr;
    return object<T>(c, a, i, function, ok);
}

// The same, where null is not allowed.
template <class T>
T *required(Context *c, const Info &a, int i, const char *function)
{
    bool ok;
    T *result = object<T>(c, a, i, function, ok);
    if (ok && !result)
        throwTypeError(a, "parameter must be a WebGL object, not null");
    return result;
}

template <class T>
v8::Local<v8::Object> create(Context *c, T *&out, GLuint name)
{
    v8::Isolate *isolate = c->m.isolate;
    out = new T;
    out->kind = T::kindId;
    out->context = c;
    out->name = name;
    c->objects.insert(out);
    v8::Local<v8::Object> wrapper = c->m.templates[T::kindId - KindBuffer].Get(isolate)->InstanceTemplate()->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
    wrapper->SetAlignedPointerInInternalField(0, static_cast<NativeObject *>(out), v8::kEmbedderDataTypeTagDefault);
    out->wrapper.Reset(isolate, wrapper);
    out->makeWeak();
    return wrapper;
}

void returnObject(const Info &a, Object *object)
{
    if (object && !object->wrapper.IsEmpty())
        a.GetReturnValue().Set(object->wrapper.Get(a.GetIsolate()));
    else
        a.GetReturnValue().SetNull();
}

// The bytes of an ArrayBuffer or of a view of one.
struct Bytes {
    uint8_t *data = nullptr;
    size_t size = 0, elementSize = 1;
    bool valid = false;
};

Bytes bytesOf(v8::Local<v8::Value> value)
{
    Bytes out;
    if (value->IsArrayBufferView()) {
        v8::Local<v8::ArrayBufferView> view = value.As<v8::ArrayBufferView>();
        out.size = view->ByteLength();
        auto *base = static_cast<uint8_t *>(view->Buffer()->Data());
        out.data = base ? base + view->ByteOffset() : nullptr;
        if (value->IsTypedArray()) {
            const size_t length = value.As<v8::TypedArray>()->Length();
            out.elementSize = length ? out.size / length
                : value->IsFloat32Array() || value->IsInt32Array() || value->IsUint32Array() ? 4
                : value->IsInt16Array() || value->IsUint16Array() ? 2 : value->IsFloat64Array() ? 8 : 1;
        }
        out.valid = true;
    } else if (value->IsArrayBuffer()) {
        v8::Local<v8::ArrayBuffer> buffer = value.As<v8::ArrayBuffer>();
        out.data = static_cast<uint8_t *>(buffer->Data());
        out.size = buffer->ByteLength();
        out.valid = true;
    } else if (value->IsSharedArrayBuffer()) {
        v8::Local<v8::SharedArrayBuffer> buffer = value.As<v8::SharedArrayBuffer>();
        out.data = static_cast<uint8_t *>(buffer->Data());
        out.size = buffer->ByteLength();
        out.valid = true;
    }
    if (!out.data)
        out.size = 0;
    return out;
}

// A WebIDL Float32List, Int32List or Uint32List: the typed array of that
// type, read in place, or any array, converted element by element.
template <class T>
struct List {
    const T *data = nullptr;
    size_t count = 0;
    T small[16];
    std::vector<T> large;
};

template <class T>
bool listArg(const Info &a, int i, List<T> &out)
{
    v8::Local<v8::Value> value = a[i];
    const bool exact = sizeof(T) == 4 && (std::is_floating_point_v<T> ? value->IsFloat32Array()
                                          : std::is_signed_v<T> ? value->IsInt32Array() : value->IsUint32Array());
    if (exact) {
        v8::Local<v8::ArrayBufferView> view = value.As<v8::ArrayBufferView>();
        out.count = view->ByteLength() / sizeof(T);
        if (out.count <= 16) {
            // Small typed arrays live in the JavaScript heap; this reads them without giving them a buffer of their own.
            view->CopyContents(out.small, out.count * sizeof(T));
            out.data = out.small;
        } else {
            out.data = reinterpret_cast<const T *>(static_cast<uint8_t *>(view->Buffer()->Data()) + view->ByteOffset());
        }
        return true;
    }
    if (!value->IsArray() && !value->IsTypedArray()) {
        throwTypeError(a, "parameter is not a list of numbers");
        return false;
    }
    v8::Local<v8::Object> array = value.As<v8::Object>();
    const size_t count = value->IsArray() ? value.As<v8::Array>()->Length() : value.As<v8::TypedArray>()->Length();
    T *target = out.small;
    if (count > 16) {
        out.large.resize(count);
        target = out.large.data();
    }
    v8::Local<v8::Context> context = current(a);
    for (size_t k = 0; k < count; ++k) {
        v8::Local<v8::Value> element;
        if (!array->Get(context, uint32_t(k)).ToLocal(&element))
            return false;
        if constexpr (std::is_floating_point_v<T>)
            target[k] = T(element->NumberValue(context).FromMaybe(0));
        else if constexpr (std::is_signed_v<T>)
            target[k] = element->Int32Value(context).FromMaybe(0);
        else
            target[k] = element->Uint32Value(context).FromMaybe(0);
    }
    out.data = target;
    out.count = count;
    return true;
}

// Applies the srcOffset and srcLength arguments of WebGL 2's array uniforms.
template <class T>
bool sliceArg(Context *c, const Info &a, int offsetIndex, List<T> &list, const char *function)
{
    const size_t offset = a.Length() > offsetIndex ? U(a, offsetIndex) : 0;
    const size_t length = a.Length() > offsetIndex + 1 ? U(a, offsetIndex + 1) : 0;
    if (offset > list.count || length > list.count - offset) {
        c->fail(GL_INVALID_VALUE, function, "srcOffset and srcLength are outside the array");
        return false;
    }
    list.data += offset;
    list.count = length ? length : list.count - offset;
    return true;
}

#define METHOD(name) void name(const Info &a)
#define SELF            \
    Context *c = self(a); \
    if (!c)             \
        return
// A call that only passes numbers on.
#define DIRECT(name, call)  \
    METHOD(name)            \
    {                       \
        SELF;               \
        c->gl.call;         \
    }

// ------------------------------------------------------------------ state

DIRECT(blendColor, BlendColor(F(a, 0), F(a, 1), F(a, 2), F(a, 3)))
DIRECT(blendEquation, BlendEquation(U(a, 0)))
DIRECT(blendEquationSeparate, BlendEquationSeparate(U(a, 0), U(a, 1)))
DIRECT(blendFunc, BlendFunc(U(a, 0), U(a, 1)))
DIRECT(blendFuncSeparate, BlendFuncSeparate(U(a, 0), U(a, 1), U(a, 2), U(a, 3)))
DIRECT(cullFace, CullFace(U(a, 0)))
DIRECT(depthFunc, DepthFunc(U(a, 0)))
DIRECT(depthRange, DepthRangef(F(a, 0), F(a, 1)))
DIRECT(frontFace, FrontFace(U(a, 0)))
DIRECT(hint, Hint(U(a, 0), U(a, 1)))
DIRECT(lineWidth, LineWidth(F(a, 0)))
DIRECT(polygonOffset, PolygonOffset(F(a, 0), F(a, 1)))
DIRECT(sampleCoverage, SampleCoverage(F(a, 0), B(a, 1)))
DIRECT(scissor, Scissor(I(a, 0), I(a, 1), I(a, 2), I(a, 3)))
DIRECT(stencilFunc, StencilFunc(U(a, 0), I(a, 1), U(a, 2)))
DIRECT(stencilFuncSeparate, StencilFuncSeparate(U(a, 0), U(a, 1), I(a, 2), U(a, 3)))
DIRECT(stencilOp, StencilOp(U(a, 0), U(a, 1), U(a, 2)))
DIRECT(stencilOpSeparate, StencilOpSeparate(U(a, 0), U(a, 1), U(a, 2), U(a, 3)))
DIRECT(viewport, Viewport(I(a, 0), I(a, 1), I(a, 2), I(a, 3)))
DIRECT(flush, Flush())
DIRECT(finish, Finish())
DIRECT(generateMipmap, GenerateMipmap(U(a, 0)))

// An internal format of an extension is known to WebGL only when the
// extension is enabled.  The driver would take it without.
bool usableFormat(Context *c, GLenum format, const char *function)
{
    uint32_t extension = 0;
    switch (format) {
    case R16_EXT: case RG16_EXT: case RGB16_EXT: case RGBA16_EXT:
    case R16_SNORM_EXT: case RG16_SNORM_EXT: case RGB16_SNORM_EXT: case RGBA16_SNORM_EXT:
        extension = ExtNorm16;
        break;
    default:
        if (const CompressedFormat *compressed = compressedFormat(format))
            extension = compressed->extension;
        break;
    }
    if (!extension || (c->enabled & extension))
        return true;
    c->fail(GL_INVALID_ENUM, function, "a format whose extension is not enabled");
    return false;
}

METHOD(texStorage2D)
{
    SELF;
    if (usableFormat(c, U(a, 2), "texStorage2D"))
        c->gl.TexStorage2D(U(a, 0), I(a, 1), U(a, 2), I(a, 3), I(a, 4));
}
METHOD(texStorage3D)
{
    SELF;
    if (usableFormat(c, U(a, 2), "texStorage3D"))
        c->gl.TexStorage3D(U(a, 0), I(a, 1), U(a, 2), I(a, 3), I(a, 4), I(a, 5));
}
// WebGL 2 keeps DEPTH_STENCIL, the format of WebGL 1 without a size, for
// renderbuffers (WebGL 2.0, 3.7.5); OpenGL ES 3 has only the sized formats
// and refuses it.  Mapbox GL JS asks for it for the depth and stencil of the
// textures it draws the map into for terrain: refused, those framebuffers
// are incomplete and the ground is not drawn.
void renderbufferStorageCommon(const Info &a, bool multisample)
{
    SELF;
    const char *function = multisample ? "renderbufferStorageMultisample" : "renderbufferStorage";
    const int at = multisample ? 1 : 0;
    const GLenum target = U(a, 0);
    GLenum format = U(a, 1 + at);
    const GLint samples = multisample ? I(a, 1) : 0, w = I(a, 2 + at), h = I(a, 3 + at);
    if (target != GL_RENDERBUFFER)
        return c->fail(GL_INVALID_ENUM, function, "the target is not RENDERBUFFER");
    if (!c->renderbuffer)
        return c->fail(GL_INVALID_OPERATION, function, "no renderbuffer is bound");
    if (w < 0 || h < 0 || samples < 0 || w > c->maxRenderbufferSize || h > c->maxRenderbufferSize)
        return c->fail(GL_INVALID_VALUE, function, "a negative or too large size, or a negative number of samples");
    if (!usableFormat(c, format, function))
        return;
    if (format == GL_DEPTH_STENCIL)
        format = GL_DEPTH24_STENCIL8;
    if (multisample)
        c->gl.RenderbufferStorageMultisample(target, samples, format, w, h);
    else
        c->gl.RenderbufferStorage(target, format, w, h);
}
METHOD(renderbufferStorage)
{
    renderbufferStorageCommon(a, false);
}
METHOD(renderbufferStorageMultisample)
{
    renderbufferStorageCommon(a, true);
}
METHOD(copyTexImage2D)
{
    SELF;
    c->touchDrawingBuffer(false, true);
    c->gl.CopyTexImage2D(U(a, 0), I(a, 1), U(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), I(a, 7));
}
METHOD(copyTexSubImage2D)
{
    SELF;
    c->touchDrawingBuffer(false, true);
    c->gl.CopyTexSubImage2D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), I(a, 7));
}
// copyTexSubImage3D(target, level, xoffset, yoffset, zoffset, x, y, width, height)
METHOD(copyTexSubImage3D)
{
    SELF;
    c->touchDrawingBuffer(false, true);
    c->gl.CopyTexSubImage3D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), I(a, 7), I(a, 8));
}

// A capability of an extension is known only when the extension is enabled.
// The driver would take it without.
bool usableCapability(Context *c, GLenum capability, const char *function)
{
    if (capability < CLIP_DISTANCE0_EXT || capability > CLIP_DISTANCE7_EXT || (c->enabled & ExtClipCullDistance))
        return true;
    c->fail(GL_INVALID_ENUM, function, "a capability of WEBGL_clip_cull_distance, which is not enabled");
    return false;
}

METHOD(enable)
{
    SELF;
    const GLenum capability = U(a, 0);
    if (!usableCapability(c, capability, "enable"))
        return;
    if (capability == GL_SCISSOR_TEST) c->scissorTest = true;
    else if (capability == GL_RASTERIZER_DISCARD) c->rasterizerDiscard = true;
    c->gl.Enable(capability);
}

METHOD(disable)
{
    SELF;
    const GLenum capability = U(a, 0);
    if (!usableCapability(c, capability, "disable"))
        return;
    if (capability == GL_SCISSOR_TEST) c->scissorTest = false;
    else if (capability == GL_RASTERIZER_DISCARD) c->rasterizerDiscard = false;
    c->gl.Disable(capability);
}

METHOD(isEnabled)
{
    SELF;
    a.GetReturnValue().Set(false);
    if (usableCapability(c, U(a, 0), "isEnabled"))
        a.GetReturnValue().Set(c->gl.IsEnabled(U(a, 0)) == GL_TRUE);
}

METHOD(clearColor)
{
    SELF;
    for (int i = 0; i < 4; ++i)
        c->clearColor[i] = F(a, i);
    c->gl.ClearColor(c->clearColor[0], c->clearColor[1], c->clearColor[2], c->clearColor[3]);
}

METHOD(clearDepth)
{
    SELF;
    c->clearDepth = F(a, 0);
    c->gl.ClearDepthf(c->clearDepth);
}

METHOD(clearStencil)
{
    SELF;
    c->clearStencil = I(a, 0);
    c->gl.ClearStencil(c->clearStencil);
}

METHOD(colorMask)
{
    SELF;
    for (int i = 0; i < 4; ++i)
        c->colorMask[i] = B(a, i);
    c->gl.ColorMask(c->colorMask[0], c->colorMask[1], c->colorMask[2], c->colorMask[3]);
}

METHOD(depthMask)
{
    SELF;
    c->depthMask = B(a, 0);
    c->gl.DepthMask(c->depthMask);
}

METHOD(stencilMask)
{
    SELF;
    c->stencilMaskFront = c->stencilMaskBack = U(a, 0);
    c->gl.StencilMask(c->stencilMaskFront);
}

METHOD(stencilMaskSeparate)
{
    SELF;
    const GLenum face = U(a, 0);
    const GLuint mask = U(a, 1);
    if (face == GL_FRONT || face == GL_FRONT_AND_BACK) c->stencilMaskFront = mask;
    if (face == GL_BACK || face == GL_FRONT_AND_BACK) c->stencilMaskBack = mask;
    c->gl.StencilMaskSeparate(face, mask);
}

METHOD(clear)
{
    SELF;
    c->touchDrawingBuffer(true, false);
    c->gl.Clear(U(a, 0));
    if (!c->drawFramebuffer)
        c->markDirty();
}

// clearBuffer{f,i,ui}v(buffer, drawbuffer, values[, srcOffset])
//
// The driver reads four values for a colour buffer and one for the depth or
// the stencil, so the list is checked here.  WebGL also refuses values whose
// type is not the type of the colour buffer (floats for an integer buffer);
// OpenGL ES leaves the result of that undefined.
template <class T>
void clearBufferVector(const Info &a, const char *function, void (*Gl::*call)(GLenum, GLint, const T *))
{
    SELF;
    const GLenum buffer = U(a, 0);
    const GLint drawBuffer = I(a, 1);
    List<T> list;
    if (!listArg(a, 2, list))
        return;
    const bool other = std::is_floating_point_v<T> ? buffer == GL_DEPTH : std::is_signed_v<T> && buffer == GL_STENCIL;
    if (buffer != GL_COLOR && !other)
        return c->fail(GL_INVALID_ENUM, function, "the buffer cannot be cleared with values of this type");
    const size_t offset = a.Length() > 3 ? U(a, 3) : 0, needed = buffer == GL_COLOR ? 4 : 1;
    if (offset > list.count || list.count - offset < needed)
        return c->fail(GL_INVALID_VALUE, function, "the array is too short");
    if (drawBuffer < 0 || drawBuffer >= (buffer == GL_COLOR ? c->maxDrawBuffers : 1))
        return c->fail(GL_INVALID_VALUE, function, "there is no such draw buffer");
    if (buffer == GL_COLOR) {
        // The colour buffer this draw buffer stands for, if any: without one
        // nothing is cleared, and there is no type to compare with.
        const Framebuffer *framebuffer = c->drawFramebuffer.get();
        const GLenum attachment = GL_COLOR_ATTACHMENT0 + GLenum(drawBuffer);
        const bool present = !framebuffer ? drawBuffer == 0 && c->drawBack
            : size_t(drawBuffer) < framebuffer->drawBuffers.size() && framebuffer->drawBuffers[size_t(drawBuffer)] != GL_NONE
                && framebuffer->attachments.count(attachment);
        if (!present)
            return;
        // Its component type: the drawing buffer is RGBA8 or RGB8.
        GLint type = GL_UNSIGNED_NORMALIZED;
        if (framebuffer)
            c->gl.GetFramebufferAttachmentParameteriv(GL_DRAW_FRAMEBUFFER, attachment, GL_FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE, &type);
        const bool matches = std::is_floating_point_v<T> ? type != GL_INT && type != GL_UNSIGNED_INT
            : type == (std::is_signed_v<T> ? GL_INT : GL_UNSIGNED_INT);
        if (!matches)
            return c->fail(GL_INVALID_OPERATION, function, "the values do not have the type of the colour buffer");
    }
    c->touchDrawingBuffer(true, false);
    (c->gl.*call)(buffer, drawBuffer, list.data + offset);
    if (!c->drawFramebuffer)
        c->markDirty();
}
METHOD(clearBufferfv) { clearBufferVector<GLfloat>(a, "clearBufferfv", &Gl::ClearBufferfv); }
METHOD(clearBufferiv) { clearBufferVector<GLint>(a, "clearBufferiv", &Gl::ClearBufferiv); }
METHOD(clearBufferuiv) { clearBufferVector<GLuint>(a, "clearBufferuiv", &Gl::ClearBufferuiv); }

// clearBufferfi(DEPTH_STENCIL, 0, depth, stencil)
METHOD(clearBufferfi)
{
    SELF;
    c->touchDrawingBuffer(true, false);
    c->gl.ClearBufferfi(U(a, 0), I(a, 1), F(a, 2), I(a, 3));
    if (!c->drawFramebuffer)
        c->markDirty();
}

METHOD(pixelStorei)
{
    SELF;
    const GLenum name = U(a, 0);
    switch (name) {
    case UNPACK_FLIP_Y_WEBGL: c->flipY = B(a, 1); return;
    case UNPACK_PREMULTIPLY_ALPHA_WEBGL: c->premultiply = B(a, 1); return;
    case UNPACK_COLORSPACE_CONVERSION_WEBGL: return; // images are not colour-converted either way
    case GL_UNPACK_ALIGNMENT:
    case GL_PACK_ALIGNMENT: {
        const GLint value = I(a, 1);
        if (value != 1 && value != 2 && value != 4 && value != 8)
            return c->fail(GL_INVALID_VALUE, "pixelStorei", "the alignment must be 1, 2, 4 or 8");
        (name == GL_UNPACK_ALIGNMENT ? c->unpackAlignment : c->packAlignment) = value;
        c->gl.PixelStorei(name, value);
        return;
    }
    case GL_UNPACK_ROW_LENGTH: case GL_UNPACK_SKIP_ROWS: case GL_UNPACK_SKIP_PIXELS: case GL_UNPACK_IMAGE_HEIGHT:
    case GL_UNPACK_SKIP_IMAGES: case GL_PACK_ROW_LENGTH: case GL_PACK_SKIP_ROWS: case GL_PACK_SKIP_PIXELS:
        // The size checks of uploads and read-backs assume these are zero.
        if (I(a, 1) != 0)
            c->fail(GL_INVALID_OPERATION, "pixelStorei", "row length and skip parameters are not supported");
        return;
    default:
        return c->fail(GL_INVALID_ENUM, "pixelStorei", "unknown parameter");
    }
}

METHOD(getError)
{
    Context *c = anySelf(a);
    if (!c)
        return;
    if (c->lost) {
        // Reported once, as WebGL asks.
        a.GetReturnValue().Set(c->lostReported ? uint32_t(GL_NO_ERROR) : uint32_t(CONTEXT_LOST_WEBGL));
        c->lostReported = true;
        return;
    }
    GLenum error = c->error;
    c->error = GL_NO_ERROR;
    if (error == GL_NO_ERROR)
        error = c->gl.GetError();
    a.GetReturnValue().Set(uint32_t(error));
}

METHOD(isContextLost)
{
    Context *c = anySelf(a);
    if (c)
        a.GetReturnValue().Set(c->lost);
}

METHOD(drawingBufferWidth)
{
    Context *c = anySelf(a);
    if (c)
        a.GetReturnValue().Set(c->width);
}

METHOD(drawingBufferHeight)
{
    Context *c = anySelf(a);
    if (c)
        a.GetReturnValue().Set(c->height);
}

// ---------------------------------------------------------------- buffers

Ref<Buffer> *bufferSlot(Context *c, GLenum target)
{
    switch (target) {
    case GL_ARRAY_BUFFER: return &c->arrayBuffer;
    case GL_ELEMENT_ARRAY_BUFFER: return &c->vertexArray->elements;
    case GL_UNIFORM_BUFFER: return &c->uniformBuffer;
    case GL_PIXEL_PACK_BUFFER: return &c->pixelPackBuffer;
    case GL_PIXEL_UNPACK_BUFFER: return &c->pixelUnpackBuffer;
    case GL_COPY_READ_BUFFER: return &c->copyReadBuffer;
    case GL_COPY_WRITE_BUFFER: return &c->copyWriteBuffer;
    case GL_TRANSFORM_FEEDBACK_BUFFER: return &c->transformFeedbackBuffer;
    default: return nullptr;
    }
}

// WebGL: a buffer bound to an indexed TRANSFORM_FEEDBACK_BUFFER binding of
// the bound transform feedback object cannot be used through any other
// binding point, whether transform feedback is active or not.  Reading and
// writing it in one draw would be undefined in OpenGL ES.
bool feedbackOutput(Context *c, const Buffer *buffer)
{
    const TransformFeedback *feedback = c->transformFeedback;
    if (!feedback->bound || !buffer)
        return false;
    for (const BufferRange &binding : feedback->buffers)
        if (binding.buffer.get() == buffer)
            return true;
    return false;
}

bool notFeedbackOutput(Context *c, const Buffer *buffer, const char *function)
{
    if (!feedbackOutput(c, buffer))
        return true;
    c->fail(GL_INVALID_OPERATION, function, "the buffer is bound for transform feedback output");
    return false;
}

// The buffer bound to `target`, for a call that uses it (`use`): the
// generic TRANSFORM_FEEDBACK_BUFFER binding is the one way to a buffer that
// transform feedback writes.
Buffer *boundBuffer(Context *c, GLenum target, const char *function, bool use = true)
{
    Ref<Buffer> *slot = bufferSlot(c, target);
    if (!slot) {
        c->fail(GL_INVALID_ENUM, function, "unsupported buffer target");
        return nullptr;
    }
    if (!*slot) {
        c->fail(GL_INVALID_OPERATION, function, "no buffer is bound to the target");
        return nullptr;
    }
    if (use && target != GL_TRANSFORM_FEEDBACK_BUFFER && !notFeedbackOutput(c, slot->get(), function))
        return nullptr;
    return slot->get();
}

// WebGL keeps index buffers apart from all others, so that the indices of a
// buffer can be checked.
bool usableAs(Context *c, Buffer *buffer, GLenum target, const char *function)
{
    const Buffer::Use use = target == GL_ELEMENT_ARRAY_BUFFER ? Buffer::Use::Elements : Buffer::Use::Other;
    if (buffer->use == Buffer::Use::None)
        buffer->use = use;
    if (buffer->use == use)
        return true;
    c->fail(GL_INVALID_OPERATION, function, "a buffer cannot be used both for indices and for other data");
    return false;
}

METHOD(createBuffer)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenBuffers(1, &name);
    Buffer *buffer;
    a.GetReturnValue().Set(create(c, buffer, name));
}

METHOD(bindBuffer)
{
    SELF;
    const GLenum target = U(a, 0);
    bool ok;
    Buffer *buffer = object<Buffer>(c, a, 1, "bindBuffer", ok);
    if (!ok)
        return;
    Ref<Buffer> *slot = bufferSlot(c, target);
    if (!slot)
        return c->fail(GL_INVALID_ENUM, "bindBuffer", "unsupported buffer target");
    if (buffer && !usableAs(c, buffer, target, "bindBuffer"))
        return;
    slot->reset(buffer);
    c->gl.BindBuffer(target, buffer ? buffer->name : 0);
}

void bindIndexed(const Info &a, bool range)
{
    SELF;
    const char *function = range ? "bindBufferRange" : "bindBufferBase";
    const GLenum target = U(a, 0);
    const GLuint index = U(a, 1);
    bool ok;
    Buffer *buffer = object<Buffer>(c, a, 2, function, ok);
    if (!ok)
        return;
    // The bindings of the target, and the generic binding that the call also sets.
    std::vector<BufferRange> *bindings;
    Ref<Buffer> *generic;
    size_t offsetAlignment, sizeAlignment;
    TransformFeedback *feedback = c->transformFeedback;
    switch (target) {
    case GL_UNIFORM_BUFFER:
        bindings = &c->uniformBindings;
        generic = &c->uniformBuffer;
        offsetAlignment = size_t(c->uniformOffsetAlignment);
        sizeAlignment = 1;
        break;
    case GL_TRANSFORM_FEEDBACK_BUFFER:
        if (feedback->active)
            return c->fail(GL_INVALID_OPERATION, function, "transform feedback is active");
        bindings = &feedback->buffers;
        generic = &c->transformFeedbackBuffer;
        offsetAlignment = sizeAlignment = 4; // OpenGL ES 3.0, 2.15.2
        break;
    default:
        return c->fail(GL_INVALID_ENUM, function, "not UNIFORM_BUFFER or TRANSFORM_FEEDBACK_BUFFER");
    }
    if (index >= bindings->size())
        return c->fail(GL_INVALID_VALUE, function, "the index is beyond the bindings of the target");
    if (buffer && !usableAs(c, buffer, target, function))
        return;
    BufferRange &binding = (*bindings)[index];
    size_t offset = 0, size = 0;
    if (range && buffer) {
        // The driver would refuse these too; then the binding kept here would differ from its own.
        if (!offsetArg(a, 3, offset) || !offsetArg(a, 4, size) || size == 0 || size > size_t(PTRDIFF_MAX)
            || offset > size_t(PTRDIFF_MAX) || offset % offsetAlignment || size % sizeAlignment)
            return c->fail(GL_INVALID_VALUE, function, "the offset or the size is out of range, or not aligned");
    }
    binding.buffer.reset(buffer);
    binding.whole = !range;
    binding.offset = offset;
    binding.size = size;
    generic->reset(buffer);
    if (target == GL_TRANSFORM_FEEDBACK_BUFFER)
        feedback->count();
    if (range && buffer)
        c->gl.BindBufferRange(target, index, buffer->name, GLintptr(offset), GLsizeiptr(size));
    else
        c->gl.BindBufferBase(target, index, buffer ? buffer->name : 0);
}
METHOD(bindBufferBase) { bindIndexed(a, false); }
METHOD(bindBufferRange) { bindIndexed(a, true); }

METHOD(deleteBuffer)
{
    SELF;
    bool ok;
    Buffer *buffer = toDelete<Buffer>(c, a, 0, "deleteBuffer", ok);
    if (!buffer)
        return;
    // OpenGL takes the buffer out of the bindings of the current context and
    // of the current vertex array.  The same here, so that a later draw finds
    // an attribute without a buffer instead of memory that was given back.
    buffer->deleted = true;
    if (c->arrayBuffer.get() == buffer) c->arrayBuffer.reset();
    if (c->uniformBuffer.get() == buffer) c->uniformBuffer.reset();
    if (c->pixelPackBuffer.get() == buffer) c->pixelPackBuffer.reset();
    if (c->copyReadBuffer.get() == buffer) c->copyReadBuffer.reset();
    if (c->copyWriteBuffer.get() == buffer) c->copyWriteBuffer.reset();
    if (c->transformFeedbackBuffer.get() == buffer) c->transformFeedbackBuffer.reset();
    for (BufferRange &binding : c->transformFeedback->buffers)
        if (binding.buffer.get() == buffer) binding.buffer.reset();
    c->transformFeedback->count();
    if (c->pixelUnpackBuffer.get() == buffer) {
        c->pixelUnpackBuffer.reset();
        // Said to the driver in words, although it does the same by itself:
        // the queue of the GL thread follows this binding to know whether
        // the pointer of an upload is an offset (glqueue.cpp).
        c->gl.BindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);
    }
    for (Context::Indexed &binding : c->uniformBindings)
        if (binding.buffer.get() == buffer) binding.buffer.reset();
    for (Attribute &attribute : c->vertexArray->attributes)
        if (attribute.buffer.get() == buffer) attribute.buffer.reset();
    if (c->vertexArray->elements.get() == buffer) c->vertexArray->elements.reset();
    c->gl.DeleteBuffers(1, &buffer->name);
    buffer->shadow = {};
    buffer->indices.clear();
}

METHOD(bufferData)
{
    SELF;
    const GLenum target = U(a, 0), usage = U(a, 2);
    Buffer *buffer = boundBuffer(c, target, "bufferData");
    if (!buffer)
        return;
    const uint8_t *data = nullptr;
    size_t size = 0;
    if (a[1]->IsNumber()) {
        if (!offsetArg(a, 1, size) || size > size_t(PTRDIFF_MAX))
            return c->fail(GL_INVALID_VALUE, "bufferData", "the size is out of range");
    } else {
        const Bytes bytes = bytesOf(a[1]);
        if (!bytes.valid)
            return c->fail(GL_INVALID_VALUE, "bufferData", "no data");
        data = bytes.data;
        size = bytes.size;
        if (a.Length() > 3) { // (target, view, usage, srcOffset[, length]), counted in elements
            const size_t offset = size_t(U(a, 3)) * bytes.elementSize;
            const size_t length = a.Length() > 4 ? size_t(U(a, 4)) * bytes.elementSize : 0;
            if (offset > bytes.size || length > bytes.size - offset)
                return c->fail(GL_INVALID_VALUE, "bufferData", "srcOffset and length are outside the array");
            data = bytes.data + offset;
            size = length ? length : bytes.size - offset;
        }
    }
    // A buffer made without data holds zeros, as WebGL requires.
    std::vector<uint8_t> zeros;
    if (!data && size) {
        zeros.resize(size);
        data = zeros.data();
    }
    // The size kept here decides whether a draw may read the buffer, so it
    // must be the size the driver really gave it.
    switch (usage) {
    case GL_STREAM_DRAW: case GL_STREAM_READ: case GL_STREAM_COPY: case GL_STATIC_DRAW: case GL_STATIC_READ:
    case GL_STATIC_COPY: case GL_DYNAMIC_DRAW: case GL_DYNAMIC_READ: case GL_DYNAMIC_COPY:
        break;
    default:
        // What the driver would refuse; the buffer counts as empty, as after
        // any refusal.
        c->fail(GL_INVALID_ENUM, "bufferData", "unknown usage; the buffer is treated as empty");
        buffer->size = 0;
        buffer->indices.clear();
        buffer->shadow.clear();
        buffer->copied = buffer->use == Buffer::Use::Elements;
        return;
    }
    // Calls queued for another thread are checked there, and a refusal, which
    // can then only be for want of memory, loses the context
    // (docs/glthread.md, 2.4).  A large buffer is checked here, so that a
    // page that asks for too much gets an error instead.
    if (c->gl.queueFailed && size < glQueueCheckedBufferBytes) {
        c->gl.BufferData(target, GLsizeiptr(size), data, usage);
    } else {
        c->drainDriverErrors();
        c->gl.BufferData(target, GLsizeiptr(size), data, usage);
        if (const GLenum code = c->gl.GetError()) {
            c->fail(code, "bufferData", "the driver refused the call; the buffer is treated as empty");
            size = 0;
        }
    }
    buffer->size = size;
    buffer->usage = usage;
    buffer->indices.clear();
    buffer->copied = buffer->use == Buffer::Use::Elements
        || (c->gl.queueFailed && !buffer->packed && size && size <= replacedBufferBytes
            && (usage == GL_DYNAMIC_DRAW || usage == GL_STREAM_DRAW));
    if (buffer->copied)
        buffer->shadow.assign(data, data + size);
    else
        buffer->shadow = {};
}

METHOD(bufferSubData)
{
    SELF;
    const GLenum target = U(a, 0);
    Buffer *buffer = boundBuffer(c, target, "bufferSubData");
    if (!buffer)
        return;
    size_t destination;
    if (!offsetArg(a, 1, destination))
        return c->fail(GL_INVALID_VALUE, "bufferSubData", "the offset is negative");
    const Bytes bytes = bytesOf(a[2]);
    if (!bytes.valid)
        return throwTypeError(a, "bufferSubData: the data must be an ArrayBuffer or a view");
    const size_t offset = a.Length() > 3 ? size_t(U(a, 3)) * bytes.elementSize : 0;
    const size_t length = a.Length() > 4 ? size_t(U(a, 4)) * bytes.elementSize : 0;
    if (offset > bytes.size || length > bytes.size - offset)
        return c->fail(GL_INVALID_VALUE, "bufferSubData", "srcOffset and length are outside the array");
    const size_t size = length ? length : bytes.size - offset;
    if (destination > buffer->size || size > buffer->size - destination)
        return c->fail(GL_INVALID_VALUE, "bufferSubData", "the data does not fit in the buffer");
    if (!size)
        return;
    // A buffer the GPU may still read from gets new storage, so that the
    // driver does not wait for the GPU to finish with the old (on the
    // Raspberry Pi 4 such a wait held the GL thread for up to 80 ms): when all
    // of it is written, and, with the copy kept of a small buffer the page
    // changes often, when a part of it is.  Mapbox GL JS writes the first
    // part of such buffers several times per second.
    // Queued calls only: a refusal there loses the context (docs/glthread.md,
    // 2.4), so the size kept here stays right.
    const bool whole = destination == 0 && size == buffer->size;
    if (buffer->copied)
        memcpy(buffer->shadow.data() + destination, bytes.data + offset, size);
    if (c->gl.queueFailed && whole && size < glQueueCheckedBufferBytes)
        c->gl.BufferData(target, GLsizeiptr(size), bytes.data + offset, buffer->usage);
    else if (c->gl.queueFailed && buffer->copied && buffer->size <= replacedBufferBytes)
        c->gl.BufferData(target, GLsizeiptr(buffer->size), buffer->shadow.data(), buffer->usage);
    else
        c->gl.BufferSubData(target, GLintptr(destination), GLsizeiptr(size), bytes.data + offset);
    if (buffer->use == Buffer::Use::Elements)
        buffer->indices.clear();
}

METHOD(getBufferParameter)
{
    SELF;
    const GLenum target = U(a, 0), name = U(a, 1);
    Buffer *buffer = boundBuffer(c, target, "getBufferParameter", false);
    a.GetReturnValue().SetNull();
    if (!buffer)
        return;
    if (name == GL_BUFFER_SIZE)
        a.GetReturnValue().Set(double(buffer->size));
    else
        c->fail(GL_INVALID_ENUM, "getBufferParameter", "only BUFFER_SIZE is supported");
}

// getBufferSubData(target, srcByteOffset, dstView[, dstOffset[, length]])
METHOD(getBufferSubData)
{
    SELF;
    const GLenum target = U(a, 0);
    Buffer *buffer = boundBuffer(c, target, "getBufferSubData");
    if (!buffer)
        return;
    if (target == GL_TRANSFORM_FEEDBACK_BUFFER && c->activeFeedbacks)
        return c->fail(GL_INVALID_OPERATION, "getBufferSubData", "transform feedback is active");
    size_t source;
    if (!offsetArg(a, 1, source))
        return c->fail(GL_INVALID_VALUE, "getBufferSubData", "the offset is negative");
    if (!a[2]->IsArrayBufferView())
        return throwTypeError(a, "getBufferSubData: the destination must be a view of an ArrayBuffer");
    const Bytes bytes = bytesOf(a[2]);
    const size_t offset = a.Length() > 3 ? size_t(U(a, 3)) * bytes.elementSize : 0;
    const size_t length = a.Length() > 4 ? size_t(U(a, 4)) * bytes.elementSize : 0;
    if (offset > bytes.size || length > bytes.size - offset)
        return c->fail(GL_INVALID_VALUE, "getBufferSubData", "dstOffset and length are outside the array");
    const size_t size = length ? length : bytes.size - offset;
    if (source > buffer->size || size > buffer->size - source)
        return c->fail(GL_INVALID_VALUE, "getBufferSubData", "the range is outside the buffer");
    if (!size)
        return;
    if (buffer->copied) {
        memcpy(bytes.data + offset, buffer->shadow.data() + source, size);
        return;
    }
    // OpenGL ES has no glGetBufferSubData.
    const void *mapped = c->gl.MapBufferRange(target, GLintptr(source), GLsizeiptr(size), GL_MAP_READ_BIT);
    if (!mapped)
        return;
    memcpy(bytes.data + offset, mapped, size);
    c->gl.UnmapBuffer(target);
}

// copyBufferSubData(readTarget, writeTarget, readOffset, writeOffset, size)
METHOD(copyBufferSubData)
{
    SELF;
    const char *function = "copyBufferSubData";
    const GLenum readTarget = U(a, 0), writeTarget = U(a, 1);
    Buffer *source = boundBuffer(c, readTarget, function);
    if (!source)
        return;
    Buffer *target = boundBuffer(c, writeTarget, function);
    if (!target)
        return;
    size_t from, to, size;
    if (!offsetArg(a, 2, from) || !offsetArg(a, 3, to) || !offsetArg(a, 4, size))
        return c->fail(GL_INVALID_VALUE, function, "a negative offset or size");
    if (from > source->size || size > source->size - from || to > target->size || size > target->size - to)
        return c->fail(GL_INVALID_VALUE, function, "the range is outside a buffer");
    if (source == target && from < to + size && to < from + size)
        return c->fail(GL_INVALID_VALUE, function, "the ranges overlap in the same buffer");
    // A buffer bound so is either an index buffer or not: both are, or neither.
    if ((source->use == Buffer::Use::Elements) != (target->use == Buffer::Use::Elements))
        return c->fail(GL_INVALID_OPERATION, function, "one buffer holds indices and the other does not");
    if (!size)
        return;
    c->gl.CopyBufferSubData(readTarget, writeTarget, GLintptr(from), GLintptr(to), GLsizeiptr(size));
    // The copy kept of an index buffer follows: the source, an index buffer
    // too, has one.  Of another buffer the copy is only a help and is
    // dropped, so that the contents are never read back from the GPU.
    if (target->copied && source->copied)
        memmove(target->shadow.data() + to, source->shadow.data() + from, size);
    else if (target->copied) {
        target->copied = false;
        target->shadow = {};
    }
    if (target->use == Buffer::Use::Elements)
        target->indices.clear();
}

// ---------------------------------------------------------- vertex arrays

METHOD(createVertexArray)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenVertexArrays(1, &name);
    VertexArray *array;
    a.GetReturnValue().Set(create(c, array, name));
    array->attributes.resize(size_t(c->maxAttributes));
}

METHOD(bindVertexArray)
{
    SELF;
    bool ok;
    VertexArray *array = object<VertexArray>(c, a, 0, "bindVertexArray", ok);
    if (!ok)
        return;
    c->boundVertexArray.reset(array);
    c->vertexArray = array ? array : &c->defaultVertexArray;
    c->gl.BindVertexArray(array ? array->name : 0);
}

METHOD(deleteVertexArray)
{
    SELF;
    bool ok;
    VertexArray *array = toDelete<VertexArray>(c, a, 0, "deleteVertexArray", ok);
    if (!array)
        return;
    array->deleted = true;
    if (c->boundVertexArray.get() == array) {
        c->boundVertexArray.reset();
        c->vertexArray = &c->defaultVertexArray;
    }
    c->gl.DeleteVertexArrays(1, &array->name);
    for (Attribute &attribute : array->attributes)
        attribute.buffer.reset();
    array->elements.reset();
}

inline bool attributeIndex(Context *c, GLuint index, const char *function)
{
    if (index < GLuint(c->maxAttributes))
        return true;
    c->fail(GL_INVALID_VALUE, function, "the index is beyond MAX_VERTEX_ATTRIBS");
    return false;
}

METHOD(enableVertexAttribArray)
{
    SELF;
    const GLuint index = U(a, 0);
    if (!attributeIndex(c, index, "enableVertexAttribArray"))
        return;
    c->vertexArray->attributes[index].enabled = true;
    c->vertexArray->enabled |= 1u << index;
    c->gl.EnableVertexAttribArray(index);
}

METHOD(disableVertexAttribArray)
{
    SELF;
    const GLuint index = U(a, 0);
    if (!attributeIndex(c, index, "disableVertexAttribArray"))
        return;
    c->vertexArray->attributes[index].enabled = false;
    c->vertexArray->enabled &= ~(1u << index);
    c->gl.DisableVertexAttribArray(index);
}

void attribPointer(const Info &a, bool integer)
{
    SELF;
    const char *function = integer ? "vertexAttribIPointer" : "vertexAttribPointer";
    const GLuint index = U(a, 0);
    const GLint size = I(a, 1);
    const GLenum type = U(a, 2);
    const GLint stride = I(a, integer ? 3 : 4);
    size_t offset;
    if (!attributeIndex(c, index, function))
        return;
    if (!offsetArg(a, integer ? 4 : 5, offset) || size < 1 || size > 4 || stride < 0 || stride > 255)
        return c->fail(GL_INVALID_VALUE, function, "the size, the stride or the offset is out of range");
    size_t typeBytes;
    bool packed = false;
    switch (type) {
    case GL_BYTE: case GL_UNSIGNED_BYTE: typeBytes = 1; break;
    case GL_SHORT: case GL_UNSIGNED_SHORT: typeBytes = 2; break;
    case GL_INT: case GL_UNSIGNED_INT: typeBytes = 4; break;
    case GL_FLOAT: typeBytes = 4; if (integer) return c->fail(GL_INVALID_ENUM, function, "not an integer type"); break;
    case GL_HALF_FLOAT: typeBytes = 2; if (integer) return c->fail(GL_INVALID_ENUM, function, "not an integer type"); break;
    case GL_INT_2_10_10_10_REV: case GL_UNSIGNED_INT_2_10_10_10_REV:
        typeBytes = 4; packed = true;
        if (integer || size != 4) return c->fail(GL_INVALID_OPERATION, function, "a packed type needs four components");
        break;
    default: return c->fail(GL_INVALID_ENUM, function, "unknown type");
    }
    if (offset % typeBytes || size_t(stride) % typeBytes)
        return c->fail(GL_INVALID_OPERATION, function, "the stride and the offset must be multiples of the type's size");
    Buffer *buffer = c->arrayBuffer.get();
    if (!buffer && offset != 0)
        return c->fail(GL_INVALID_OPERATION, function, "no buffer is bound to ARRAY_BUFFER");
    Attribute &attribute = c->vertexArray->attributes[index];
    attribute.buffer.reset(buffer);
    attribute.elementBytes = packed ? 4 : typeBytes * size_t(size);
    attribute.stride = stride ? size_t(stride) : attribute.elementBytes;
    attribute.offset = offset;
    const void *pointer = reinterpret_cast<const void *>(uintptr_t(offset));
    if (integer)
        c->gl.VertexAttribIPointer(index, size, type, stride, pointer);
    else
        c->gl.VertexAttribPointer(index, size, type, B(a, 3), stride, pointer);
}
METHOD(vertexAttribPointer) { attribPointer(a, false); }
METHOD(vertexAttribIPointer) { attribPointer(a, true); }

METHOD(vertexAttribDivisor)
{
    SELF;
    const GLuint index = U(a, 0);
    if (!attributeIndex(c, index, "vertexAttribDivisor"))
        return;
    c->vertexArray->attributes[index].divisor = U(a, 1);
    c->gl.VertexAttribDivisor(index, U(a, 1));
}

// Sets the current value of attribute `index` and keeps it.
template <class T>
void setAttributeValue(Context *c, GLuint index, const T (&v)[4])
{
    Context::AttributeValue &value = c->attributeValues[index];
    value.type = std::is_floating_point_v<T> ? GL_FLOAT : std::is_signed_v<T> ? GL_INT : GL_UNSIGNED_INT;
    memcpy(value.bits, v, sizeof(value.bits));
    if constexpr (std::is_floating_point_v<T>)
        c->gl.VertexAttrib4f(index, v[0], v[1], v[2], v[3]);
    else if constexpr (std::is_signed_v<T>)
        c->gl.VertexAttribI4i(index, v[0], v[1], v[2], v[3]);
    else
        c->gl.VertexAttribI4ui(index, v[0], v[1], v[2], v[3]);
}

// vertexAttrib{1234}f(index, x[, y[, z[, w]]]): the missing ones are 0, 0, 1.
void attributeFloats(const Info &a, int components, const char *function)
{
    SELF;
    const GLuint index = U(a, 0);
    if (!attributeIndex(c, index, function))
        return;
    GLfloat v[4] = {0, 0, 0, 1};
    for (int k = 0; k < components; ++k)
        v[k] = F(a, 1 + k);
    setAttributeValue(c, index, v);
}
METHOD(vertexAttrib1f) { attributeFloats(a, 1, "vertexAttrib1f"); }
METHOD(vertexAttrib2f) { attributeFloats(a, 2, "vertexAttrib2f"); }
METHOD(vertexAttrib3f) { attributeFloats(a, 3, "vertexAttrib3f"); }
METHOD(vertexAttrib4f) { attributeFloats(a, 4, "vertexAttrib4f"); }
METHOD(vertexAttribI4i)
{
    SELF;
    if (!attributeIndex(c, U(a, 0), "vertexAttribI4i"))
        return;
    const GLint v[4] = {I(a, 1), I(a, 2), I(a, 3), I(a, 4)};
    setAttributeValue(c, U(a, 0), v);
}
METHOD(vertexAttribI4ui)
{
    SELF;
    if (!attributeIndex(c, U(a, 0), "vertexAttribI4ui"))
        return;
    const GLuint v[4] = {U(a, 1), U(a, 2), U(a, 3), U(a, 4)};
    setAttributeValue(c, U(a, 0), v);
}

// vertexAttrib{1234}fv(index, values) and vertexAttribI4{i,ui}v: the first
// values of the list.
template <class T>
void attributeList(const Info &a, size_t components, const char *function)
{
    SELF;
    const GLuint index = U(a, 0);
    List<T> list;
    if (!listArg(a, 1, list) || !attributeIndex(c, index, function))
        return;
    if (list.count < components)
        return c->fail(GL_INVALID_VALUE, function, "the array is too short");
    T v[4] = {0, 0, 0, 1};
    for (size_t k = 0; k < components; ++k)
        v[k] = list.data[k];
    setAttributeValue(c, index, v);
}
METHOD(vertexAttrib1fv) { attributeList<GLfloat>(a, 1, "vertexAttrib1fv"); }
METHOD(vertexAttrib2fv) { attributeList<GLfloat>(a, 2, "vertexAttrib2fv"); }
METHOD(vertexAttrib3fv) { attributeList<GLfloat>(a, 3, "vertexAttrib3fv"); }
METHOD(vertexAttrib4fv) { attributeList<GLfloat>(a, 4, "vertexAttrib4fv"); }
METHOD(vertexAttribI4iv) { attributeList<GLint>(a, 4, "vertexAttribI4iv"); }
METHOD(vertexAttribI4uiv) { attributeList<GLuint>(a, 4, "vertexAttribI4uiv"); }

// ---------------------------------------------------- shaders and programs

METHOD(createShader)
{
    SELF;
    c->collectGarbage();
    const GLenum type = U(a, 0);
    a.GetReturnValue().SetNull();
    if (type != GL_VERTEX_SHADER && type != GL_FRAGMENT_SHADER)
        return c->fail(GL_INVALID_ENUM, "createShader", "unknown shader type");
    Shader *shader;
    a.GetReturnValue().Set(create(c, shader, c->gl.CreateShader(type)));
    shader->type = type;
}

METHOD(createProgram)
{
    SELF;
    c->collectGarbage();
    Program *program;
    a.GetReturnValue().Set(create(c, program, c->gl.CreateProgram()));
}

METHOD(shaderSource)
{
    SELF;
    Shader *shader = required<Shader>(c, a, 0, "shaderSource");
    if (!shader)
        return;
    // It goes to the driver when the shader is compiled.
    shader->source = utf8(a, 1);
}

METHOD(getShaderSource)
{
    SELF;
    a.GetReturnValue().SetNull();
    if (Shader *shader = required<Shader>(c, a, 0, "getShaderSource"))
        a.GetReturnValue().Set(v8::String::NewFromUtf8(a.GetIsolate(), shader->source.data(), v8::NewStringType::kNormal, int(shader->source.size())).ToLocalChecked());
}

// What the two WebGL extensions with a part in GLSL add to it, written in
// GLSL the driver knows.  GLSL ES 3.00 goes to the driver as it is otherwise
// (docs/research/webgl2.md, 4.6), and so does a source that names neither.
//
//  - WEBGL_multi_draw: "#extension GL_ANGLE_multi_draw" gives a vertex shader
//    gl_DrawID, the number of the draw within a multi-draw.  OpenGL ES has no
//    such variable.  It becomes a uniform that the multi-draw functions set
//    before each draw (drawIdUniform), as in ANGLE.
//  - WEBGL_clip_cull_distance: "#extension GL_ANGLE_clip_cull_distance" is
//    GL_EXT_clip_cull_distance for the driver.
//
// Both names are also macros with the value 1 once their extension is
// enabled ("#ifdef GL_ANGLE_multi_draw").  A shader cannot define a macro
// whose name starts with "GL_", so the name is replaced wherever it stands
// by one that can be defined, and that is defined after the #version line.
// Lines keep their numbers, for the messages of the compiler: no line is
// taken out, and "#line" follows what is put in.
void replaceName(std::string &line, std::string_view name, std::string_view by)
{
    const auto letter = [](char c) { return isalnum(static_cast<unsigned char>(c)) || c == '_'; };
    for (size_t at = line.find(name); at != std::string::npos; at = line.find(name, at)) {
        const size_t end = at + name.size();
        if ((at > 0 && letter(line[at - 1])) || (end < line.size() && letter(line[end]))) {
            at = end;
            continue;
        }
        line.replace(at, name.size(), by);
        at += by.size();
    }
}

std::string translateShader(const Shader &shader, uint32_t enabled)
{
    static constexpr std::string_view multiDraw = "GL_ANGLE_multi_draw", clipCull = "GL_ANGLE_clip_cull_distance";
    static constexpr std::string_view multiDrawMacro = "webgl_ANGLE_multi_draw", clipCullMacro = "webgl_ANGLE_clip_cull_distance";
    const std::string &source = shader.source;
    const bool hasMultiDraw = (enabled & ExtMultiDraw) && source.find(multiDraw) != std::string::npos;
    const bool hasClipCull = (enabled & ExtClipCullDistance) && source.find(clipCull) != std::string::npos;
    if (!hasMultiDraw && !hasClipCull)
        return source;

    std::vector<std::string> lines;
    size_t versionLine = 0;   // the number of the #version line, from 1; 0 without one
    size_t declareAfter = 0;  // the uniform is declared after this line
    size_t lastExtension = 0; // the last #extension line that stays one
    bool drawId = false;      // a vertex shader that turned GL_ANGLE_multi_draw on
    bool comment = false;     // inside /* */
    bool first = true;        // nothing but comments so far: #version may still come
    bool pending = false;     // the uniform is still to be declared
    int depth = 0;            // of #if
    for (size_t start = 0; start <= source.size();) {
        size_t end = source.find('\n', start);
        if (end == std::string::npos)
            end = source.size();
        std::string line = source.substr(start, end - start);
        start = end + 1;
        // The line without its comments.
        const bool beganInComment = comment;
        std::string code;
        for (size_t i = 0; i < line.size(); ++i) {
            const bool pair = i + 1 < line.size();
            if (comment) {
                if (pair && line[i] == '*' && line[i + 1] == '/') {
                    comment = false;
                    code += ' ';
                    ++i;
                }
            } else if (pair && line[i] == '/' && line[i + 1] == '*') {
                comment = true;
                ++i;
            } else if (pair && line[i] == '/' && line[i + 1] == '/') {
                break;
            } else {
                code += line[i];
            }
        }
        const std::string_view text = code;
        size_t at = text.find_first_not_of(" \t\r");
        // A directive: '#' is the first thing on the line.
        if (at != std::string_view::npos && text[at] == '#') {
            const auto word = [&] {
                at = std::min(text.find_first_not_of(" \t", at), text.size());
                const size_t from = at;
                while (at < text.size() && (isalnum(static_cast<unsigned char>(text[at])) || text[at] == '_'))
                    ++at;
                return text.substr(from, at - from);
            };
            ++at;
            const std::string_view directive = word();
            std::string replaced;
            bool replace = false;
            if (directive == "version" && first) {
                versionLine = lines.size() + 1;
            } else if (directive == "if" || directive == "ifdef" || directive == "ifndef") {
                ++depth;
            } else if (directive == "endif") {
                --depth;
            } else if (directive == "extension") {
                const std::string_view name = word();
                at = std::min(text.find_first_not_of(" \t", at), text.size());
                if (at < text.size() && text[at] == ':')
                    ++at;
                const std::string_view behavior = word();
                if (hasMultiDraw && name == multiDraw) {
                    // The directive goes; a vertex shader that turns the extension on gets gl_DrawID.
                    replace = true;
                    if (shader.type == GL_VERTEX_SHADER && behavior != "disable") {
                        replaced = std::string("#define gl_DrawID ") + drawIdUniform;
                        drawId = true;
                    }
                } else {
                    if (hasClipCull && name == clipCull) {
                        replace = true;
                        replaced = "#extension GL_EXT_clip_cull_distance : " + std::string(behavior);
                    }
                    lastExtension = lines.size() + 1;
                }
            }
            // A comment that ends or begins on the line is kept whole.
            if (replace)
                line = (beganInComment ? "*/ " : "") + replaced + (comment ? " /*" : "");
        }
        if (at != std::string_view::npos)
            first = false;
        if (hasMultiDraw)
            replaceName(line, multiDraw, multiDrawMacro);
        if (hasClipCull)
            replaceName(line, clipCull, clipCullMacro);
        lines.push_back(std::move(line));
        // The driver takes no #extension after a declaration, so the uniform
        // is declared after the last one, and outside every #if.
        if (lastExtension == lines.size())
            pending = true;
        if (pending && depth <= 0) {
            declareAfter = lines.size();
            pending = false;
        }
    }
    // Without another #extension: at the start.
    if (!declareAfter)
        declareAfter = versionLine;

    std::string prologue;
    if (hasMultiDraw)
        prologue += "#define " + std::string(multiDrawMacro) + " 1\n";
    if (hasClipCull)
        prologue += "#define " + std::string(clipCullMacro) + " 1\n";
    // "#line n": the line after it is line n (GLSL ES 3.00, 3.4; Mesa does
    // the same for GLSL ES 1.00).
    std::string out;
    out.reserve(source.size() + 256);
    const std::string declaration = drawId ? std::string("uniform highp int ") + drawIdUniform + ";\n" : std::string();
    if (!versionLine)
        out += prologue + (declareAfter ? std::string() : declaration) + "#line 1\n";
    for (size_t i = 0; i < lines.size(); ++i) {
        const size_t number = i + 1;
        out += lines[i];
        if (number == versionLine || (drawId && number == declareAfter)) {
            out += '\n';
            if (number == versionLine)
                out += prologue;
            if (number == declareAfter)
                out += declaration;
            out += "#line " + std::to_string(number + 1);
        }
        if (number < lines.size())
            out += '\n';
    }
    return out;
}

METHOD(compileShader)
{
    SELF;
    Shader *shader = required<Shader>(c, a, 0, "compileShader");
    if (!shader)
        return;
    const std::string source = translateShader(*shader, c->enabled);
    const GLchar *text = source.c_str();
    const GLint length = GLint(source.size());
    c->gl.ShaderSource(shader->name, 1, &text, &length);
    c->gl.CompileShader(shader->name);
}

METHOD(deleteShader)
{
    SELF;
    bool ok;
    Shader *shader = toDelete<Shader>(c, a, 0, "deleteShader", ok);
    if (!shader)
        return;
    shader->deleted = true;
    c->gl.DeleteShader(shader->name); // OpenGL keeps it while a program has it attached
}

METHOD(getShaderParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    Shader *shader = required<Shader>(c, a, 0, "getShaderParameter");
    if (!shader)
        return;
    const GLenum name = U(a, 1);
    GLint value = 0;
    switch (name) {
    case GL_COMPILE_STATUS: case GL_DELETE_STATUS:
        c->gl.GetShaderiv(shader->name, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case COMPLETION_STATUS_KHR:
        if (!c->hasExtension("KHR_parallel_shader_compile"))
            break;
        c->gl.GetShaderiv(shader->name, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case GL_SHADER_TYPE:
        c->gl.GetShaderiv(shader->name, name, &value);
        return a.GetReturnValue().Set(uint32_t(value));
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getShaderParameter", "unknown parameter");
}

METHOD(getShaderInfoLog)
{
    SELF;
    a.GetReturnValue().SetNull();
    Shader *shader = required<Shader>(c, a, 0, "getShaderInfoLog");
    if (!shader)
        return;
    GLint length = 0;
    c->gl.GetShaderiv(shader->name, GL_INFO_LOG_LENGTH, &length);
    std::string log(size_t(std::max(length, 1)), '\0');
    GLsizei written = 0;
    c->gl.GetShaderInfoLog(shader->name, GLsizei(log.size()), &written, log.data());
    a.GetReturnValue().Set(v8::String::NewFromUtf8(a.GetIsolate(), log.data(), v8::NewStringType::kNormal, written).ToLocalChecked());
}

METHOD(getShaderPrecisionFormat)
{
    SELF;
    GLint range[2] = {0, 0}, precision = 0;
    c->gl.GetShaderPrecisionFormat(U(a, 0), U(a, 1), range, &precision);
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Context> context = current(a);
    v8::Local<v8::Object> result = v8::Object::New(isolate);
    result->Set(context, str(isolate, "rangeMin"), v8::Integer::New(isolate, range[0])).Check();
    result->Set(context, str(isolate, "rangeMax"), v8::Integer::New(isolate, range[1])).Check();
    result->Set(context, str(isolate, "precision"), v8::Integer::New(isolate, precision)).Check();
    a.GetReturnValue().Set(result);
}

void attachOrDetach(const Info &a, bool attach)
{
    SELF;
    const char *function = attach ? "attachShader" : "detachShader";
    Program *program = required<Program>(c, a, 0, function);
    Shader *shader = program ? required<Shader>(c, a, 1, function) : nullptr;
    if (!shader)
        return;
    if (attach)
        c->gl.AttachShader(program->name, shader->name);
    else
        c->gl.DetachShader(program->name, shader->name);
}
METHOD(attachShader) { attachOrDetach(a, true); }
METHOD(detachShader) { attachOrDetach(a, false); }

METHOD(bindAttribLocation)
{
    SELF;
    Program *program = required<Program>(c, a, 0, "bindAttribLocation");
    if (!program)
        return;
    const GLuint index = U(a, 1);
    if (attributeIndex(c, index, "bindAttribLocation"))
        c->gl.BindAttribLocation(program->name, index, utf8(a, 2).c_str());
}

METHOD(linkProgram)
{
    SELF;
    Program *program = required<Program>(c, a, 0, "linkProgram");
    if (!program)
        return;
    if (program->feedbacks)
        return c->fail(GL_INVALID_OPERATION, "linkProgram", "an active transform feedback uses the program");
    c->gl.LinkProgram(program->name);
    // What the program reads is looked at when it is first needed: with
    // KHR_parallel_shader_compile the link may still be running.
    ++program->generation;
    program->inspected = false;
}

// Reads from a linked program what a draw has to check: which attribute
// locations it uses, and how large its uniform blocks are.
void Context::inspect(Program *program)
{
    program->inspected = true;
    program->attributes = 0;
    program->blocks.clear();
    program->drawId = program->drawIdIndex = -1;
    GLint value = 0;
    gl.GetProgramiv(program->name, GL_LINK_STATUS, &value);
    program->linked = value != 0;
    if (!program->linked) {
        ++m.host.webglProgramsNotLinked;
        return;
    }
    GLint count = 0, nameLength = 0;
    gl.GetProgramiv(program->name, GL_ACTIVE_ATTRIBUTES, &count);
    gl.GetProgramiv(program->name, GL_ACTIVE_ATTRIBUTE_MAX_LENGTH, &nameLength);
    std::string name(size_t(std::max(nameLength, 1)), '\0');
    for (GLint i = 0; i < count; ++i) {
        GLint size = 0;
        GLenum type = 0;
        gl.GetActiveAttrib(program->name, GLuint(i), GLsizei(name.size()), nullptr, &size, &type, name.data());
        const GLint location = gl.GetAttribLocation(program->name, name.c_str());
        if (location < 0)
            continue; // a built-in such as gl_VertexID
        const int columns = type == GL_FLOAT_MAT2 || type == GL_FLOAT_MAT2x3 || type == GL_FLOAT_MAT2x4 ? 2
            : type == GL_FLOAT_MAT3 || type == GL_FLOAT_MAT3x2 || type == GL_FLOAT_MAT3x4 ? 3
            : type == GL_FLOAT_MAT4 || type == GL_FLOAT_MAT4x2 || type == GL_FLOAT_MAT4x3 ? 4 : 1;
        for (int k = 0; k < columns && location + k < maxAttributes; ++k)
            program->attributes |= 1u << (location + k);
    }
    if (enabled & ExtMultiDraw) {
        program->drawId = gl.GetUniformLocation(program->name, drawIdUniform);
        if (program->drawId >= 0) {
            gl.GetProgramiv(program->name, GL_ACTIVE_UNIFORMS, &count);
            gl.GetProgramiv(program->name, GL_ACTIVE_UNIFORM_MAX_LENGTH, &nameLength);
            name.assign(size_t(std::max(nameLength, 1)), '\0');
            for (GLint i = 0; i < count && program->drawIdIndex < 0; ++i) {
                GLint size = 0;
                GLenum type = 0;
                gl.GetActiveUniform(program->name, GLuint(i), GLsizei(name.size()), nullptr, &size, &type, name.data());
                if (!strcmp(name.c_str(), drawIdUniform))
                    program->drawIdIndex = i;
            }
        }
    }
    gl.GetProgramiv(program->name, GL_ACTIVE_UNIFORM_BLOCKS, &count);
    for (GLint i = 0; i < count; ++i) {
        GLint binding = 0, dataSize = 0;
        gl.GetActiveUniformBlockiv(program->name, GLuint(i), GL_UNIFORM_BLOCK_BINDING, &binding);
        gl.GetActiveUniformBlockiv(program->name, GLuint(i), GL_UNIFORM_BLOCK_DATA_SIZE, &dataSize);
        program->blocks.push_back({GLuint(binding), dataSize});
    }
}

METHOD(useProgram)
{
    SELF;
    bool ok;
    Program *program = object<Program>(c, a, 0, "useProgram", ok);
    if (!ok)
        return;
    if (c->transformFeedback->recording())
        return c->fail(GL_INVALID_OPERATION, "useProgram", "transform feedback is active and not paused");
    c->program.reset(program);
    c->gl.UseProgram(program ? program->name : 0);
}

METHOD(deleteProgram)
{
    SELF;
    bool ok;
    Program *program = toDelete<Program>(c, a, 0, "deleteProgram", ok);
    if (!program)
        return;
    program->deleted = true;
    c->gl.DeleteProgram(program->name); // OpenGL keeps it while it is in use
}

// The index of the active uniform the page must not see (the one that stands
// for gl_DrawID), or -1.
GLint hiddenUniform(Context *c, Program *program)
{
    if (!(c->enabled & ExtMultiDraw))
        return -1;
    if (!program->inspected)
        c->inspect(program);
    return program->drawIdIndex;
}

METHOD(getProgramParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getProgramParameter");
    if (!program)
        return;
    const GLenum name = U(a, 1);
    GLint value = 0;
    switch (name) {
    case GL_LINK_STATUS:
        if (!program->inspected)
            c->inspect(program);
        return a.GetReturnValue().Set(program->linked);
    case GL_DELETE_STATUS: case GL_VALIDATE_STATUS:
        c->gl.GetProgramiv(program->name, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case COMPLETION_STATUS_KHR:
        if (!c->hasExtension("KHR_parallel_shader_compile"))
            break;
        c->gl.GetProgramiv(program->name, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case GL_ATTACHED_SHADERS: case GL_ACTIVE_ATTRIBUTES: case GL_ACTIVE_UNIFORMS: case GL_ACTIVE_UNIFORM_BLOCKS:
        c->gl.GetProgramiv(program->name, name, &value);
        if (name == GL_ACTIVE_UNIFORMS && hiddenUniform(c, program) >= 0)
            --value;
        return a.GetReturnValue().Set(value);
    case GL_TRANSFORM_FEEDBACK_VARYINGS:
        c->gl.GetProgramiv(program->name, name, &value);
        return a.GetReturnValue().Set(value);
    case GL_TRANSFORM_FEEDBACK_BUFFER_MODE:
        c->gl.GetProgramiv(program->name, name, &value);
        return a.GetReturnValue().Set(uint32_t(value));
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getProgramParameter", "unknown parameter");
}

METHOD(getProgramInfoLog)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getProgramInfoLog");
    if (!program)
        return;
    GLint length = 0;
    c->gl.GetProgramiv(program->name, GL_INFO_LOG_LENGTH, &length);
    std::string log(size_t(std::max(length, 1)), '\0');
    GLsizei written = 0;
    c->gl.GetProgramInfoLog(program->name, GLsizei(log.size()), &written, log.data());
    a.GetReturnValue().Set(v8::String::NewFromUtf8(a.GetIsolate(), log.data(), v8::NewStringType::kNormal, written).ToLocalChecked());
}

METHOD(getAttribLocation)
{
    SELF;
    a.GetReturnValue().Set(-1);
    if (Program *program = required<Program>(c, a, 0, "getAttribLocation"))
        a.GetReturnValue().Set(c->gl.GetAttribLocation(program->name, utf8(a, 1).c_str()));
}

// A WebGLActiveInfo: {name, size, type}.
v8::Local<v8::Object> activeInfoObject(const Info &a, const char *name, GLsizei nameLength, GLint size, GLenum type)
{
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Context> context = current(a);
    v8::Local<v8::Object> result = v8::Object::New(isolate);
    result->Set(context, str(isolate, "name"), v8::String::NewFromUtf8(isolate, name, v8::NewStringType::kNormal, nameLength).ToLocalChecked()).Check();
    result->Set(context, str(isolate, "size"), v8::Integer::New(isolate, size)).Check();
    result->Set(context, str(isolate, "type"), v8::Integer::NewFromUnsigned(isolate, type)).Check();
    return result;
}

void activeInfo(const Info &a, bool attribute)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, attribute ? "getActiveAttrib" : "getActiveUniform");
    if (!program)
        return;
    GLint count = 0, nameLength = 0;
    c->gl.GetProgramiv(program->name, attribute ? GL_ACTIVE_ATTRIBUTES : GL_ACTIVE_UNIFORMS, &count);
    c->gl.GetProgramiv(program->name, attribute ? GL_ACTIVE_ATTRIBUTE_MAX_LENGTH : GL_ACTIVE_UNIFORM_MAX_LENGTH, &nameLength);
    GLuint index = U(a, 1);
    const GLint hidden = attribute ? -1 : hiddenUniform(c, program);
    if (hidden >= 0)
        --count;
    if (index >= GLuint(count))
        return c->fail(GL_INVALID_VALUE, attribute ? "getActiveAttrib" : "getActiveUniform", "the index is out of range");
    if (hidden >= 0 && index >= GLuint(hidden))
        ++index; // the driver's index
    std::string name(size_t(std::max(nameLength, 1)), '\0');
    GLsizei written = 0;
    GLint size = 0;
    GLenum type = 0;
    if (attribute)
        c->gl.GetActiveAttrib(program->name, index, GLsizei(name.size()), &written, &size, &type, name.data());
    else
        c->gl.GetActiveUniform(program->name, index, GLsizei(name.size()), &written, &size, &type, name.data());
    a.GetReturnValue().Set(activeInfoObject(a, name.data(), written, size, type));
}
METHOD(getActiveAttrib) { activeInfo(a, true); }
METHOD(getActiveUniform) { activeInfo(a, false); }

METHOD(getUniformLocation)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getUniformLocation");
    if (!program)
        return;
    // Names that start so are WebGL's own (the uniform that stands for gl_DrawID).
    const std::string name = utf8(a, 1);
    if (name.starts_with("webgl_") || name.starts_with("_webgl_"))
        return;
    // Mapbox GL JS relies on null for a uniform the shader variant does not have.
    const GLint location = c->gl.GetUniformLocation(program->name, name.c_str());
    if (location < 0)
        return;
    UniformLocation *result;
    v8::Local<v8::Object> wrapper = create(c, result, 0);
    result->program.reset(program);
    result->generation = program->generation;
    result->location = location;
    a.GetReturnValue().Set(wrapper);
}

METHOD(getUniformBlockIndex)
{
    SELF;
    a.GetReturnValue().Set(uint32_t(GL_INVALID_INDEX));
    if (Program *program = required<Program>(c, a, 0, "getUniformBlockIndex"))
        a.GetReturnValue().Set(uint32_t(c->gl.GetUniformBlockIndex(program->name, utf8(a, 1).c_str())));
}

METHOD(uniformBlockBinding)
{
    SELF;
    Program *program = required<Program>(c, a, 0, "uniformBlockBinding");
    if (!program)
        return;
    if (!program->inspected)
        c->inspect(program);
    const GLuint index = U(a, 1), binding = U(a, 2);
    if (index >= program->blocks.size() || binding >= GLuint(c->maxUniformBindings))
        return c->fail(GL_INVALID_VALUE, "uniformBlockBinding", "the block index or the binding is out of range");
    program->blocks[index].binding = binding;
    c->gl.UniformBlockBinding(program->name, index, binding);
}

// The driver's index of the active uniform the page calls `index`, and the
// reverse: the page does not see the uniform that stands for gl_DrawID.
GLuint driverUniform(GLint hidden, GLuint index)
{
    return hidden >= 0 && index >= GLuint(hidden) ? index + 1 : index;
}
GLuint pageUniform(GLint hidden, GLuint index)
{
    return hidden >= 0 && index != GL_INVALID_INDEX && index > GLuint(hidden) ? index - 1 : index;
}

// The block `index` of a program, or null with INVALID_VALUE raised.
Program *blockOf(Context *c, const Info &a, const char *function)
{
    Program *program = required<Program>(c, a, 0, function);
    if (!program)
        return nullptr;
    if (!program->inspected)
        c->inspect(program);
    if (U(a, 1) >= program->blocks.size()) {
        c->fail(GL_INVALID_VALUE, function, "the block index is out of range");
        return nullptr;
    }
    return program;
}

METHOD(getActiveUniformBlockName)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = blockOf(c, a, "getActiveUniformBlockName");
    if (!program)
        return;
    GLint length = 0;
    c->gl.GetActiveUniformBlockiv(program->name, U(a, 1), GL_UNIFORM_BLOCK_NAME_LENGTH, &length);
    std::string name(size_t(std::max(length, 1)), '\0');
    GLsizei written = 0;
    c->gl.GetActiveUniformBlockName(program->name, U(a, 1), GLsizei(name.size()), &written, name.data());
    a.GetReturnValue().Set(v8::String::NewFromUtf8(a.GetIsolate(), name.data(), v8::NewStringType::kNormal, written).ToLocalChecked());
}

METHOD(getActiveUniformBlockParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = blockOf(c, a, "getActiveUniformBlockParameter");
    if (!program)
        return;
    const GLuint index = U(a, 1);
    const GLenum name = U(a, 2);
    GLint value = 0;
    switch (name) {
    case GL_UNIFORM_BLOCK_BINDING: case GL_UNIFORM_BLOCK_DATA_SIZE: case GL_UNIFORM_BLOCK_ACTIVE_UNIFORMS:
        c->gl.GetActiveUniformBlockiv(program->name, index, name, &value);
        return a.GetReturnValue().Set(value);
    case GL_UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER: case GL_UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER:
        c->gl.GetActiveUniformBlockiv(program->name, index, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case GL_UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES: {
        c->gl.GetActiveUniformBlockiv(program->name, index, GL_UNIFORM_BLOCK_ACTIVE_UNIFORMS, &value);
        std::vector<GLint> indices(size_t(std::max(value, 0)));
        if (!indices.empty())
            c->gl.GetActiveUniformBlockiv(program->name, index, name, indices.data());
        const GLint hidden = hiddenUniform(c, program);
        v8::Local<v8::ArrayBuffer> buffer = v8::ArrayBuffer::New(a.GetIsolate(), indices.size() * sizeof(GLuint));
        auto *out = static_cast<GLuint *>(buffer->Data());
        for (size_t k = 0; k < indices.size(); ++k)
            out[k] = pageUniform(hidden, GLuint(indices[k]));
        return a.GetReturnValue().Set(v8::Uint32Array::New(buffer, 0, indices.size()));
    }
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getActiveUniformBlockParameter", "unknown parameter");
}

// getActiveUniforms(program, uniformIndices, pname): one value per index.
METHOD(getActiveUniforms)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getActiveUniforms");
    List<GLuint> list;
    if (!program || !listArg(a, 1, list))
        return;
    const GLenum name = U(a, 2);
    switch (name) {
    case GL_UNIFORM_TYPE: case GL_UNIFORM_SIZE: case GL_UNIFORM_BLOCK_INDEX: case GL_UNIFORM_OFFSET:
    case GL_UNIFORM_ARRAY_STRIDE: case GL_UNIFORM_MATRIX_STRIDE: case GL_UNIFORM_IS_ROW_MAJOR:
        break;
    default:
        return c->fail(GL_INVALID_ENUM, "getActiveUniforms", "unknown parameter");
    }
    GLint count = 0;
    c->gl.GetProgramiv(program->name, GL_ACTIVE_UNIFORMS, &count);
    const GLint hidden = hiddenUniform(c, program);
    if (hidden >= 0)
        --count;
    std::vector<GLuint> indices(list.count);
    for (size_t k = 0; k < list.count; ++k) {
        if (list.data[k] >= GLuint(count))
            return c->fail(GL_INVALID_VALUE, "getActiveUniforms", "an index is out of range");
        indices[k] = driverUniform(hidden, list.data[k]);
    }
    std::vector<GLint> values(indices.size());
    if (!indices.empty())
        c->gl.GetActiveUniformsiv(program->name, GLsizei(indices.size()), indices.data(), name, values.data());
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Context> context = current(a);
    v8::Local<v8::Array> result = v8::Array::New(isolate, int(values.size()));
    for (size_t k = 0; k < values.size(); ++k) {
        v8::Local<v8::Value> value;
        if (name == GL_UNIFORM_IS_ROW_MAJOR)
            value = v8::Boolean::New(isolate, values[k] != 0);
        else if (name == GL_UNIFORM_TYPE)
            value = v8::Integer::NewFromUnsigned(isolate, GLuint(values[k]));
        else
            value = v8::Integer::New(isolate, values[k]);
        result->Set(context, uint32_t(k), value).Check();
    }
    a.GetReturnValue().Set(result);
}

// getUniformIndices(program, uniformNames): an index per name, or
// INVALID_INDEX for a name that is not an active uniform.
METHOD(getUniformIndices)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getUniformIndices");
    if (!program)
        return;
    if (!a[1]->IsArray())
        return throwTypeError(a, "getUniformIndices: the names must be an array of strings");
    v8::Local<v8::Array> names = a[1].As<v8::Array>();
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Context> context = current(a);
    std::vector<std::string> strings(names->Length());
    for (uint32_t k = 0; k < names->Length(); ++k) {
        v8::Local<v8::Value> element;
        v8::Local<v8::String> text;
        if (!names->Get(context, k).ToLocal(&element) || !element->ToString(context).ToLocal(&text))
            return;
        strings[k] = *v8::String::Utf8Value(isolate, text);
    }
    std::vector<const GLchar *> pointers;
    for (const std::string &name : strings)
        pointers.push_back(name.c_str());
    std::vector<GLuint> indices(strings.size(), GL_INVALID_INDEX);
    if (!indices.empty())
        c->gl.GetUniformIndices(program->name, GLsizei(indices.size()), pointers.data(), indices.data());
    const GLint hidden = hiddenUniform(c, program);
    v8::Local<v8::Array> result = v8::Array::New(isolate, int(indices.size()));
    for (size_t k = 0; k < indices.size(); ++k) {
        // Names that start so are WebGL's own (getUniformLocation).
        const bool own = strings[k].starts_with("webgl_") || strings[k].starts_with("_webgl_");
        const GLuint index = own || (hidden >= 0 && indices[k] == GLuint(hidden)) ? GL_INVALID_INDEX : pageUniform(hidden, indices[k]);
        result->Set(context, uint32_t(k), v8::Integer::NewFromUnsigned(isolate, index)).Check();
    }
    a.GetReturnValue().Set(result);
}

METHOD(getFragDataLocation)
{
    SELF;
    a.GetReturnValue().Set(-1);
    if (Program *program = required<Program>(c, a, 0, "getFragDataLocation"))
        a.GetReturnValue().Set(c->gl.GetFragDataLocation(program->name, utf8(a, 1).c_str()));
}

METHOD(validateProgram)
{
    SELF;
    if (Program *program = required<Program>(c, a, 0, "validateProgram"))
        c->gl.ValidateProgram(program->name);
}

// The shaders attached to a program, as the page's objects.
METHOD(getAttachedShaders)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getAttachedShaders");
    if (!program)
        return;
    GLuint names[2] = {};
    GLsizei count = 0;
    c->gl.GetAttachedShaders(program->name, 2, &count, names);
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Context> context = current(a);
    v8::Local<v8::Array> result = v8::Array::New(isolate);
    uint32_t n = 0;
    for (GLsizei k = 0; k < count; ++k)
        for (Object *object : c->objects)
            if (object->kind == KindShader && object->name == names[k] && !object->wrapper.IsEmpty()) {
                result->Set(context, n++, object->wrapper.Get(isolate)).Check();
                break;
            }
    a.GetReturnValue().Set(result);
}

// is{Buffer,...}(object): false for null, a deleted object or one of
// another context; otherwise what OpenGL says (a buffer, texture,
// framebuffer, renderbuffer or vertex array is one only once it was bound).
template <class T>
void isObject(const Info &a, GLboolean (*Gl::*query)(GLuint))
{
    SELF;
    a.GetReturnValue().Set(false);
    if (nullish(a, 0))
        return;
    NativeObject *native = v8access::nativeObject(a[0]);
    if (!native || native->kind != T::kindId)
        return throwTypeError(a, "parameter is not a WebGL object of the expected type");
    T *object = static_cast<T *>(native);
    if (object->context != c || object->deleted)
        return;
    a.GetReturnValue().Set(!query || (c->gl.*query)(object->name) == GL_TRUE);
}
METHOD(isBuffer) { isObject<Buffer>(a, &Gl::IsBuffer); }
METHOD(isFramebuffer) { isObject<Framebuffer>(a, &Gl::IsFramebuffer); }
METHOD(isProgram) { isObject<Program>(a, &Gl::IsProgram); }
METHOD(isRenderbuffer) { isObject<Renderbuffer>(a, &Gl::IsRenderbuffer); }
METHOD(isShader) { isObject<Shader>(a, &Gl::IsShader); }
METHOD(isTexture) { isObject<Texture>(a, &Gl::IsTexture); }
METHOD(isVertexArray) { isObject<VertexArray>(a, &Gl::IsVertexArray); }
METHOD(isSync) { isObject<Sync>(a, nullptr); }
METHOD(isSampler) { isObject<Sampler>(a, &Gl::IsSampler); }
METHOD(isQuery) { isObject<Query>(a, &Gl::IsQuery); }
METHOD(isTransformFeedback) { isObject<TransformFeedback>(a, &Gl::IsTransformFeedback); }

// --------------------------------------------------------------- uniforms

// The location to set, or -1 when the call must do nothing: WebGL ignores a
// null location, and rejects one of another program.
inline GLint uniformLocation(Context *c, const Info &a, const char *function)
{
    if (nullish(a, 0))
        return -1;
    NativeObject *native = v8access::nativeObject(a[0]);
    if (!native || native->kind != KindUniformLocation) {
        throwTypeError(a, "parameter 1 is not a WebGLUniformLocation");
        return -1;
    }
    auto *location = static_cast<UniformLocation *>(native);
    Program *program = c->program.get();
    if (!program || location->program.get() != program || location->generation != program->generation) {
        c->fail(GL_INVALID_OPERATION, function, "the location does not belong to the program in use");
        return -1;
    }
    return location->location;
}

#define UNIFORM(name, call)                                   \
    METHOD(name)                                              \
    {                                                         \
        SELF;                                                 \
        const GLint location = uniformLocation(c, a, #name);  \
        if (location >= 0)                                    \
            c->gl.call;                                       \
    }
UNIFORM(uniform1f, Uniform1f(location, F(a, 1)))
UNIFORM(uniform2f, Uniform2f(location, F(a, 1), F(a, 2)))
UNIFORM(uniform3f, Uniform3f(location, F(a, 1), F(a, 2), F(a, 3)))
UNIFORM(uniform4f, Uniform4f(location, F(a, 1), F(a, 2), F(a, 3), F(a, 4)))
UNIFORM(uniform1i, Uniform1i(location, I(a, 1)))
UNIFORM(uniform2i, Uniform2i(location, I(a, 1), I(a, 2)))
UNIFORM(uniform3i, Uniform3i(location, I(a, 1), I(a, 2), I(a, 3)))
UNIFORM(uniform4i, Uniform4i(location, I(a, 1), I(a, 2), I(a, 3), I(a, 4)))
UNIFORM(uniform1ui, Uniform1ui(location, U(a, 1)))
UNIFORM(uniform2ui, Uniform2ui(location, U(a, 1), U(a, 2)))
UNIFORM(uniform3ui, Uniform3ui(location, U(a, 1), U(a, 2), U(a, 3)))
UNIFORM(uniform4ui, Uniform4ui(location, U(a, 1), U(a, 2), U(a, 3), U(a, 4)))

// uniform{1234}{f,i,ui}v(location, list[, srcOffset[, srcLength]])
#define UNIFORM_VECTOR(name, T, components, function)                                                  \
    METHOD(name)                                                                                       \
    {                                                                                                  \
        SELF;                                                                                          \
        const GLint location = uniformLocation(c, a, #name);                                           \
        List<T> list;                                                                                  \
        if (location < 0 || !listArg(a, 1, list) || !sliceArg(c, a, 2, list, #name))                   \
            return;                                                                                    \
        if (list.count < components || list.count % components)                                        \
            return c->fail(GL_INVALID_VALUE, #name, "the array length does not match the uniform");    \
        c->gl.function(location, GLsizei(list.count / components), list.data);                         \
    }
UNIFORM_VECTOR(uniform1fv, GLfloat, 1, Uniform1fv)
UNIFORM_VECTOR(uniform2fv, GLfloat, 2, Uniform2fv)
UNIFORM_VECTOR(uniform3fv, GLfloat, 3, Uniform3fv)
UNIFORM_VECTOR(uniform4fv, GLfloat, 4, Uniform4fv)
UNIFORM_VECTOR(uniform1iv, GLint, 1, Uniform1iv)
UNIFORM_VECTOR(uniform2iv, GLint, 2, Uniform2iv)
UNIFORM_VECTOR(uniform3iv, GLint, 3, Uniform3iv)
UNIFORM_VECTOR(uniform4iv, GLint, 4, Uniform4iv)
UNIFORM_VECTOR(uniform1uiv, GLuint, 1, Uniform1uiv)
UNIFORM_VECTOR(uniform2uiv, GLuint, 2, Uniform2uiv)
UNIFORM_VECTOR(uniform3uiv, GLuint, 3, Uniform3uiv)
UNIFORM_VECTOR(uniform4uiv, GLuint, 4, Uniform4uiv)

// uniformMatrix{234}fv(location, transpose, list[, srcOffset[, srcLength]])
#define UNIFORM_MATRIX(name, components, function)                                                     \
    METHOD(name)                                                                                       \
    {                                                                                                  \
        SELF;                                                                                          \
        const GLint location = uniformLocation(c, a, #name);                                           \
        List<GLfloat> list;                                                                            \
        if (location < 0 || !listArg(a, 2, list) || !sliceArg(c, a, 3, list, #name))                   \
            return;                                                                                    \
        if (list.count < components || list.count % components)                                        \
            return c->fail(GL_INVALID_VALUE, #name, "the array length does not match the uniform");    \
        c->gl.function(location, GLsizei(list.count / components), B(a, 1), list.data);                \
    }
UNIFORM_MATRIX(uniformMatrix2fv, 4, UniformMatrix2fv)
UNIFORM_MATRIX(uniformMatrix3fv, 9, UniformMatrix3fv)
UNIFORM_MATRIX(uniformMatrix4fv, 16, UniformMatrix4fv)
UNIFORM_MATRIX(uniformMatrix2x3fv, 6, UniformMatrix2x3fv)
UNIFORM_MATRIX(uniformMatrix2x4fv, 8, UniformMatrix2x4fv)
UNIFORM_MATRIX(uniformMatrix3x2fv, 6, UniformMatrix3x2fv)
UNIFORM_MATRIX(uniformMatrix3x4fv, 12, UniformMatrix3x4fv)
UNIFORM_MATRIX(uniformMatrix4x2fv, 8, UniformMatrix4x2fv)
UNIFORM_MATRIX(uniformMatrix4x3fv, 12, UniformMatrix4x3fv)

// --------------------------------------------------------------- textures

int textureSlot(GLenum target)
{
    switch (target) {
    case GL_TEXTURE_2D: return 0;
    case GL_TEXTURE_CUBE_MAP: return 1;
    case GL_TEXTURE_3D: return 2;
    case GL_TEXTURE_2D_ARRAY: return 3;
    default: return -1;
    }
}

METHOD(createTexture)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenTextures(1, &name);
    Texture *texture;
    a.GetReturnValue().Set(create(c, texture, name));
}

METHOD(activeTexture)
{
    SELF;
    const GLenum unit = U(a, 0);
    if (unit < GL_TEXTURE0 || unit >= GL_TEXTURE0 + GLenum(c->maxUnits))
        return c->fail(GL_INVALID_ENUM, "activeTexture", "the texture unit is out of range");
    c->activeUnit = int(unit - GL_TEXTURE0);
    c->gl.ActiveTexture(unit);
}

METHOD(bindTexture)
{
    SELF;
    const GLenum target = U(a, 0);
    bool ok;
    Texture *texture = object<Texture>(c, a, 1, "bindTexture", ok);
    if (!ok)
        return;
    const int slot = textureSlot(target);
    if (slot < 0)
        return c->fail(GL_INVALID_ENUM, "bindTexture", "unknown texture target");
    if (texture) {
        if (texture->target && texture->target != target)
            return c->fail(GL_INVALID_OPERATION, "bindTexture", "the texture was bound to another target before");
        texture->target = target;
    }
    c->units[size_t(c->activeUnit)].textures[slot].reset(texture);
    c->gl.BindTexture(target, texture ? texture->name : 0);
}

// Takes an object that is being deleted out of the framebuffers that are bound, as OpenGL does.
void detachFromBound(Context *c, Object *object)
{
    for (Framebuffer *framebuffer : {c->drawFramebuffer.get(), c->readFramebuffer.get()}) {
        if (!framebuffer)
            continue;
        for (auto it = framebuffer->attachments.begin(); it != framebuffer->attachments.end();)
            it = it->second.get() == object ? framebuffer->attachments.erase(it) : std::next(it);
    }
}

METHOD(deleteTexture)
{
    SELF;
    bool ok;
    Texture *texture = toDelete<Texture>(c, a, 0, "deleteTexture", ok);
    if (!texture)
        return;
    texture->deleted = true;
    for (Context::Unit &unit : c->units)
        for (Ref<Texture> &bound : unit.textures)
            if (bound.get() == texture) bound.reset();
    detachFromBound(c, texture);
    c->gl.DeleteTextures(1, &texture->name);
}

// The pixels of an upload from an array, or from the buffer bound to
// PIXEL_UNPACK_BUFFER (then `pixels` is the offset into it), after the checks
// WebGL asks for.
struct Upload {
    const void *pixels = nullptr;
    std::vector<uint8_t> converted;
    bool ok = false;
    // Not zero: the padded size of a row, for an image in the pixel unpack
    // buffer that ends where the buffer ends.  See uploadInParts().
    size_t tailStride = 0;
};

Upload arrayUpload(Context *c, const Info &a, const char *function, int dataIndex, int width, int height, int depth,
                   GLenum format, GLenum type, bool allowNull, bool applyUnpack)
{
    Upload out;
    if (const Buffer *buffer = c->pixelUnpackBuffer.get()) {
        size_t offset;
        if (!notFeedbackOutput(c, buffer, function))
            return out;
        if (!a[dataIndex]->IsNumber()) {
            c->fail(GL_INVALID_OPERATION, function, "a pixel unpack buffer is bound; an offset is expected");
            return out;
        }
        if (c->flipY || c->premultiply) {
            c->fail(GL_INVALID_OPERATION, function, "UNPACK_FLIP_Y_WEBGL and UNPACK_PREMULTIPLY_ALPHA_WEBGL do not apply to a pixel unpack buffer");
            return out;
        }
        if (!offsetArg(a, dataIndex, offset)) {
            c->fail(GL_INVALID_VALUE, function, "the offset is negative");
            return out;
        }
        const int pixelBytes = pixels::bytesPerPixel(format, type);
        if (!pixelBytes) {
            c->fail(GL_INVALID_ENUM, function, "unknown format or type");
            return out;
        }
        const auto needed = pixels::imageBytes(width, height, depth, pixelBytes, c->unpackAlignment);
        if (!needed) {
            c->fail(GL_INVALID_VALUE, function, "the size is negative or too large");
            return out;
        }
        if (offset > buffer->size || *needed > buffer->size - offset) {
            c->fail(GL_INVALID_OPERATION, function, "the pixel unpack buffer is too small for the image");
            return out;
        }
        out.pixels = reinterpret_cast<const void *>(uintptr_t(offset));
        out.ok = true;
        // The last row needs no padding, but with padding it would not fit.
        const size_t alignment = size_t(c->unpackAlignment);
        const size_t stride = (size_t(width) * size_t(pixelBytes) + alignment - 1) / alignment * alignment;
        if (*needed && stride * size_t(height) * size_t(depth) > buffer->size - offset)
            out.tailStride = stride;
        return out;
    }
    if (a[dataIndex]->IsNumber()) {
        c->fail(GL_INVALID_OPERATION, function, "an offset was given and no pixel unpack buffer is bound");
        return out;
    }
    if (nullish(a, dataIndex)) {
        if (!allowNull) {
            c->fail(GL_INVALID_VALUE, function, "no pixel data");
            return out;
        }
        if (width < 0 || height < 0 || depth < 0) {
            c->fail(GL_INVALID_VALUE, function, "negative size");
            return out;
        }
        // The texture must not show what the memory held before.
        const int bytes = pixels::bytesPerPixel(format, type);
        const auto size = pixels::imageBytes(width, height, depth, bytes ? bytes : 16, c->unpackAlignment);
        if (!size) {
            c->fail(GL_INVALID_VALUE, function, "the size is out of range");
            return out;
        }
        out.converted.assign(*size, 0);
        out.pixels = out.converted.empty() ? nullptr : out.converted.data();
        out.ok = true;
        return out;
    }
    if (!a[dataIndex]->IsArrayBufferView()) {
        throwTypeError(a, "the pixel data must be a view of an ArrayBuffer");
        return out;
    }
    const Bytes bytes = bytesOf(a[dataIndex]);
    const int pixelBytes = pixels::bytesPerPixel(format, type);
    if (!pixelBytes) {
        c->fail(GL_INVALID_ENUM, function, "unknown format or type");
        return out;
    }
    const auto needed = pixels::imageBytes(width, height, depth, pixelBytes, c->unpackAlignment);
    if (!needed) {
        c->fail(GL_INVALID_VALUE, function, "the size is negative or too large");
        return out;
    }
    const size_t offset = a.Length() > dataIndex + 1 ? size_t(U(a, dataIndex + 1)) * bytes.elementSize : 0;
    if (offset > bytes.size || *needed > bytes.size - offset) {
        c->fail(GL_INVALID_OPERATION, function, "the array is too small for the image");
        return out;
    }
    out.pixels = bytes.data + offset;
    out.ok = true;
    if (!applyUnpack || *needed == 0 || !(c->flipY || c->premultiply))
        return out;
    const bool multiply = c->premultiply && format == GL_RGBA && type == GL_UNSIGNED_BYTE;
    if (!c->flipY && !multiply)
        return out;
    // The WebGL-only unpack parameters also apply to arrays (docs/research/webgl2.md, 4.2).
    const size_t row = size_t(width) * size_t(pixelBytes);
    const size_t stride = (row + size_t(c->unpackAlignment) - 1) / size_t(c->unpackAlignment) * size_t(c->unpackAlignment);
    out.converted.resize(stride * size_t(height));
    const auto *source = static_cast<const uint8_t *>(out.pixels);
    for (int y = 0; y < height; ++y) {
        uint8_t *target = out.converted.data() + size_t(y) * stride;
        memcpy(target, source + size_t(c->flipY ? height - 1 - y : y) * stride, row);
        if (multiply)
            pixels::premultiply(target, size_t(width));
    }
    out.pixels = out.converted.data();
    return out;
}

// An image in the pixel unpack buffer may end exactly where the buffer ends:
// its last row needs no padding.  Some drivers (NVIDIA) count the padding of
// the last row all the same and refuse the upload.  So such an image goes in
// up to three parts, and none of them needs bytes after the buffer:
//   the images before the last one, the rows of the last image before its
//   last row, and the last row with an alignment of 1.
// part(y, z, height, depth, pixels) uploads rows y.. of images z.. .
template <typename Part>
void uploadInParts(Context *c, const Upload &upload, int height, int depth, Part part)
{
    const size_t offset = size_t(reinterpret_cast<uintptr_t>(upload.pixels));
    const auto at = [&](size_t rows) { return reinterpret_cast<const void *>(uintptr_t(offset + rows * upload.tailStride)); };
    if (depth > 1)
        part(0, 0, height, depth - 1, at(0));
    const size_t before = size_t(height) * size_t(depth - 1);
    if (height > 1)
        part(0, depth - 1, height - 1, 1, at(before));
    c->gl.PixelStorei(GL_UNPACK_ALIGNMENT, 1);
    part(height - 1, depth - 1, 1, 1, at(before + size_t(height - 1)));
    c->gl.PixelStorei(GL_UNPACK_ALIGNMENT, c->unpackAlignment);
}

// Makes the storage of a texture image that uploadInParts() then fills.
// Without a pixel unpack buffer a null pointer means "no pixels"; with one it
// would be offset 0.
template <typename Allocate>
void allocateWithoutPixels(Context *c, Allocate allocate)
{
    c->gl.BindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);
    allocate();
    c->gl.BindBuffer(GL_PIXEL_UNPACK_BUFFER, c->pixelUnpackBuffer->name);
}

// texImage2D(target, level, internalformat, width, height, border, format, type, view[, srcOffset])
// texImage2D(target, level, internalformat, width, height, border, format, type, offset)   with a pixel unpack buffer bound
// The other functions of this group have the same two forms.
METHOD(texImage2D)
{
    SELF;
    if (a.Length() < 9)
        return throwTypeError(a, "texImage2D: this overload is handled by the runtime's script");
    if (!usableFormat(c, U(a, 2), "texImage2D"))
        return;
    const Upload upload = arrayUpload(c, a, "texImage2D", 8, I(a, 3), I(a, 4), 1, U(a, 6), U(a, 7), true, true);
    if (!upload.ok)
        return;
    if (upload.tailStride) {
        allocateWithoutPixels(c, [&] { c->gl.TexImage2D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), U(a, 6), U(a, 7), nullptr); });
        return uploadInParts(c, upload, I(a, 4), 1, [&](int y, int, int height, int, const void *pixels) {
            c->gl.TexSubImage2D(U(a, 0), I(a, 1), 0, y, I(a, 3), height, U(a, 6), U(a, 7), pixels);
        });
    }
    c->gl.TexImage2D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), U(a, 6), U(a, 7), upload.pixels);
}

// texSubImage2D(target, level, x, y, width, height, format, type, view[, srcOffset])
METHOD(texSubImage2D)
{
    SELF;
    if (a.Length() < 9)
        return throwTypeError(a, "texSubImage2D: this overload is handled by the runtime's script");
    const Upload upload = arrayUpload(c, a, "texSubImage2D", 8, I(a, 4), I(a, 5), 1, U(a, 6), U(a, 7), false, true);
    if (!upload.ok)
        return;
    if (upload.tailStride) {
        return uploadInParts(c, upload, I(a, 5), 1, [&](int y, int, int height, int, const void *pixels) {
            c->gl.TexSubImage2D(U(a, 0), I(a, 1), I(a, 2), I(a, 3) + y, I(a, 4), height, U(a, 6), U(a, 7), pixels);
        });
    }
    c->gl.TexSubImage2D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), U(a, 6), U(a, 7), upload.pixels);
}

// texImage3D(target, level, internalformat, width, height, depth, border, format, type, view[, srcOffset])
METHOD(texImage3D)
{
    SELF;
    if (!usableFormat(c, U(a, 2), "texImage3D"))
        return;
    const Upload upload = arrayUpload(c, a, "texImage3D", 9, I(a, 3), I(a, 4), I(a, 5), U(a, 7), U(a, 8), true, false);
    if (!upload.ok)
        return;
    if (upload.tailStride) {
        allocateWithoutPixels(c, [&] { c->gl.TexImage3D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), U(a, 7), U(a, 8), nullptr); });
        return uploadInParts(c, upload, I(a, 4), I(a, 5), [&](int y, int z, int height, int depth, const void *pixels) {
            c->gl.TexSubImage3D(U(a, 0), I(a, 1), 0, y, z, I(a, 3), height, depth, U(a, 7), U(a, 8), pixels);
        });
    }
    c->gl.TexImage3D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), U(a, 7), U(a, 8), upload.pixels);
}

// texSubImage3D(target, level, x, y, z, width, height, depth, format, type, view[, srcOffset])
METHOD(texSubImage3D)
{
    SELF;
    const Upload upload = arrayUpload(c, a, "texSubImage3D", 10, I(a, 5), I(a, 6), I(a, 7), U(a, 8), U(a, 9), false, false);
    if (!upload.ok)
        return;
    if (upload.tailStride) {
        return uploadInParts(c, upload, I(a, 6), I(a, 7), [&](int y, int z, int height, int depth, const void *pixels) {
            c->gl.TexSubImage3D(U(a, 0), I(a, 1), I(a, 2), I(a, 3) + y, I(a, 4) + z, I(a, 5), height, depth, U(a, 8), U(a, 9), pixels);
        });
    }
    c->gl.TexSubImage3D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), I(a, 7), U(a, 8), U(a, 9), upload.pixels);
}

// The data of a compressed upload, after the checks that keep the driver
// inside it: the size must be the size the format has for the width, the
// height and the depth.  `size` and `offset` or `data` start at `dataIndex`:
//   ..., view[, srcOffset[, srcLengthOverride]]
//   ..., imageSize, offset                        with a pixel unpack buffer bound
struct CompressedUpload {
    const void *data = nullptr;
    GLsizei size = 0;
    bool ok = false;
};

CompressedUpload compressedUpload(Context *c, const Info &a, const char *function, int dataIndex, GLenum format, int width, int height, int depth)
{
    CompressedUpload out;
    const CompressedFormat *compressed = compressedFormat(format);
    if (!compressed || !(c->enabled & compressed->extension)) {
        c->fail(GL_INVALID_ENUM, function, "not a compressed format of an enabled extension");
        return out;
    }
    if (width < 0 || height < 0 || depth < 0) {
        c->fail(GL_INVALID_VALUE, function, "negative size");
        return out;
    }
    const auto blocks = [](int pixels, int block) { return static_cast<unsigned __int128>((pixels + block - 1) / block); };
    const unsigned __int128 expected = blocks(width, compressed->blockWidth) * blocks(height, compressed->blockHeight)
        * compressed->blockBytes * static_cast<unsigned __int128>(depth);
    if (expected > static_cast<unsigned __int128>(INT32_MAX)) {
        c->fail(GL_INVALID_VALUE, function, "the size is too large");
        return out;
    }
    if (const Buffer *buffer = c->pixelUnpackBuffer.get()) {
        size_t offset;
        if (!notFeedbackOutput(c, buffer, function))
            return out;
        if (!a[dataIndex]->IsNumber() || !a[dataIndex + 1]->IsNumber()) {
            c->fail(GL_INVALID_OPERATION, function, "a pixel unpack buffer is bound; a size and an offset are expected");
            return out;
        }
        if (!offsetArg(a, dataIndex + 1, offset)) {
            c->fail(GL_INVALID_VALUE, function, "the offset is negative");
            return out;
        }
        if (I(a, dataIndex) != GLsizei(expected)) {
            c->fail(GL_INVALID_VALUE, function, "the size is not the size of the image in this format");
            return out;
        }
        if (offset > buffer->size || uint64_t(expected) > buffer->size - offset) {
            c->fail(GL_INVALID_OPERATION, function, "the pixel unpack buffer is too small for the image");
            return out;
        }
        out.data = reinterpret_cast<const void *>(uintptr_t(offset));
    } else {
        if (a[dataIndex]->IsNumber()) {
            c->fail(GL_INVALID_OPERATION, function, "a size and an offset were given and no pixel unpack buffer is bound");
            return out;
        }
        if (!a[dataIndex]->IsArrayBufferView()) {
            throwTypeError(a, "the compressed data must be a view of an ArrayBuffer");
            return out;
        }
        const Bytes bytes = bytesOf(a[dataIndex]);
        const size_t offset = a.Length() > dataIndex + 1 ? size_t(U(a, dataIndex + 1)) * bytes.elementSize : 0;
        const size_t length = a.Length() > dataIndex + 2 ? size_t(U(a, dataIndex + 2)) * bytes.elementSize : 0;
        if (offset > bytes.size || length > bytes.size - offset) {
            c->fail(GL_INVALID_VALUE, function, "srcOffset and srcLengthOverride are outside the array");
            return out;
        }
        if ((length ? length : bytes.size - offset) != size_t(expected)) {
            c->fail(GL_INVALID_VALUE, function, "the length of the data is not the size of the image in this format");
            return out;
        }
        out.data = bytes.data + offset;
    }
    out.size = GLsizei(expected);
    out.ok = true;
    return out;
}

// compressedTexImage2D(target, level, internalformat, width, height, border, data...)
METHOD(compressedTexImage2D)
{
    SELF;
    const CompressedUpload upload = compressedUpload(c, a, "compressedTexImage2D", 6, U(a, 2), I(a, 3), I(a, 4), 1);
    if (upload.ok)
        c->gl.CompressedTexImage2D(U(a, 0), I(a, 1), U(a, 2), I(a, 3), I(a, 4), I(a, 5), upload.size, upload.data);
}

// compressedTexSubImage2D(target, level, x, y, width, height, format, data...)
METHOD(compressedTexSubImage2D)
{
    SELF;
    const CompressedUpload upload = compressedUpload(c, a, "compressedTexSubImage2D", 7, U(a, 6), I(a, 4), I(a, 5), 1);
    if (upload.ok)
        c->gl.CompressedTexSubImage2D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), U(a, 6), upload.size, upload.data);
}

// compressedTexImage3D(target, level, internalformat, width, height, depth, border, data...)
METHOD(compressedTexImage3D)
{
    SELF;
    const CompressedUpload upload = compressedUpload(c, a, "compressedTexImage3D", 7, U(a, 2), I(a, 3), I(a, 4), I(a, 5));
    if (upload.ok)
        c->gl.CompressedTexImage3D(U(a, 0), I(a, 1), U(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), upload.size, upload.data);
}

// compressedTexSubImage3D(target, level, x, y, z, width, height, depth, format, data...)
METHOD(compressedTexSubImage3D)
{
    SELF;
    const CompressedUpload upload = compressedUpload(c, a, "compressedTexSubImage3D", 9, U(a, 8), I(a, 5), I(a, 6), I(a, 7));
    if (upload.ok)
        c->gl.CompressedTexSubImage3D(U(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), I(a, 7), U(a, 8), upload.size, upload.data);
}

// An upload from an image.  The runtime's script has turned the image into
// tightly packed RGBA8 rows, top row first:
//   (sub, target, level, internalformat or 0, x, y, format, type, width, height, pixels, premultiplied, bitmapPremultiply)
// bitmapPremultiply is a boolean for an ImageBitmap and undefined for every
// other image.  For an ImageBitmap WebGL ignores UNPACK_FLIP_Y_WEBGL and
// UNPACK_PREMULTIPLY_ALPHA_WEBGL: the options of createImageBitmap() decide.
METHOD(texImageSource)
{
    SELF;
    const bool sub = B(a, 0);
    const char *function = sub ? "texSubImage2D" : "texImage2D";
    const GLenum target = U(a, 1), format = U(a, 6), type = U(a, 7);
    const GLint level = I(a, 2), width = I(a, 8), height = I(a, 9);
    const Bytes bytes = bytesOf(a[10]);
    const bool sourcePremultiplied = B(a, 11);
    if (c->pixelUnpackBuffer)
        return c->fail(GL_INVALID_OPERATION, function, "a pixel unpack buffer is bound; an offset is expected");
    const auto needed = pixels::imageBytes(width, height, 1, 4, 1);
    if (!bytes.valid || !needed || *needed > bytes.size)
        return c->fail(GL_INVALID_VALUE, function, "the image has no pixels");
    const int channels = pixels::channelsOf(format);
    if (type != GL_UNSIGNED_BYTE || !channels)
        return c->fail(GL_INVALID_OPERATION, function, "images can only be uploaded as unsigned bytes");
    const size_t count = size_t(width) * size_t(height);
    const uint8_t *pixelData = bytes.data;
    std::vector<uint8_t> work;
    const bool isBitmap = a.Length() > 12 && a[12]->IsBoolean();
    const bool flipY = !isBitmap && c->flipY;
    const bool wantPremultiplied = isBitmap ? B(a, 12) : c->premultiply;
    const bool multiply = wantPremultiplied && !sourcePremultiplied, divide = !wantPremultiplied && sourcePremultiplied;
    if (count && (flipY || multiply || divide)) {
        work.resize(*needed);
        if (flipY)
            pixels::flipRows(bytes.data, work.data(), height, size_t(width) * 4);
        else
            memcpy(work.data(), bytes.data, *needed);
        if (multiply)
            pixels::premultiply(work.data(), count);
        else if (divide)
            pixels::unpremultiply(work.data(), count);
        pixelData = work.data();
    }
    if (channels != 4) {
        // WebGL converts the image to the requested format by dropping channels.
        work = pixels::reduceChannels(pixelData, count, format);
        pixelData = work.data();
    }
    c->gl.PixelStorei(GL_UNPACK_ALIGNMENT, 1);
    if (sub)
        c->gl.TexSubImage2D(target, level, I(a, 4), I(a, 5), width, height, format, type, pixelData);
    else
        c->gl.TexImage2D(target, level, I(a, 3), width, height, 0, format, type, pixelData);
    c->gl.PixelStorei(GL_UNPACK_ALIGNMENT, c->unpackAlignment);
}

// ----------------------------------------------------------- framebuffers

METHOD(createFramebuffer)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenFramebuffers(1, &name);
    Framebuffer *framebuffer;
    a.GetReturnValue().Set(create(c, framebuffer, name));
}

METHOD(createRenderbuffer)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenRenderbuffers(1, &name);
    Renderbuffer *renderbuffer;
    a.GetReturnValue().Set(create(c, renderbuffer, name));
}

METHOD(bindFramebuffer)
{
    SELF;
    const GLenum target = U(a, 0);
    bool ok;
    Framebuffer *framebuffer = object<Framebuffer>(c, a, 1, "bindFramebuffer", ok);
    if (!ok)
        return;
    if (target != GL_FRAMEBUFFER && target != GL_DRAW_FRAMEBUFFER && target != GL_READ_FRAMEBUFFER)
        return c->fail(GL_INVALID_ENUM, "bindFramebuffer", "unknown target");
    if (target != GL_READ_FRAMEBUFFER) c->drawFramebuffer.reset(framebuffer);
    if (target != GL_DRAW_FRAMEBUFFER) c->readFramebuffer.reset(framebuffer);
    // WebGL's framebuffer `null` is the canvas' drawing buffer.
    c->gl.BindFramebuffer(target, framebuffer ? framebuffer->name : c->drawingFramebuffer());
}

METHOD(bindRenderbuffer)
{
    SELF;
    bool ok;
    Renderbuffer *renderbuffer = object<Renderbuffer>(c, a, 1, "bindRenderbuffer", ok);
    if (!ok)
        return;
    c->renderbuffer.reset(renderbuffer);
    c->gl.BindRenderbuffer(U(a, 0), renderbuffer ? renderbuffer->name : 0);
}

METHOD(deleteFramebuffer)
{
    SELF;
    bool ok;
    Framebuffer *framebuffer = toDelete<Framebuffer>(c, a, 0, "deleteFramebuffer", ok);
    if (!framebuffer)
        return;
    framebuffer->deleted = true;
    // OpenGL would fall back to its framebuffer 0, which is not the drawing buffer.
    if (c->drawFramebuffer.get() == framebuffer) {
        c->drawFramebuffer.reset();
        c->gl.BindFramebuffer(GL_DRAW_FRAMEBUFFER, c->drawingFramebuffer());
    }
    if (c->readFramebuffer.get() == framebuffer) {
        c->readFramebuffer.reset();
        c->gl.BindFramebuffer(GL_READ_FRAMEBUFFER, c->drawingFramebuffer());
    }
    c->gl.DeleteFramebuffers(1, &framebuffer->name);
    framebuffer->attachments.clear();
}

METHOD(deleteRenderbuffer)
{
    SELF;
    bool ok;
    Renderbuffer *renderbuffer = toDelete<Renderbuffer>(c, a, 0, "deleteRenderbuffer", ok);
    if (!renderbuffer)
        return;
    renderbuffer->deleted = true;
    if (c->renderbuffer.get() == renderbuffer) c->renderbuffer.reset();
    detachFromBound(c, renderbuffer);
    c->gl.DeleteRenderbuffers(1, &renderbuffer->name);
}

// The framebuffer object bound to `target`; the drawing buffer has no attachments a page may change.
Framebuffer *attachable(Context *c, GLenum target, const char *function)
{
    if (target != GL_FRAMEBUFFER && target != GL_DRAW_FRAMEBUFFER && target != GL_READ_FRAMEBUFFER) {
        c->fail(GL_INVALID_ENUM, function, "unknown target");
        return nullptr;
    }
    Framebuffer *framebuffer = target == GL_READ_FRAMEBUFFER ? c->readFramebuffer.get() : c->drawFramebuffer.get();
    if (!framebuffer)
        c->fail(GL_INVALID_OPERATION, function, "no framebuffer object is bound");
    return framebuffer;
}

void attach(Framebuffer *framebuffer, GLenum attachment, Object *object)
{
    if (object)
        framebuffer->attachments[attachment].reset(object);
    else
        framebuffer->attachments.erase(attachment);
}

METHOD(framebufferTexture2D)
{
    SELF;
    const GLenum target = U(a, 0), attachment = U(a, 1);
    bool ok;
    Texture *texture = object<Texture>(c, a, 3, "framebufferTexture2D", ok);
    Framebuffer *framebuffer = ok ? attachable(c, target, "framebufferTexture2D") : nullptr;
    if (!framebuffer)
        return;
    attach(framebuffer, attachment, texture);
    c->gl.FramebufferTexture2D(target, attachment, U(a, 2), texture ? texture->name : 0, I(a, 4));
}

METHOD(framebufferTextureLayer)
{
    SELF;
    const GLenum target = U(a, 0), attachment = U(a, 1);
    bool ok;
    Texture *texture = object<Texture>(c, a, 2, "framebufferTextureLayer", ok);
    Framebuffer *framebuffer = ok ? attachable(c, target, "framebufferTextureLayer") : nullptr;
    if (!framebuffer)
        return;
    attach(framebuffer, attachment, texture);
    c->gl.FramebufferTextureLayer(target, attachment, texture ? texture->name : 0, I(a, 3), I(a, 4));
}

METHOD(framebufferRenderbuffer)
{
    SELF;
    const GLenum target = U(a, 0), attachment = U(a, 1);
    bool ok;
    Renderbuffer *renderbuffer = object<Renderbuffer>(c, a, 3, "framebufferRenderbuffer", ok);
    Framebuffer *framebuffer = ok ? attachable(c, target, "framebufferRenderbuffer") : nullptr;
    if (!framebuffer)
        return;
    attach(framebuffer, attachment, renderbuffer);
    c->gl.FramebufferRenderbuffer(target, attachment, U(a, 2), renderbuffer ? renderbuffer->name : 0);
}

METHOD(checkFramebufferStatus)
{
    SELF;
    a.GetReturnValue().Set(uint32_t(c->gl.CheckFramebufferStatus(U(a, 0))));
}

// A list of enums given as a JavaScript array.
bool enumList(const Info &a, int i, std::vector<GLenum> &out)
{
    if (!a[i]->IsArray()) {
        throwTypeError(a, "parameter is not an array");
        return false;
    }
    v8::Local<v8::Array> array = a[i].As<v8::Array>();
    v8::Local<v8::Context> context = current(a);
    for (uint32_t k = 0; k < array->Length(); ++k) {
        v8::Local<v8::Value> element;
        if (!array->Get(context, k).ToLocal(&element))
            return false;
        out.push_back(element->Uint32Value(context).FromMaybe(0));
    }
    return true;
}

METHOD(drawBuffers)
{
    SELF;
    std::vector<GLenum> buffers;
    if (!enumList(a, 0, buffers))
        return;
    if (Framebuffer *framebuffer = c->drawFramebuffer.get()) {
        // What the driver refuses, so that the list kept here is the driver's
        // (clearBufferVector() reads it).
        if (buffers.size() > size_t(c->maxDrawBuffers))
            return c->fail(GL_INVALID_VALUE, "drawBuffers", "more buffers than MAX_DRAW_BUFFERS");
        for (size_t i = 0; i < buffers.size(); ++i) {
            const GLenum buffer = buffers[i];
            if (buffer == GL_NONE || buffer == GL_COLOR_ATTACHMENT0 + i)
                continue;
            if (buffer == GL_BACK || (buffer >= GL_COLOR_ATTACHMENT0 && buffer <= GL_COLOR_ATTACHMENT31))
                return c->fail(GL_INVALID_OPERATION, "drawBuffers", "entry i of a framebuffer object takes COLOR_ATTACHMENTi or NONE");
            return c->fail(GL_INVALID_ENUM, "drawBuffers", "not a colour attachment, BACK or NONE");
        }
        framebuffer->drawBuffers = buffers;
    } else {
        // The drawing buffer is called BACK in WebGL; here it may be the
        // colour attachment 0 of a framebuffer object.
        if (buffers.size() != 1 || (buffers[0] != GL_BACK && buffers[0] != GL_NONE))
            return c->fail(GL_INVALID_OPERATION, "drawBuffers", "the drawing buffer takes [BACK] or [NONE]");
        c->drawBack = buffers[0] == GL_BACK;
        if (c->drawBack)
            buffers[0] = c->drawingColor();
    }
    c->gl.DrawBuffers(GLsizei(buffers.size()), buffers.data());
}

// invalidateFramebuffer(target, attachments) and
// invalidateSubFramebuffer(target, attachments, x, y, width, height).  The
// drawing buffer's COLOR, DEPTH and STENCIL are attachments of this layer's
// framebuffer when it has one.
void invalidateCommon(const Info &a, bool sub)
{
    SELF;
    const GLenum target = U(a, 0);
    std::vector<GLenum> attachments;
    if (!enumList(a, 1, attachments))
        return;
    const bool drawingBuffer = target == GL_READ_FRAMEBUFFER ? !c->readFramebuffer : !c->drawFramebuffer;
    if (drawingBuffer && !c->window) {
        for (GLenum &attachment : attachments)
            attachment = attachment == GL_COLOR ? GL_COLOR_ATTACHMENT0 : attachment == GL_DEPTH ? GL_DEPTH_ATTACHMENT
                : attachment == GL_STENCIL ? GL_STENCIL_ATTACHMENT : attachment;
    }
    if (sub)
        c->gl.InvalidateSubFramebuffer(target, GLsizei(attachments.size()), attachments.data(), I(a, 2), I(a, 3), I(a, 4), I(a, 5));
    else
        c->gl.InvalidateFramebuffer(target, GLsizei(attachments.size()), attachments.data());
}
METHOD(invalidateFramebuffer) { invalidateCommon(a, false); }
METHOD(invalidateSubFramebuffer) { invalidateCommon(a, true); }

METHOD(blitFramebuffer)
{
    SELF;
    c->touchDrawingBuffer(true, true);
    c->gl.BlitFramebuffer(I(a, 0), I(a, 1), I(a, 2), I(a, 3), I(a, 4), I(a, 5), I(a, 6), I(a, 7), U(a, 8), U(a, 9));
    if (!c->drawFramebuffer)
        c->markDirty();
}

// readBuffer(BACK, NONE or COLOR_ATTACHMENTi): where readPixels and the copies
// read from.  The drawing buffer may be a framebuffer object here, and BACK is
// then its colour attachment 0.
METHOD(readBuffer)
{
    SELF;
    const GLenum source = U(a, 0);
    const bool attachment = source >= GL_COLOR_ATTACHMENT0 && source <= GL_COLOR_ATTACHMENT31;
    if (source != GL_BACK && source != GL_NONE && !attachment)
        return c->fail(GL_INVALID_ENUM, "readBuffer", "not BACK, NONE or a colour attachment");
    if (c->readFramebuffer) {
        if (source == GL_BACK)
            return c->fail(GL_INVALID_OPERATION, "readBuffer", "a framebuffer object has no BACK");
        return c->gl.ReadBuffer(source); // the driver refuses an attachment beyond MAX_COLOR_ATTACHMENTS
    }
    if (attachment)
        return c->fail(GL_INVALID_OPERATION, "readBuffer", "the drawing buffer takes BACK or NONE");
    c->readBack = source == GL_BACK;
    c->gl.ReadBuffer(c->readBack ? c->drawingColor() : GLenum(GL_NONE));
}

// readPixels(x, y, width, height, format, type, view[, dstOffset])
// readPixels(x, y, width, height, format, type, offset)   with a pixel pack buffer bound
METHOD(readPixels)
{
    SELF;
    c->touchDrawingBuffer(false, true);
    const GLint width = I(a, 2), height = I(a, 3);
    const GLenum format = U(a, 4), type = U(a, 5);
    const int pixelBytes = pixels::bytesPerPixel(format, type);
    if (!pixelBytes)
        return c->fail(GL_INVALID_ENUM, "readPixels", "unknown format or type");
    const auto needed = pixels::imageBytes(width, height, 1, pixelBytes, c->packAlignment);
    if (!needed)
        return c->fail(GL_INVALID_VALUE, "readPixels", "the size is negative or too large");
    if (Buffer *buffer = c->pixelPackBuffer.get()) {
        size_t offset;
        if (!notFeedbackOutput(c, buffer, "readPixels"))
            return;
        if (!a[6]->IsNumber() || !offsetArg(a, 6, offset))
            return c->fail(GL_INVALID_OPERATION, "readPixels", "a pixel pack buffer is bound; an offset is expected");
        if (offset > buffer->size || *needed > buffer->size - offset)
            return c->fail(GL_INVALID_OPERATION, "readPixels", "the buffer is too small for the pixels");
        // The pixels reach the buffer only: a copy kept of it is no longer one.
        buffer->packed = true;
        buffer->copied = false;
        buffer->shadow = {};
        c->gl.ReadPixels(I(a, 0), I(a, 1), width, height, format, type, reinterpret_cast<void *>(uintptr_t(offset)));
        return;
    }
    if (!a[6]->IsArrayBufferView())
        return throwTypeError(a, "readPixels: the destination must be a view of an ArrayBuffer");
    const Bytes bytes = bytesOf(a[6]);
    const size_t offset = a.Length() > 7 ? size_t(U(a, 7)) * bytes.elementSize : 0;
    if (offset > bytes.size || *needed > bytes.size - offset)
        return c->fail(GL_INVALID_OPERATION, "readPixels", "the array is too small for the pixels");
    if (*needed)
        c->gl.ReadPixels(I(a, 0), I(a, 1), width, height, format, type, bytes.data + offset);
}

// ------------------------------------------------------------------ sync

METHOD(fenceSync)
{
    SELF;
    c->collectGarbage();
    a.GetReturnValue().SetNull();
    const GLsync native = c->gl.FenceSync(U(a, 0), U(a, 1));
    if (!native)
        return;
    Sync *sync;
    a.GetReturnValue().Set(create(c, sync, 0));
    sync->sync = native;
    sync->pending.readyTask = c->task + 1;
    c->nextTask();
    // Without a flush the fence may never be reached.
    c->gl.Flush();
}

// Whether the fence was reached, as the page may see it (Pending).
bool signaled(Context *c, Sync *sync)
{
    return resultReady(c, sync->pending, [&] {
        GLint status = GL_UNSIGNALED;
        c->gl.GetSynciv(sync->sync, GL_SYNC_STATUS, 1, nullptr, &status);
        return status == GL_SIGNALED;
    });
}

METHOD(getSyncParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    Sync *sync = required<Sync>(c, a, 0, "getSyncParameter");
    if (!sync)
        return;
    const GLenum name = U(a, 1);
    if (name == GL_SYNC_STATUS)
        return a.GetReturnValue().Set(uint32_t(signaled(c, sync) ? GL_SIGNALED : GL_UNSIGNALED));
    GLint value = 0;
    c->gl.GetSynciv(sync->sync, name, 1, nullptr, &value);
    a.GetReturnValue().Set(uint32_t(value));
}

// clientWaitSync(sync, flags, timeout): whether the fence was reached.  It
// never waits: MAX_CLIENT_WAIT_TIMEOUT_WEBGL is 0, as WebGL allows, so that a
// page cannot stop the thread that runs it.  A fence is reached in a later
// task at the earliest (Pending).
METHOD(clientWaitSync)
{
    SELF;
    a.GetReturnValue().Set(uint32_t(GL_WAIT_FAILED));
    Sync *sync = required<Sync>(c, a, 0, "clientWaitSync");
    if (!sync)
        return;
    const double timeout = D(a, 2);
    if (std::isfinite(timeout) && std::trunc(timeout) != 0)
        return c->fail(GL_INVALID_OPERATION, "clientWaitSync", "the timeout is beyond MAX_CLIENT_WAIT_TIMEOUT_WEBGL, which is 0");
    if (U(a, 1) & ~GLbitfield(GL_SYNC_FLUSH_COMMANDS_BIT))
        return c->fail(GL_INVALID_VALUE, "clientWaitSync", "unknown flags");
    a.GetReturnValue().Set(uint32_t(signaled(c, sync) ? GL_ALREADY_SIGNALED : GL_TIMEOUT_EXPIRED));
}

// waitSync(sync, 0, TIMEOUT_IGNORED): the GPU waits, the page does not.
METHOD(waitSync)
{
    SELF;
    Sync *sync = required<Sync>(c, a, 0, "waitSync");
    if (!sync)
        return;
    if (U(a, 1) != 0 || D(a, 2) != -1)
        return c->fail(GL_INVALID_VALUE, "waitSync", "the flags must be 0 and the timeout TIMEOUT_IGNORED");
    c->gl.WaitSync(sync->sync, 0, GL_TIMEOUT_IGNORED);
}

METHOD(deleteSync)
{
    SELF;
    bool ok;
    Sync *sync = toDelete<Sync>(c, a, 0, "deleteSync", ok);
    if (!sync)
        return;
    sync->deleted = true;
    c->gl.DeleteSync(sync->sync);
    sync->sync = nullptr;
}

// ------------------------------------------------------- transform feedback

METHOD(createTransformFeedback)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenTransformFeedbacks(1, &name);
    TransformFeedback *feedback;
    a.GetReturnValue().Set(create(c, feedback, name));
    feedback->buffers.resize(c->defaultTransformFeedback.buffers.size());
}

METHOD(bindTransformFeedback)
{
    SELF;
    bool ok;
    TransformFeedback *feedback = object<TransformFeedback>(c, a, 1, "bindTransformFeedback", ok);
    if (!ok)
        return;
    if (U(a, 0) != GL_TRANSFORM_FEEDBACK)
        return c->fail(GL_INVALID_ENUM, "bindTransformFeedback", "the target is not TRANSFORM_FEEDBACK");
    if (c->transformFeedback->recording())
        return c->fail(GL_INVALID_OPERATION, "bindTransformFeedback", "transform feedback is active and not paused");
    c->boundTransformFeedback.reset(feedback);
    c->transformFeedback = feedback ? feedback : &c->defaultTransformFeedback;
    c->gl.BindTransformFeedback(GL_TRANSFORM_FEEDBACK, feedback ? feedback->name : 0);
}

METHOD(deleteTransformFeedback)
{
    SELF;
    bool ok;
    TransformFeedback *feedback = toDelete<TransformFeedback>(c, a, 0, "deleteTransformFeedback", ok);
    if (!feedback)
        return;
    if (feedback->active) // OpenGL ES refuses it too
        return c->fail(GL_INVALID_OPERATION, "deleteTransformFeedback", "the transform feedback is active");
    feedback->deleted = true;
    if (c->boundTransformFeedback.get() == feedback) {
        // OpenGL binds the default object in its place.
        c->boundTransformFeedback.reset();
        c->transformFeedback = &c->defaultTransformFeedback;
    }
    c->gl.DeleteTransformFeedbacks(1, &feedback->name);
    for (BufferRange &binding : feedback->buffers)
        binding.buffer.reset();
    feedback->bound = 0;
}

// The components of a GLSL type, as transform feedback writes them, 4 bytes each.
int typeComponents(GLenum type)
{
    switch (type) {
    case GL_FLOAT: case GL_INT: case GL_UNSIGNED_INT: return 1;
    case GL_FLOAT_VEC2: case GL_INT_VEC2: case GL_UNSIGNED_INT_VEC2: return 2;
    case GL_FLOAT_VEC3: case GL_INT_VEC3: case GL_UNSIGNED_INT_VEC3: return 3;
    case GL_FLOAT_VEC4: case GL_INT_VEC4: case GL_UNSIGNED_INT_VEC4: case GL_FLOAT_MAT2: return 4;
    case GL_FLOAT_MAT2x3: case GL_FLOAT_MAT3x2: return 6;
    case GL_FLOAT_MAT2x4: case GL_FLOAT_MAT4x2: return 8;
    case GL_FLOAT_MAT3: return 9;
    case GL_FLOAT_MAT3x4: case GL_FLOAT_MAT4x3: return 12;
    case GL_FLOAT_MAT4: return 16;
    default: return 0;
    }
}

// beginTransformFeedback(POINTS, LINES or TRIANGLES).  What one vertex writes
// into each buffer is worked out here from the varyings of the program, so
// that a draw that would write beyond a buffer can be refused.
METHOD(beginTransformFeedback)
{
    SELF;
    const char *function = "beginTransformFeedback";
    const GLenum mode = U(a, 0);
    if (mode != GL_POINTS && mode != GL_LINES && mode != GL_TRIANGLES)
        return c->fail(GL_INVALID_ENUM, function, "the mode is not POINTS, LINES or TRIANGLES");
    TransformFeedback *feedback = c->transformFeedback;
    if (feedback->active)
        return c->fail(GL_INVALID_OPERATION, function, "transform feedback is active");
    Program *program = c->program.get();
    if (program && !program->inspected)
        c->inspect(program);
    if (!program || !program->linked)
        return c->fail(GL_INVALID_OPERATION, function, "no linked program is in use");
    GLint varyings = 0, bufferMode = 0;
    c->gl.GetProgramiv(program->name, GL_TRANSFORM_FEEDBACK_VARYINGS, &varyings);
    c->gl.GetProgramiv(program->name, GL_TRANSFORM_FEEDBACK_BUFFER_MODE, &bufferMode);
    if (varyings <= 0)
        return c->fail(GL_INVALID_OPERATION, function, "the program records no varyings");
    const bool interleaved = bufferMode == GL_INTERLEAVED_ATTRIBS;
    std::vector<size_t> vertexBytes(interleaved ? 1 : size_t(varyings), 0);
    for (GLint i = 0; i < varyings; ++i) {
        GLint size = 0;
        GLenum type = 0;
        char name[1];
        c->gl.GetTransformFeedbackVarying(program->name, GLuint(i), 1, nullptr, &size, &type, name);
        vertexBytes[interleaved ? 0 : size_t(i)] += size_t(std::max(size, 0)) * size_t(typeComponents(type)) * 4;
    }
    if (vertexBytes.size() > feedback->buffers.size())
        return c->fail(GL_INVALID_OPERATION, function, "more varyings than buffer bindings");
    for (size_t i = 0; i < vertexBytes.size(); ++i) {
        const Buffer *buffer = feedback->buffers[i].buffer.get();
        if (!buffer)
            return c->fail(GL_INVALID_OPERATION, function, "a buffer the program records into is not bound");
        // WebGL: one buffer at two of the bindings that record.
        for (size_t k = 0; k < i; ++k)
            if (feedback->buffers[k].buffer.get() == buffer)
                return c->fail(GL_INVALID_OPERATION, function, "one buffer is bound at two indices");
    }
    c->gl.BeginTransformFeedback(mode);
    // The GPU writes these buffers: a copy of them kept here is no longer one.
    for (size_t i = 0; i < vertexBytes.size(); ++i) {
        Buffer *buffer = feedback->buffers[i].buffer.get();
        buffer->packed = true;
        buffer->copied = false;
        buffer->shadow = {};
    }
    feedback->active = true;
    feedback->paused = false;
    feedback->mode = mode;
    feedback->program.reset(program);
    ++program->feedbacks;
    feedback->vertexBytes = std::move(vertexBytes);
    feedback->vertices = 0;
    ++c->activeFeedbacks;
}

METHOD(endTransformFeedback)
{
    SELF;
    TransformFeedback *feedback = c->transformFeedback;
    if (!feedback->active)
        return c->fail(GL_INVALID_OPERATION, "endTransformFeedback", "transform feedback is not active");
    c->gl.EndTransformFeedback();
    feedback->active = feedback->paused = false;
    --feedback->program->feedbacks;
    feedback->program.reset();
    --c->activeFeedbacks;
}

METHOD(pauseTransformFeedback)
{
    SELF;
    TransformFeedback *feedback = c->transformFeedback;
    if (!feedback->recording())
        return c->fail(GL_INVALID_OPERATION, "pauseTransformFeedback", "transform feedback is not active, or paused");
    c->gl.PauseTransformFeedback();
    feedback->paused = true;
}

METHOD(resumeTransformFeedback)
{
    SELF;
    TransformFeedback *feedback = c->transformFeedback;
    if (!feedback->active || !feedback->paused)
        return c->fail(GL_INVALID_OPERATION, "resumeTransformFeedback", "transform feedback is not paused");
    if (c->program.get() != feedback->program.get())
        return c->fail(GL_INVALID_OPERATION, "resumeTransformFeedback", "the program in use is not the one transform feedback began with");
    c->gl.ResumeTransformFeedback();
    feedback->paused = false;
}

// transformFeedbackVaryings(program, names, INTERLEAVED_ATTRIBS or SEPARATE_ATTRIBS):
// for the next linkProgram.
METHOD(transformFeedbackVaryings)
{
    SELF;
    const char *function = "transformFeedbackVaryings";
    Program *program = required<Program>(c, a, 0, function);
    if (!program)
        return;
    if (!a[1]->IsArray())
        return throwTypeError(a, "transformFeedbackVaryings: the names are not an array");
    const GLenum bufferMode = U(a, 2);
    if (bufferMode != GL_INTERLEAVED_ATTRIBS && bufferMode != GL_SEPARATE_ATTRIBS)
        return c->fail(GL_INVALID_ENUM, function, "not INTERLEAVED_ATTRIBS or SEPARATE_ATTRIBS");
    v8::Local<v8::Array> array = a[1].As<v8::Array>();
    v8::Local<v8::Context> context = current(a);
    std::vector<std::string> names;
    for (uint32_t k = 0; k < array->Length(); ++k) {
        v8::Local<v8::Value> element;
        v8::Local<v8::String> text;
        if (!array->Get(context, k).ToLocal(&element) || !element->ToString(context).ToLocal(&text))
            return; // an exception is pending
        v8::String::Utf8Value value(a.GetIsolate(), text);
        names.emplace_back(*value, size_t(value.length()));
    }
    if (bufferMode == GL_SEPARATE_ATTRIBS && names.size() > c->defaultTransformFeedback.buffers.size())
        return c->fail(GL_INVALID_VALUE, function, "more names than MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS");
    std::vector<const GLchar *> pointers;
    for (const std::string &name : names)
        pointers.push_back(name.c_str());
    c->gl.TransformFeedbackVaryings(program->name, GLsizei(pointers.size()), pointers.data(), bufferMode);
}

METHOD(getTransformFeedbackVarying)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getTransformFeedbackVarying");
    if (!program)
        return;
    GLint count = 0, nameLength = 0;
    c->gl.GetProgramiv(program->name, GL_TRANSFORM_FEEDBACK_VARYINGS, &count);
    c->gl.GetProgramiv(program->name, GL_TRANSFORM_FEEDBACK_VARYING_MAX_LENGTH, &nameLength);
    const GLuint index = U(a, 1);
    if (index >= GLuint(std::max(count, 0)))
        return c->fail(GL_INVALID_VALUE, "getTransformFeedbackVarying", "the index is out of range");
    std::string name(size_t(std::max(nameLength, 1)), '\0');
    GLsizei written = 0;
    GLint size = 0;
    GLenum type = 0;
    c->gl.GetTransformFeedbackVarying(program->name, index, GLsizei(name.size()), &written, &size, &type, name.data());
    a.GetReturnValue().Set(activeInfoObject(a, name.data(), written, size, type));
}

// ---------------------------------------------------------------- queries

// The query that is active for `target`, or null for an unknown target.
// ANY_SAMPLES_PASSED and ANY_SAMPLES_PASSED_CONSERVATIVE share one: only one
// of them can be active at a time.
Ref<Query> *querySlot(Context *c, GLenum target)
{
    switch (target) {
    case GL_ANY_SAMPLES_PASSED: case GL_ANY_SAMPLES_PASSED_CONSERVATIVE: return &c->occlusionQuery;
    case GL_TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN: return &c->primitivesQuery;
    default: return nullptr;
    }
}

bool isActive(Context *c, const Query *query)
{
    return c->occlusionQuery.get() == query || c->primitivesQuery.get() == query;
}

METHOD(createQuery)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenQueries(1, &name);
    Query *query;
    a.GetReturnValue().Set(create(c, query, name));
}

METHOD(beginQuery)
{
    SELF;
    const GLenum target = U(a, 0);
    Query *query = required<Query>(c, a, 1, "beginQuery");
    if (!query)
        return;
    Ref<Query> *slot = querySlot(c, target);
    if (!slot)
        return c->fail(GL_INVALID_ENUM, "beginQuery", "unknown target");
    if (*slot)
        return c->fail(GL_INVALID_OPERATION, "beginQuery", "a query of this target is active");
    if (query->target && query->target != target)
        return c->fail(GL_INVALID_OPERATION, "beginQuery", "the query was used with another target");
    query->target = target;
    query->pending = {};
    query->result = 0;
    slot->reset(query);
    c->gl.BeginQuery(target, query->name);
}

METHOD(endQuery)
{
    SELF;
    const GLenum target = U(a, 0);
    Ref<Query> *slot = querySlot(c, target);
    if (!slot)
        return c->fail(GL_INVALID_ENUM, "endQuery", "unknown target");
    Query *query = slot->get();
    if (!query || query->target != target)
        return c->fail(GL_INVALID_OPERATION, "endQuery", "no query of this target is active");
    c->gl.EndQuery(target);
    query->pending.readyTask = c->task + 1;
    slot->reset();
    c->nextTask();
}

// getQuery(target, CURRENT_QUERY): the active query of that target.
METHOD(getQuery)
{
    SELF;
    a.GetReturnValue().SetNull();
    const GLenum target = U(a, 0);
    Ref<Query> *slot = querySlot(c, target);
    if (!slot)
        return c->fail(GL_INVALID_ENUM, "getQuery", "unknown target");
    if (U(a, 1) != GL_CURRENT_QUERY)
        return c->fail(GL_INVALID_ENUM, "getQuery", "unknown parameter");
    if (*slot && (*slot)->target == target)
        returnObject(a, slot->get());
}

// getQueryParameter(query, QUERY_RESULT or QUERY_RESULT_AVAILABLE).  The
// result is read from the driver only once it is there: reading it before
// would wait for the GPU.  Until then QUERY_RESULT is 0.
METHOD(getQueryParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    Query *query = required<Query>(c, a, 0, "getQueryParameter");
    if (!query)
        return;
    const GLenum name = U(a, 1);
    if (name != GL_QUERY_RESULT && name != GL_QUERY_RESULT_AVAILABLE)
        return c->fail(GL_INVALID_ENUM, "getQueryParameter", "unknown parameter");
    if (!query->target)
        return c->fail(GL_INVALID_OPERATION, "getQueryParameter", "the query was never begun");
    if (isActive(c, query))
        return c->fail(GL_INVALID_OPERATION, "getQueryParameter", "the query is active");
    const bool ready = resultReady(c, query->pending, [&] {
        GLuint available = 0;
        c->gl.GetQueryObjectuiv(query->name, GL_QUERY_RESULT_AVAILABLE, &available);
        if (available)
            c->gl.GetQueryObjectuiv(query->name, GL_QUERY_RESULT, &query->result);
        return available != 0;
    });
    if (name == GL_QUERY_RESULT_AVAILABLE)
        return a.GetReturnValue().Set(ready);
    a.GetReturnValue().Set(ready ? query->result : 0u);
}

METHOD(deleteQuery)
{
    SELF;
    bool ok;
    Query *query = toDelete<Query>(c, a, 0, "deleteQuery", ok);
    if (!query)
        return;
    query->deleted = true;
    // OpenGL would keep a deleted query active, and its target busy, until
    // endQuery; it is ended here, so that the target is free again.
    if (isActive(c, query)) {
        c->gl.EndQuery(query->target);
        querySlot(c, query->target)->reset();
    }
    c->gl.DeleteQueries(1, &query->name);
}

// ---------------------------------------------------------------- drawing

// How many ranges of an index buffer have what is in them kept.  A
// multi-draw draws from many ranges of one buffer, frame after frame.
constexpr size_t indexRanges = 1024;

// What is in a range of an index buffer.
Buffer::Indices inspectIndices(Buffer *buffer, size_t offset, GLsizei count, GLenum type)
{
    const Buffer::Range range{offset, count, type};
    const auto found = buffer->indices.find(range);
    if (found != buffer->indices.end())
        return found->second;
    Buffer::Indices result;
    const uint8_t *data = buffer->shadow.data() + offset;
    const auto inspect = [&]<typename T>(T marker) {
        for (GLsizei i = 0; i < count; ++i) {
            T index;
            memcpy(&index, data + size_t(i) * sizeof(T), sizeof(T));
            if (index == marker)
                result.restarts = true;
            else
                result.largest = std::max(result.largest, int64_t(index));
        }
    };
    if (type == GL_UNSIGNED_SHORT)
        inspect(uint16_t(0xFFFF));
    else if (type == GL_UNSIGNED_INT)
        inspect(uint32_t(0xFFFFFFFFu));
    else
        inspect(uint8_t(0xFF));
    if (buffer->indices.size() >= indexRanges)
        buffer->indices.clear();
    buffer->indices.emplace(range, result);
    return result;
}

// What OpenGL ES leaves undefined and WebGL turns into an error: a draw that
// would read past the end of a vertex buffer or of a uniform buffer.
// `maxVertex` is the largest vertex index of the draw, -1 when it has none.
// The vertices that transform feedback records for a draw of `count`
// vertices: whole primitives only.
int64_t recordedVertices(GLenum mode, int64_t count, int64_t instances)
{
    const int64_t whole = mode == GL_LINES ? count - count % 2 : mode == GL_TRIANGLES ? count - count % 3 : count;
    return whole * instances;
}

bool Context::validateDraw(const char *function, int64_t maxVertex, int64_t instances, GLenum mode, int64_t recorded)
{
    touchDrawingBuffer(true, false);
    Program *current = program.get();
    if (!current) {
        fail(GL_INVALID_OPERATION, function, "no program is in use");
        return false;
    }
    if (!current->inspected)
        inspect(current);
    if (!current->linked) {
        fail(GL_INVALID_OPERATION, function, "the program in use is not linked");
        return false;
    }
    for (uint32_t bits = vertexArray->enabled; bits; bits &= bits - 1) {
        const int index = __builtin_ctz(bits);
        const Attribute &attribute = vertexArray->attributes[size_t(index)];
        const Buffer *buffer = attribute.buffer.get();
        if (!buffer) {
            fail(GL_INVALID_OPERATION, function, "an enabled vertex attribute has no buffer");
            return false;
        }
        if (!(current->attributes & (1u << index)))
            continue; // the program does not read it
        if (!notFeedbackOutput(this, buffer, function))
            return false;
        const int64_t elements = attribute.divisor ? (instances + attribute.divisor - 1) / attribute.divisor : maxVertex + 1;
        if (elements <= 0)
            continue;
        const unsigned __int128 end = static_cast<unsigned __int128>(attribute.offset)
            + static_cast<unsigned __int128>(elements - 1) * attribute.stride + attribute.elementBytes;
        if (end > buffer->size) {
            fail(GL_INVALID_OPERATION, function, "a vertex attribute would be read beyond the end of its buffer");
            return false;
        }
    }
    for (const Program::Block &block : current->blocks) {
        const Indexed &binding = uniformBindings[block.binding];
        if (binding.available() < size_t(block.dataSize)) {
            fail(GL_INVALID_OPERATION, function, "a uniform block has no buffer, or one that is too small");
            return false;
        }
        if (!notFeedbackOutput(this, binding.buffer.get(), function))
            return false;
    }
    if (recorded < 0 && !notFeedbackOutput(this, vertexArray->elements.get(), function))
        return false;
    // While transform feedback records, OpenGL ES 3.0 draws no indices, draws
    // only its kind of primitive, and refuses a draw that would write beyond
    // the buffers.  A driver for OpenGL ES 3.2 may allow all three.
    TransformFeedback *feedback = transformFeedback;
    if (feedback->recording()) {
        if (recorded < 0) {
            fail(GL_INVALID_OPERATION, function, "transform feedback is active: indices cannot be drawn");
            return false;
        }
        if (mode != feedback->mode) {
            fail(GL_INVALID_OPERATION, function, "the mode is not the primitive mode of the transform feedback");
            return false;
        }
        const unsigned __int128 total = static_cast<unsigned __int128>(feedback->vertices) + uint64_t(recorded);
        for (size_t i = 0; i < feedback->vertexBytes.size(); ++i) {
            if (total * feedback->vertexBytes[i] > feedback->buffers[i].available()) {
                fail(GL_INVALID_OPERATION, function, "transform feedback would write beyond its buffer");
                return false;
            }
        }
        feedback->vertices = uint64_t(total);
    }
    return true;
}

void drawArraysCommon(const Info &a, bool instanced)
{
    SELF;
    const char *function = instanced ? "drawArraysInstanced" : "drawArrays";
    const GLenum mode = U(a, 0);
    const GLint first = I(a, 1), count = I(a, 2), instances = instanced ? I(a, 3) : 1;
    if (first < 0 || count < 0 || instances < 0)
        return c->fail(GL_INVALID_VALUE, function, "negative first, count or instance count");
    if (!c->validateDraw(function, count ? int64_t(first) + count - 1 : -1, instances, mode, recordedVertices(mode, count, instances)))
        return;
    if (count == 0 || instances == 0)
        return;
    if (instanced)
        c->gl.DrawArraysInstanced(mode, first, count, instances);
    else
        c->gl.DrawArrays(mode, first, count);
    if (!c->drawFramebuffer)
        c->markDirty();
}
METHOD(drawArrays) { drawArraysCommon(a, false); }
METHOD(drawArraysInstanced) { drawArraysCommon(a, true); }

// drawElements(mode, count, type, offset), drawElementsInstanced(..., instances)
// and drawRangeElements(mode, start, end, count, type, offset).  The range is
// only a promise of the page; the indices are checked as for drawElements,
// and the driver draws without it.
void drawElementsCommon(const Info &a, bool instanced, bool range = false)
{
    SELF;
    const char *function = range ? "drawRangeElements" : instanced ? "drawElementsInstanced" : "drawElements";
    const int at = range ? 2 : 0;
    const GLenum mode = U(a, 0), type = U(a, 2 + at);
    const GLint count = I(a, 1 + at), instances = instanced ? I(a, 4) : 1;
    if (range && U(a, 2) < U(a, 1))
        return c->fail(GL_INVALID_VALUE, function, "the end of the range is below its start");
    size_t offset;
    if (count < 0 || instances < 0 || !offsetArg(a, 3 + at, offset))
        return c->fail(GL_INVALID_VALUE, function, "negative count, offset or instance count");
    const size_t indexBytes = type == GL_UNSIGNED_SHORT ? 2 : type == GL_UNSIGNED_INT ? 4 : type == GL_UNSIGNED_BYTE ? 1 : 0;
    if (!indexBytes)
        return c->fail(GL_INVALID_ENUM, function, "unknown index type");
    Buffer *elements = c->vertexArray->elements.get();
    if (!elements)
        return c->fail(GL_INVALID_OPERATION, function, "no index buffer is bound");
    if (offset % indexBytes || offset > elements->size || size_t(count) > (elements->size - offset) / indexBytes)
        return c->fail(GL_INVALID_OPERATION, function, "the indices lie outside the index buffer");
    const Buffer::Indices indices = count ? inspectIndices(elements, offset, count, type) : Buffer::Indices{};
    if (!c->validateDraw(function, indices.largest, instances, mode, -1))
        return;
    if (count == 0 || instances == 0)
        return;
    c->setPrimitiveRestart(indices.restarts);
    const void *pointer = reinterpret_cast<const void *>(uintptr_t(offset));
    if (instanced)
        c->gl.DrawElementsInstanced(mode, count, type, pointer, instances);
    else
        c->gl.DrawElements(mode, count, type, pointer);
    if (!c->drawFramebuffer)
        c->markDirty();
}
METHOD(drawElements) { drawElementsCommon(a, false); }
METHOD(drawElementsInstanced) { drawElementsCommon(a, true); }
METHOD(drawRangeElements) { drawElementsCommon(a, false, true); }

// WEBGL_multi_draw: several draws in one call.  Each draw is checked as a
// single draw is; when one of them is refused, none is drawn.  The draws go to
// the driver one by one, with the uniform that stands for gl_DrawID set to
// the number of the draw (translateShader()), and back to 0, its value in
// every other draw, at the end.

// A list argument: `count` values from the offset that follows the list.
bool drawList(Context *c, const Info &a, int index, GLsizei count, List<GLint> &list, const char *function)
{
    if (!listArg(a, index, list))
        return false;
    const size_t offset = U(a, index + 1);
    if (offset > list.count || size_t(count) > list.count - offset) {
        c->fail(GL_INVALID_OPERATION, function, "the draws lie outside a list");
        return false;
    }
    list.data += offset;
    return true;
}

// multiDrawArrays(mode, firsts, firstsOffset, counts, countsOffset, drawCount)
// multiDrawArraysInstanced(mode, firsts, firstsOffset, counts, countsOffset, instanceCounts, instanceCountsOffset, drawCount)
void multiDrawArraysCommon(const Info &a, bool instanced)
{
    SELF;
    const char *function = instanced ? "multiDrawArraysInstancedWEBGL" : "multiDrawArraysWEBGL";
    const GLenum mode = U(a, 0);
    const GLsizei draws = I(a, instanced ? 7 : 5);
    if (draws < 0)
        return c->fail(GL_INVALID_VALUE, function, "negative number of draws");
    List<GLint> firsts, counts, instances;
    if (!drawList(c, a, 1, draws, firsts, function) || !drawList(c, a, 3, draws, counts, function)
        || (instanced && !drawList(c, a, 5, draws, instances, function)))
        return;
    // The attributes read per vertex depend on the largest vertex of all
    // draws, those read per instance on the largest number of instances.
    int64_t maxVertex = -1, maxInstances = instanced ? 0 : 1, recorded = 0;
    for (GLsizei i = 0; i < draws; ++i) {
        const GLint first = firsts.data[i], count = counts.data[i], instanceCount = instanced ? instances.data[i] : 1;
        if (first < 0 || count < 0 || instanceCount < 0)
            return c->fail(GL_INVALID_VALUE, function, "negative first, count or instance count");
        if (count)
            maxVertex = std::max(maxVertex, int64_t(first) + count - 1);
        maxInstances = std::max<int64_t>(maxInstances, instanceCount);
        // Up to 2^31 draws of up to 2^62 vertices: the sum stops at INT64_MAX,
        // which no buffer can hold.
        recorded = int64_t(std::min<unsigned __int128>(
            static_cast<unsigned __int128>(recorded) + uint64_t(recordedVertices(mode, count, instanceCount)), INT64_MAX));
    }
    if (!c->validateDraw(function, maxVertex, maxInstances, mode, recorded))
        return;
    const GLint drawId = c->program->drawId;
    bool drawn = false;
    for (GLsizei i = 0; i < draws; ++i) {
        const GLint count = counts.data[i], instanceCount = instanced ? instances.data[i] : 1;
        if (count == 0 || instanceCount == 0)
            continue;
        if (drawId >= 0)
            c->gl.Uniform1i(drawId, i);
        if (instanced)
            c->gl.DrawArraysInstanced(mode, firsts.data[i], count, instanceCount);
        else
            c->gl.DrawArrays(mode, firsts.data[i], count);
        drawn = true;
    }
    if (!drawn)
        return;
    if (drawId >= 0)
        c->gl.Uniform1i(drawId, 0);
    if (!c->drawFramebuffer)
        c->markDirty();
}
METHOD(multiDrawArrays) { multiDrawArraysCommon(a, false); }
METHOD(multiDrawArraysInstanced) { multiDrawArraysCommon(a, true); }

// multiDrawElements(mode, counts, countsOffset, type, offsets, offsetsOffset, drawCount)
// multiDrawElementsInstanced(mode, counts, countsOffset, type, offsets, offsetsOffset, instanceCounts, instanceCountsOffset, drawCount)
void multiDrawElementsCommon(const Info &a, bool instanced)
{
    SELF;
    const char *function = instanced ? "multiDrawElementsInstancedWEBGL" : "multiDrawElementsWEBGL";
    const GLenum mode = U(a, 0), type = U(a, 3);
    const GLsizei draws = I(a, instanced ? 8 : 6);
    if (draws < 0)
        return c->fail(GL_INVALID_VALUE, function, "negative number of draws");
    List<GLint> counts, offsets, instances;
    if (!drawList(c, a, 1, draws, counts, function) || !drawList(c, a, 4, draws, offsets, function)
        || (instanced && !drawList(c, a, 6, draws, instances, function)))
        return;
    const size_t indexBytes = type == GL_UNSIGNED_SHORT ? 2 : type == GL_UNSIGNED_INT ? 4 : type == GL_UNSIGNED_BYTE ? 1 : 0;
    if (!indexBytes)
        return c->fail(GL_INVALID_ENUM, function, "unknown index type");
    Buffer *elements = c->vertexArray->elements.get();
    if (!elements)
        return c->fail(GL_INVALID_OPERATION, function, "no index buffer is bound");
    int64_t maxVertex = -1, maxInstances = instanced ? 0 : 1;
    bool restarts = false;
    for (GLsizei i = 0; i < draws; ++i) {
        const GLint count = counts.data[i], offset = offsets.data[i], instanceCount = instanced ? instances.data[i] : 1;
        if (count < 0 || offset < 0 || instanceCount < 0)
            return c->fail(GL_INVALID_VALUE, function, "negative count, offset or instance count");
        if (size_t(offset) % indexBytes || size_t(offset) > elements->size || size_t(count) > (elements->size - size_t(offset)) / indexBytes)
            return c->fail(GL_INVALID_OPERATION, function, "the indices lie outside the index buffer");
        if (count) {
            const Buffer::Indices indices = inspectIndices(elements, size_t(offset), count, type);
            maxVertex = std::max(maxVertex, indices.largest);
            restarts |= indices.restarts;
        }
        maxInstances = std::max<int64_t>(maxInstances, instanceCount);
    }
    if (!c->validateDraw(function, maxVertex, maxInstances, mode, -1))
        return;
    c->setPrimitiveRestart(restarts);
    const GLint drawId = c->program->drawId;
    bool drawn = false;
    for (GLsizei i = 0; i < draws; ++i) {
        const GLint count = counts.data[i], instanceCount = instanced ? instances.data[i] : 1;
        if (count == 0 || instanceCount == 0)
            continue;
        if (drawId >= 0)
            c->gl.Uniform1i(drawId, i);
        const void *pointer = reinterpret_cast<const void *>(uintptr_t(offsets.data[i]));
        if (instanced)
            c->gl.DrawElementsInstanced(mode, count, type, pointer, instanceCount);
        else
            c->gl.DrawElements(mode, count, type, pointer);
        drawn = true;
    }
    if (!drawn)
        return;
    if (drawId >= 0)
        c->gl.Uniform1i(drawId, 0);
    if (!c->drawFramebuffer)
        c->markDirty();
}
METHOD(multiDrawElements) { multiDrawElementsCommon(a, false); }
METHOD(multiDrawElementsInstanced) { multiDrawElementsCommon(a, true); }

// ---------------------------------------------------------------- getters

// A typed array of type Array with a copy of `count` values.
template <class Array, class T>
v8::Local<v8::Value> typedArray(v8::Isolate *isolate, const T *values, size_t count)
{
    v8::Local<v8::ArrayBuffer> buffer = v8::ArrayBuffer::New(isolate, count * sizeof(T));
    if (count)
        memcpy(buffer->Data(), values, count * sizeof(T));
    return Array::New(buffer, 0, count);
}

// getUniform(program, location): the value as WebGL gives it for the
// uniform's type, read from OpenGL.
METHOD(getUniform)
{
    SELF;
    a.GetReturnValue().SetNull();
    Program *program = required<Program>(c, a, 0, "getUniform");
    if (!program)
        return;
    NativeObject *native = nullish(a, 1) ? nullptr : v8access::nativeObject(a[1]);
    if (!native || native->kind != KindUniformLocation)
        return throwTypeError(a, "getUniform: parameter 2 is not a WebGLUniformLocation");
    auto *location = static_cast<UniformLocation *>(native);
    if (location->program.get() != program || location->generation != program->generation)
        return c->fail(GL_INVALID_OPERATION, "getUniform", "the location does not belong to the program");
    // The type of the uniform at the location: OpenGL ES tells it only by index.
    GLint count = 0, nameLength = 0;
    c->gl.GetProgramiv(program->name, GL_ACTIVE_UNIFORMS, &count);
    c->gl.GetProgramiv(program->name, GL_ACTIVE_UNIFORM_MAX_LENGTH, &nameLength);
    std::string name(size_t(std::max(nameLength, 1)), '\0');
    GLenum type = 0;
    for (GLint i = 0; i < count && !type; ++i) {
        GLint size = 0;
        GLenum t = 0;
        GLsizei written = 0;
        c->gl.GetActiveUniform(program->name, GLuint(i), GLsizei(name.size()), &written, &size, &t, name.data());
        std::string base(name.data(), size_t(written));
        if (base.ends_with("[0]"))
            base.resize(base.size() - 3);
        for (GLint k = 0; k < size && !type; ++k) {
            const std::string element = size > 1 || written != GLsizei(base.size()) ? base + "[" + std::to_string(k) + "]" : base;
            if (c->gl.GetUniformLocation(program->name, element.c_str()) == location->location)
                type = t;
        }
    }
    int components = 1;
    enum { Float, Int, Uint, Bool } kind = Float;
    bool vector = false;
    switch (type) {
    case GL_FLOAT: break;
    case GL_FLOAT_VEC2: components = 2; vector = true; break;
    case GL_FLOAT_VEC3: components = 3; vector = true; break;
    case GL_FLOAT_VEC4: case GL_FLOAT_MAT2: components = 4; vector = true; break;
    case GL_FLOAT_MAT2x3: case GL_FLOAT_MAT3x2: components = 6; vector = true; break;
    case GL_FLOAT_MAT2x4: case GL_FLOAT_MAT4x2: components = 8; vector = true; break;
    case GL_FLOAT_MAT3: components = 9; vector = true; break;
    case GL_FLOAT_MAT3x4: case GL_FLOAT_MAT4x3: components = 12; vector = true; break;
    case GL_FLOAT_MAT4: components = 16; vector = true; break;
    case GL_INT_VEC2: components = 2; vector = true; kind = Int; break;
    case GL_INT_VEC3: components = 3; vector = true; kind = Int; break;
    case GL_INT_VEC4: components = 4; vector = true; kind = Int; break;
    case GL_UNSIGNED_INT: kind = Uint; break;
    case GL_UNSIGNED_INT_VEC2: components = 2; vector = true; kind = Uint; break;
    case GL_UNSIGNED_INT_VEC3: components = 3; vector = true; kind = Uint; break;
    case GL_UNSIGNED_INT_VEC4: components = 4; vector = true; kind = Uint; break;
    case GL_BOOL: kind = Bool; break;
    case GL_BOOL_VEC2: components = 2; vector = true; kind = Bool; break;
    case GL_BOOL_VEC3: components = 3; vector = true; kind = Bool; break;
    case GL_BOOL_VEC4: components = 4; vector = true; kind = Bool; break;
    case 0: return c->fail(GL_INVALID_OPERATION, "getUniform", "no active uniform has this location");
    default: kind = Int; break; // GL_INT and the samplers
    }
    v8::Isolate *isolate = a.GetIsolate();
    union {
        GLfloat f[16];
        GLint i[16];
        GLuint u[16];
    } values = {};
    if (kind == Float)
        c->gl.GetUniformfv(program->name, location->location, values.f);
    else if (kind == Uint)
        c->gl.GetUniformuiv(program->name, location->location, values.u);
    else
        c->gl.GetUniformiv(program->name, location->location, values.i);
    if (!vector) {
        if (kind == Float) a.GetReturnValue().Set(double(values.f[0]));
        else if (kind == Uint) a.GetReturnValue().Set(values.u[0]);
        else if (kind == Bool) a.GetReturnValue().Set(values.i[0] != 0);
        else a.GetReturnValue().Set(values.i[0]);
        return;
    }
    if (kind == Bool) {
        v8::Local<v8::Array> result = v8::Array::New(isolate, components);
        for (int k = 0; k < components; ++k)
            result->Set(current(a), uint32_t(k), v8::Boolean::New(isolate, values.i[k] != 0)).Check();
        return a.GetReturnValue().Set(result);
    }
    if (kind == Float) a.GetReturnValue().Set(typedArray<v8::Float32Array, GLfloat>(isolate, values.f, components));
    else if (kind == Uint) a.GetReturnValue().Set(typedArray<v8::Uint32Array, GLuint>(isolate, values.u, components));
    else a.GetReturnValue().Set(typedArray<v8::Int32Array, GLint>(isolate, values.i, components));
}

// getVertexAttrib(index, pname): what the runtime keeps, or what OpenGL says
// of the bound vertex array.
METHOD(getVertexAttrib)
{
    SELF;
    a.GetReturnValue().SetNull();
    const GLuint index = U(a, 0);
    const GLenum name = U(a, 1);
    if (!attributeIndex(c, index, "getVertexAttrib"))
        return;
    const Attribute &attribute = c->vertexArray->attributes[index];
    v8::Isolate *isolate = a.GetIsolate();
    GLint value = 0;
    switch (name) {
    case GL_VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: return returnObject(a, attribute.buffer.get());
    case GL_VERTEX_ATTRIB_ARRAY_ENABLED: return a.GetReturnValue().Set(attribute.enabled);
    case GL_VERTEX_ATTRIB_ARRAY_DIVISOR: return a.GetReturnValue().Set(attribute.divisor);
    case GL_VERTEX_ATTRIB_ARRAY_SIZE: case GL_VERTEX_ATTRIB_ARRAY_STRIDE: case GL_VERTEX_ATTRIB_ARRAY_TYPE:
        c->gl.GetVertexAttribiv(index, name, &value);
        return a.GetReturnValue().Set(name == GL_VERTEX_ATTRIB_ARRAY_TYPE ? double(GLuint(value)) : double(value));
    case GL_VERTEX_ATTRIB_ARRAY_NORMALIZED: case GL_VERTEX_ATTRIB_ARRAY_INTEGER:
        c->gl.GetVertexAttribiv(index, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case GL_CURRENT_VERTEX_ATTRIB: {
        const Context::AttributeValue &current = c->attributeValues[index];
        if (current.type == GL_INT)
            return a.GetReturnValue().Set(typedArray<v8::Int32Array, GLint>(isolate, reinterpret_cast<const GLint *>(current.bits), 4));
        if (current.type == GL_UNSIGNED_INT)
            return a.GetReturnValue().Set(typedArray<v8::Uint32Array, GLuint>(isolate, current.bits, 4));
        return a.GetReturnValue().Set(typedArray<v8::Float32Array, GLfloat>(isolate, reinterpret_cast<const GLfloat *>(current.bits), 4));
    }
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getVertexAttrib", "unknown parameter");
}

METHOD(getVertexAttribOffset)
{
    SELF;
    a.GetReturnValue().Set(0);
    const GLuint index = U(a, 0);
    if (!attributeIndex(c, index, "getVertexAttribOffset"))
        return;
    if (U(a, 1) != GL_VERTEX_ATTRIB_ARRAY_POINTER)
        return c->fail(GL_INVALID_ENUM, "getVertexAttribOffset", "only VERTEX_ATTRIB_ARRAY_POINTER is supported");
    a.GetReturnValue().Set(double(c->vertexArray->attributes[index].offset));
}

// getTexParameter(target, pname), of the texture bound to the active unit.
METHOD(getTexParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    const GLenum target = U(a, 0), name = U(a, 1);
    const int slot = textureSlot(target);
    if (slot < 0)
        return c->fail(GL_INVALID_ENUM, "getTexParameter", "unknown target");
    if (!c->units[size_t(c->activeUnit)].textures[slot])
        return c->fail(GL_INVALID_OPERATION, "getTexParameter", "no texture is bound to the target");
    GLint value = 0;
    GLfloat number = 0;
    switch (name) {
    case GL_TEXTURE_MAG_FILTER: case GL_TEXTURE_MIN_FILTER: case GL_TEXTURE_WRAP_S: case GL_TEXTURE_WRAP_T: case GL_TEXTURE_WRAP_R:
    case GL_TEXTURE_COMPARE_FUNC: case GL_TEXTURE_COMPARE_MODE: case GL_TEXTURE_BASE_LEVEL: case GL_TEXTURE_MAX_LEVEL:
    case GL_TEXTURE_IMMUTABLE_LEVELS:
        c->gl.GetTexParameteriv(target, name, &value);
        return a.GetReturnValue().Set(double(value));
    case GL_TEXTURE_IMMUTABLE_FORMAT:
        c->gl.GetTexParameteriv(target, name, &value);
        return a.GetReturnValue().Set(value != 0);
    case GL_TEXTURE_MIN_LOD: case GL_TEXTURE_MAX_LOD:
        c->gl.GetTexParameterfv(target, name, &number);
        return a.GetReturnValue().Set(double(number));
    case 0x84FE: // TEXTURE_MAX_ANISOTROPY_EXT
        if (!(c->enabled & ExtAnisotropic))
            break;
        c->gl.GetTexParameterfv(target, name, &number);
        return a.GetReturnValue().Set(double(number));
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getTexParameter", "unknown parameter");
}

// The parameters that texParameter* and samplerParameter* take in WebGL 2.
// OpenGL ES takes more (the swizzles, DEPTH_STENCIL_TEXTURE_MODE in 3.1),
// and the anisotropy only with its extension enabled; WebGL refuses those.
bool samplingParameter(Context *c, GLenum name, bool sampler, const char *function)
{
    switch (name) {
    case GL_TEXTURE_MAG_FILTER: case GL_TEXTURE_MIN_FILTER: case GL_TEXTURE_WRAP_S: case GL_TEXTURE_WRAP_T:
    case GL_TEXTURE_WRAP_R: case GL_TEXTURE_MIN_LOD: case GL_TEXTURE_MAX_LOD: case GL_TEXTURE_COMPARE_MODE:
    case GL_TEXTURE_COMPARE_FUNC:
        return true;
    case GL_TEXTURE_BASE_LEVEL: case GL_TEXTURE_MAX_LEVEL:
        if (!sampler)
            return true;
        break;
    case 0x84FE: // TEXTURE_MAX_ANISOTROPY_EXT
        if (c->enabled & ExtAnisotropic)
            return true;
        break;
    default: break;
    }
    c->fail(GL_INVALID_ENUM, function, "unknown parameter");
    return false;
}

// texParameteri / texParameterf(target, pname, value), for the texture
// bound to the active unit.  The driver checks the value.
void texParameter(const Info &a, bool integer)
{
    SELF;
    const char *function = integer ? "texParameteri" : "texParameterf";
    const GLenum target = U(a, 0), name = U(a, 1);
    const int slot = textureSlot(target);
    if (slot < 0)
        return c->fail(GL_INVALID_ENUM, function, "unknown target");
    if (!c->units[size_t(c->activeUnit)].textures[slot])
        return c->fail(GL_INVALID_OPERATION, function, "no texture is bound to the target");
    if (!samplingParameter(c, name, false, function))
        return;
    if (integer)
        c->gl.TexParameteri(target, name, I(a, 2));
    else
        c->gl.TexParameterf(target, name, F(a, 2));
}
METHOD(texParameteri) { texParameter(a, true); }
METHOD(texParameterf) { texParameter(a, false); }

// --------------------------------------------------------------- samplers

// A sampler bound to a texture unit sets how every texture of that unit is
// sampled, in place of the texture's own parameters.  This layer keeps none
// of those parameters (completeness is the driver's), so only the bindings
// are kept here: for SAMPLER_BINDING, and to unbind a deleted sampler.

METHOD(createSampler)
{
    SELF;
    c->collectGarbage();
    GLuint name = 0;
    c->gl.GenSamplers(1, &name);
    Sampler *sampler;
    a.GetReturnValue().Set(create(c, sampler, name));
}

METHOD(bindSampler)
{
    SELF;
    const GLuint unit = U(a, 0);
    bool ok;
    Sampler *sampler = object<Sampler>(c, a, 1, "bindSampler", ok);
    if (!ok)
        return;
    if (unit >= GLuint(c->maxUnits))
        return c->fail(GL_INVALID_VALUE, "bindSampler", "the texture unit is out of range");
    c->units[unit].sampler.reset(sampler);
    c->gl.BindSampler(unit, sampler ? sampler->name : 0);
}

METHOD(deleteSampler)
{
    SELF;
    bool ok;
    Sampler *sampler = toDelete<Sampler>(c, a, 0, "deleteSampler", ok);
    if (!sampler)
        return;
    // OpenGL unbinds it from every unit, as here.
    sampler->deleted = true;
    for (Context::Unit &unit : c->units)
        if (unit.sampler.get() == sampler) unit.sampler.reset();
    c->gl.DeleteSamplers(1, &sampler->name);
}

void samplerParameter(const Info &a, bool integer)
{
    SELF;
    const char *function = integer ? "samplerParameteri" : "samplerParameterf";
    Sampler *sampler = required<Sampler>(c, a, 0, function);
    if (!sampler)
        return;
    const GLenum name = U(a, 1);
    if (!samplingParameter(c, name, true, function))
        return;
    if (integer)
        c->gl.SamplerParameteri(sampler->name, name, I(a, 2));
    else
        c->gl.SamplerParameterf(sampler->name, name, F(a, 2));
}
METHOD(samplerParameteri) { samplerParameter(a, true); }
METHOD(samplerParameterf) { samplerParameter(a, false); }

METHOD(getSamplerParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    Sampler *sampler = required<Sampler>(c, a, 0, "getSamplerParameter");
    if (!sampler)
        return;
    const GLenum name = U(a, 1);
    if (!samplingParameter(c, name, true, "getSamplerParameter"))
        return;
    if (name == GL_TEXTURE_MIN_LOD || name == GL_TEXTURE_MAX_LOD || name == 0x84FE) {
        GLfloat value = 0;
        c->gl.GetSamplerParameterfv(sampler->name, name, &value);
        return a.GetReturnValue().Set(double(value));
    }
    GLint value = 0;
    c->gl.GetSamplerParameteriv(sampler->name, name, &value);
    a.GetReturnValue().Set(double(value));
}

METHOD(getRenderbufferParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    const GLenum target = U(a, 0), name = U(a, 1);
    if (target != GL_RENDERBUFFER)
        return c->fail(GL_INVALID_ENUM, "getRenderbufferParameter", "the target is not RENDERBUFFER");
    if (!c->renderbuffer)
        return c->fail(GL_INVALID_OPERATION, "getRenderbufferParameter", "no renderbuffer is bound");
    switch (name) {
    case GL_RENDERBUFFER_WIDTH: case GL_RENDERBUFFER_HEIGHT: case GL_RENDERBUFFER_INTERNAL_FORMAT: case GL_RENDERBUFFER_SAMPLES:
    case GL_RENDERBUFFER_RED_SIZE: case GL_RENDERBUFFER_GREEN_SIZE: case GL_RENDERBUFFER_BLUE_SIZE: case GL_RENDERBUFFER_ALPHA_SIZE:
    case GL_RENDERBUFFER_DEPTH_SIZE: case GL_RENDERBUFFER_STENCIL_SIZE: {
        GLint value = 0;
        c->gl.GetRenderbufferParameteriv(target, name, &value);
        return a.GetReturnValue().Set(name == GL_RENDERBUFFER_INTERNAL_FORMAT ? double(GLuint(value)) : double(value));
    }
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getRenderbufferParameter", "unknown parameter");
}

// getFramebufferAttachmentParameter(target, attachment, pname).  Of the
// drawing buffer (no framebuffer object bound), WebGL names BACK, DEPTH and
// STENCIL; this layer's own framebuffer has them as attachments.
METHOD(getFramebufferAttachmentParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    const char *function = "getFramebufferAttachmentParameter";
    const GLenum target = U(a, 0), name = U(a, 2);
    GLenum attachment = U(a, 1);
    if (target != GL_FRAMEBUFFER && target != GL_DRAW_FRAMEBUFFER && target != GL_READ_FRAMEBUFFER)
        return c->fail(GL_INVALID_ENUM, function, "unknown target");
    Framebuffer *framebuffer = target == GL_READ_FRAMEBUFFER ? c->readFramebuffer.get() : c->drawFramebuffer.get();
    if (!framebuffer) {
        if (attachment != GL_BACK && attachment != GL_DEPTH && attachment != GL_STENCIL)
            return c->fail(GL_INVALID_ENUM, function, "the drawing buffer has only BACK, DEPTH and STENCIL");
        if (name == GL_FRAMEBUFFER_ATTACHMENT_OBJECT_NAME)
            return c->fail(GL_INVALID_ENUM, function, "the drawing buffer's attachments have no object");
        if (!c->window)
            attachment = attachment == GL_BACK ? GL_COLOR_ATTACHMENT0 : attachment == GL_DEPTH ? GL_DEPTH_ATTACHMENT : GL_STENCIL_ATTACHMENT;
    } else if (attachment == GL_BACK || attachment == GL_DEPTH || attachment == GL_STENCIL) {
        return c->fail(GL_INVALID_ENUM, function, "a framebuffer object has no BACK, DEPTH or STENCIL");
    }
    GLint type = GL_NONE;
    c->gl.GetFramebufferAttachmentParameteriv(target, attachment, GL_FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE, &type);
    if (name == GL_FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE)
        return a.GetReturnValue().Set(double(!framebuffer && type != GL_NONE ? GL_FRAMEBUFFER_DEFAULT : GLuint(type)));
    if (type == GL_NONE) {
        if (name != GL_FRAMEBUFFER_ATTACHMENT_OBJECT_NAME)
            c->fail(GL_INVALID_OPERATION, function, "nothing is attached");
        return;
    }
    if (name == GL_FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) {
        auto found = framebuffer->attachments.find(attachment);
        if (found == framebuffer->attachments.end() && (attachment == GL_DEPTH_ATTACHMENT || attachment == GL_STENCIL_ATTACHMENT))
            found = framebuffer->attachments.find(GL_DEPTH_STENCIL_ATTACHMENT);
        if (found == framebuffer->attachments.end() && attachment == GL_DEPTH_STENCIL_ATTACHMENT)
            found = framebuffer->attachments.find(GL_DEPTH_ATTACHMENT);
        return returnObject(a, found == framebuffer->attachments.end() ? nullptr : found->second.get());
    }
    switch (name) {
    case GL_FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL: case GL_FRAMEBUFFER_ATTACHMENT_TEXTURE_CUBE_MAP_FACE:
    case GL_FRAMEBUFFER_ATTACHMENT_TEXTURE_LAYER:
        if (type != GL_TEXTURE)
            return c->fail(GL_INVALID_ENUM, function, "a parameter of a texture, but no texture is attached");
        [[fallthrough]];
    case GL_FRAMEBUFFER_ATTACHMENT_RED_SIZE: case GL_FRAMEBUFFER_ATTACHMENT_GREEN_SIZE: case GL_FRAMEBUFFER_ATTACHMENT_BLUE_SIZE:
    case GL_FRAMEBUFFER_ATTACHMENT_ALPHA_SIZE: case GL_FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE: case GL_FRAMEBUFFER_ATTACHMENT_STENCIL_SIZE:
    case GL_FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE: case GL_FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING: {
        GLint value = 0;
        c->gl.GetFramebufferAttachmentParameteriv(target, attachment, name, &value);
        const bool isEnum = name == GL_FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE || name == GL_FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING
            || name == GL_FRAMEBUFFER_ATTACHMENT_TEXTURE_CUBE_MAP_FACE;
        return a.GetReturnValue().Set(isEnum ? double(GLuint(value)) : double(value));
    }
    default: break;
    }
    c->fail(GL_INVALID_ENUM, function, "unknown parameter");
}

// getIndexedParameter(target, index): the uniform buffer bindings.
METHOD(getIndexedParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    const GLenum target = U(a, 0);
    const GLuint index = U(a, 1);
    switch (target) {
    case GL_UNIFORM_BUFFER_BINDING: case GL_UNIFORM_BUFFER_START: case GL_UNIFORM_BUFFER_SIZE: {
        if (index >= c->uniformBindings.size())
            return c->fail(GL_INVALID_VALUE, "getIndexedParameter", "the index is out of range");
        const Context::Indexed &binding = c->uniformBindings[index];
        if (target == GL_UNIFORM_BUFFER_BINDING)
            return returnObject(a, binding.buffer.get());
        const bool range = binding.buffer && !binding.whole;
        return a.GetReturnValue().Set(double(!range ? 0 : target == GL_UNIFORM_BUFFER_START ? binding.offset : binding.size));
    }
    case GL_TRANSFORM_FEEDBACK_BUFFER_BINDING: case GL_TRANSFORM_FEEDBACK_BUFFER_START: case GL_TRANSFORM_FEEDBACK_BUFFER_SIZE: {
        const std::vector<BufferRange> &buffers = c->transformFeedback->buffers;
        if (index >= buffers.size())
            return c->fail(GL_INVALID_VALUE, "getIndexedParameter", "the index is out of range");
        const BufferRange &binding = buffers[index];
        if (target == GL_TRANSFORM_FEEDBACK_BUFFER_BINDING)
            return returnObject(a, binding.buffer.get());
        const bool range = binding.buffer && !binding.whole;
        return a.GetReturnValue().Set(double(!range ? 0 : target == GL_TRANSFORM_FEEDBACK_BUFFER_START ? binding.offset : binding.size));
    }
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getIndexedParameter", "unknown target");
}

// getInternalformatParameter(RENDERBUFFER, internalformat, SAMPLES).
METHOD(getInternalformatParameter)
{
    SELF;
    a.GetReturnValue().SetNull();
    const GLenum target = U(a, 0), format = U(a, 1), name = U(a, 2);
    if (target != GL_RENDERBUFFER)
        return c->fail(GL_INVALID_ENUM, "getInternalformatParameter", "the target is not RENDERBUFFER");
    if (name != GL_SAMPLES)
        return c->fail(GL_INVALID_ENUM, "getInternalformatParameter", "only SAMPLES is supported");
    if (!usableFormat(c, format, "getInternalformatParameter"))
        return;
    GLint count = 0;
    c->gl.GetInternalformativ(target, format, GL_NUM_SAMPLE_COUNTS, 1, &count);
    std::vector<GLint> samples(size_t(std::max(count, 0)));
    if (!samples.empty())
        c->gl.GetInternalformativ(target, format, GL_SAMPLES, GLsizei(samples.size()), samples.data());
    a.GetReturnValue().Set(typedArray<v8::Int32Array, GLint>(a.GetIsolate(), samples.data(), int(samples.size())));
}

// ---------------------------------------------------------------- queries

METHOD(getParameter)
{
    SELF;
    v8::Isolate *isolate = a.GetIsolate();
    auto result = a.GetReturnValue();
    result.SetNull();
    const GLenum name = U(a, 0);
    const Context::Unit &unit = c->units[size_t(c->activeUnit)];
    switch (name) {
    // Bindings: the object that was bound.
    case GL_ARRAY_BUFFER_BINDING: return returnObject(a, c->arrayBuffer.get());
    case GL_ELEMENT_ARRAY_BUFFER_BINDING: return returnObject(a, c->vertexArray->elements.get());
    case GL_UNIFORM_BUFFER_BINDING: return returnObject(a, c->uniformBuffer.get());
    case GL_PIXEL_PACK_BUFFER_BINDING: return returnObject(a, c->pixelPackBuffer.get());
    case GL_PIXEL_UNPACK_BUFFER_BINDING: return returnObject(a, c->pixelUnpackBuffer.get());
    case GL_COPY_READ_BUFFER_BINDING: return returnObject(a, c->copyReadBuffer.get());
    case GL_SAMPLER_BINDING: return returnObject(a, unit.sampler.get());
    case GL_TRANSFORM_FEEDBACK_BINDING: return returnObject(a, c->boundTransformFeedback.get());
    case GL_TRANSFORM_FEEDBACK_BUFFER_BINDING: return returnObject(a, c->transformFeedbackBuffer.get());
    case GL_TRANSFORM_FEEDBACK_ACTIVE: return result.Set(c->transformFeedback->active);
    case GL_TRANSFORM_FEEDBACK_PAUSED: return result.Set(c->transformFeedback->paused);
    case GL_COPY_WRITE_BUFFER_BINDING: return returnObject(a, c->copyWriteBuffer.get());
    case GL_TEXTURE_BINDING_2D: return returnObject(a, unit.textures[0].get());
    case GL_TEXTURE_BINDING_CUBE_MAP: return returnObject(a, unit.textures[1].get());
    case GL_TEXTURE_BINDING_3D: return returnObject(a, unit.textures[2].get());
    case GL_TEXTURE_BINDING_2D_ARRAY: return returnObject(a, unit.textures[3].get());
    case GL_DRAW_FRAMEBUFFER_BINDING: return returnObject(a, c->drawFramebuffer.get());
    case GL_READ_FRAMEBUFFER_BINDING: return returnObject(a, c->readFramebuffer.get());
    case GL_RENDERBUFFER_BINDING: return returnObject(a, c->renderbuffer.get());
    case GL_CURRENT_PROGRAM: return returnObject(a, c->program.get());
    case GL_VERTEX_ARRAY_BINDING: return returnObject(a, c->boundVertexArray.get());
    case GL_ACTIVE_TEXTURE: return result.Set(uint32_t(GL_TEXTURE0 + GLenum(c->activeUnit)));

    // What only WebGL has.
    case UNPACK_FLIP_Y_WEBGL: return result.Set(c->flipY);
    case UNPACK_PREMULTIPLY_ALPHA_WEBGL: return result.Set(c->premultiply);
    case UNPACK_COLORSPACE_CONVERSION_WEBGL: return result.Set(uint32_t(BROWSER_DEFAULT_WEBGL));
    case GL_MAX_VERTEX_ATTRIBS: return result.Set(c->maxAttributes);
    case MAX_CLIENT_WAIT_TIMEOUT_WEBGL: return result.Set(0);
    // pixelStorei() refuses any other value for these.
    case GL_UNPACK_ROW_LENGTH: case GL_UNPACK_SKIP_ROWS: case GL_UNPACK_SKIP_PIXELS: case GL_UNPACK_IMAGE_HEIGHT:
    case GL_UNPACK_SKIP_IMAGES: case GL_PACK_ROW_LENGTH: case GL_PACK_SKIP_ROWS: case GL_PACK_SKIP_PIXELS:
        return result.Set(0);
    case GL_READ_BUFFER: {
        if (!c->readFramebuffer)
            return result.Set(uint32_t(c->readBack ? GL_BACK : GL_NONE));
        GLint value = 0;
        c->gl.GetIntegerv(name, &value);
        return result.Set(uint32_t(value));
    }
    case GL_COMPRESSED_TEXTURE_FORMATS: {
        // Those of the extensions that are enabled.
        std::vector<uint32_t> formats;
        for (const CompressedFormat &entry : compressedFormats)
            if (c->enabled & entry.extension)
                formats.push_back(entry.format);
        return result.Set(typedArray<v8::Uint32Array, uint32_t>(isolate, formats.data(), formats.size()));
    }

    case GL_VERSION: case GL_SHADING_LANGUAGE_VERSION: {
        const char *native = reinterpret_cast<const char *>(c->gl.GetString(name));
        const std::string text = std::string(name == GL_VERSION ? "WebGL 2.0 (" : "WebGL GLSL ES 3.00 (") + (native ? native : "") + ")";
        return result.Set(str(isolate, text.c_str()));
    }
    // The GPU's own name: Mapbox GL JS selects workarounds by it.
    case UNMASKED_VENDOR_WEBGL: case UNMASKED_RENDERER_WEBGL: case GL_VENDOR: case GL_RENDERER: {
        const GLenum native = name == UNMASKED_VENDOR_WEBGL ? GL_VENDOR : name == UNMASKED_RENDERER_WEBGL ? GL_RENDERER : name;
        const char *text = reinterpret_cast<const char *>(c->gl.GetString(native));
        return result.Set(str(isolate, text ? text : ""));
    }

    // WEBGL_clip_cull_distance
    case MAX_CLIP_DISTANCES_EXT: case MAX_CULL_DISTANCES_EXT: case MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT: {
        if (!(c->enabled & ExtClipCullDistance))
            break;
        GLint value = 0;
        c->gl.GetIntegerv(name, &value);
        return result.Set(value);
    }
    case CLIP_DISTANCE0_EXT: case CLIP_DISTANCE0_EXT + 1: case CLIP_DISTANCE0_EXT + 2: case CLIP_DISTANCE0_EXT + 3:
    case CLIP_DISTANCE0_EXT + 4: case CLIP_DISTANCE0_EXT + 5: case CLIP_DISTANCE0_EXT + 6: case CLIP_DISTANCE7_EXT:
        if (!(c->enabled & ExtClipCullDistance))
            break;
        return result.Set(c->gl.IsEnabled(name) == GL_TRUE);

    case CLIP_ORIGIN_EXT: case CLIP_DEPTH_MODE_EXT: {
        if (!(c->enabled & ExtClipControl))
            break;
        GLint value = 0;
        c->gl.GetIntegerv(name, &value);
        return result.Set(uint32_t(value));
    }

    case GL_BLEND: case GL_CULL_FACE: case GL_DEPTH_TEST: case GL_DITHER: case GL_POLYGON_OFFSET_FILL: case GL_SCISSOR_TEST:
    case GL_STENCIL_TEST: case GL_DEPTH_WRITEMASK: case GL_SAMPLE_COVERAGE_INVERT: case GL_RASTERIZER_DISCARD:
    case GL_SAMPLE_ALPHA_TO_COVERAGE: case GL_SAMPLE_COVERAGE: {
        GLboolean value = GL_FALSE;
        c->gl.GetBooleanv(name, &value);
        return result.Set(value == GL_TRUE);
    }
    case GL_COLOR_WRITEMASK: {
        v8::Local<v8::Value> values[4];
        for (int i = 0; i < 4; ++i)
            values[i] = v8::Boolean::New(isolate, c->colorMask[i] == GL_TRUE);
        return result.Set(v8::Array::New(isolate, values, 4));
    }

    case GL_DEPTH_CLEAR_VALUE: case GL_LINE_WIDTH: case GL_POLYGON_OFFSET_FACTOR: case GL_POLYGON_OFFSET_UNITS:
    case GL_SAMPLE_COVERAGE_VALUE: case GL_MAX_TEXTURE_LOD_BIAS: case MAX_TEXTURE_MAX_ANISOTROPY_EXT: {
        if (name == MAX_TEXTURE_MAX_ANISOTROPY_EXT && !(c->enabled & ExtAnisotropic))
            break;
        GLfloat value = 0;
        c->gl.GetFloatv(name, &value);
        return result.Set(double(value));
    }
    case GL_COLOR_CLEAR_VALUE: case GL_BLEND_COLOR: case GL_DEPTH_RANGE: case GL_ALIASED_LINE_WIDTH_RANGE:
    case GL_ALIASED_POINT_SIZE_RANGE: {
        GLfloat values[4] = {0, 0, 0, 0};
        c->gl.GetFloatv(name, values);
        return result.Set(typedArray<v8::Float32Array, GLfloat>(isolate, values, name == GL_COLOR_CLEAR_VALUE || name == GL_BLEND_COLOR ? 4 : 2));
    }
    case GL_VIEWPORT: case GL_SCISSOR_BOX: case GL_MAX_VIEWPORT_DIMS: {
        GLint values[4] = {0, 0, 0, 0};
        c->gl.GetIntegerv(name, values);
        return result.Set(typedArray<v8::Int32Array, GLint>(isolate, values, name == GL_MAX_VIEWPORT_DIMS ? 2 : 4));
    }

    // Masks are unsigned.
    case GL_STENCIL_VALUE_MASK: case GL_STENCIL_WRITEMASK: case GL_STENCIL_BACK_VALUE_MASK: case GL_STENCIL_BACK_WRITEMASK: {
        GLint value = 0;
        c->gl.GetIntegerv(name, &value);
        return result.Set(uint32_t(value));
    }

    case GL_MAX_TEXTURE_SIZE: case GL_MAX_CUBE_MAP_TEXTURE_SIZE: case GL_MAX_RENDERBUFFER_SIZE: case GL_MAX_TEXTURE_IMAGE_UNITS:
    case GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS: case GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS: case GL_MAX_VERTEX_UNIFORM_VECTORS:
    case GL_MAX_FRAGMENT_UNIFORM_VECTORS: case GL_MAX_VARYING_VECTORS: case GL_MAX_3D_TEXTURE_SIZE: case GL_MAX_ARRAY_TEXTURE_LAYERS:
    case GL_MAX_COLOR_ATTACHMENTS: case GL_MAX_DRAW_BUFFERS: case GL_MAX_SAMPLES: case GL_MAX_UNIFORM_BUFFER_BINDINGS:
    case GL_MAX_UNIFORM_BLOCK_SIZE: case GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT: case GL_MAX_VERTEX_UNIFORM_BLOCKS:
    case GL_MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS: case GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS:
    case GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS:
    case GL_MAX_FRAGMENT_UNIFORM_BLOCKS: case GL_MAX_COMBINED_UNIFORM_BLOCKS: case GL_MAX_ELEMENTS_INDICES:
    case GL_MAX_ELEMENTS_VERTICES: case GL_MAX_VERTEX_UNIFORM_COMPONENTS: case GL_MAX_FRAGMENT_UNIFORM_COMPONENTS:
    case GL_MAX_VARYING_COMPONENTS: case GL_SUBPIXEL_BITS: case GL_RED_BITS: case GL_GREEN_BITS: case GL_BLUE_BITS:
    case GL_ALPHA_BITS: case GL_DEPTH_BITS: case GL_STENCIL_BITS: case GL_SAMPLES: case GL_SAMPLE_BUFFERS:
    case GL_BLEND_DST_ALPHA: case GL_BLEND_DST_RGB: case GL_BLEND_SRC_ALPHA: case GL_BLEND_SRC_RGB: case GL_BLEND_EQUATION_RGB:
    case GL_BLEND_EQUATION_ALPHA: case GL_CULL_FACE_MODE: case GL_DEPTH_FUNC: case GL_FRONT_FACE: case GL_STENCIL_CLEAR_VALUE:
    case GL_STENCIL_FUNC: case GL_STENCIL_FAIL: case GL_STENCIL_PASS_DEPTH_FAIL: case GL_STENCIL_PASS_DEPTH_PASS:
    case GL_STENCIL_REF: case GL_STENCIL_BACK_FUNC: case GL_STENCIL_BACK_FAIL: case GL_STENCIL_BACK_PASS_DEPTH_FAIL:
    case GL_STENCIL_BACK_PASS_DEPTH_PASS: case GL_STENCIL_BACK_REF: case GL_GENERATE_MIPMAP_HINT: case GL_PACK_ALIGNMENT:
    case GL_UNPACK_ALIGNMENT: case GL_IMPLEMENTATION_COLOR_READ_FORMAT: case GL_IMPLEMENTATION_COLOR_READ_TYPE:
    case MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT: {
        if (name == MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT && !c->hasExtension("WEBGL_blend_func_extended"))
            break;
        GLint value = 0;
        c->gl.GetIntegerv(name, &value);
        return result.Set(value);
    }
    default: break;
    }
    c->fail(GL_INVALID_ENUM, "getParameter", "unknown or unsupported parameter");
}

METHOD(getSupportedExtensions)
{
    SELF;
    v8::Isolate *isolate = a.GetIsolate();
    std::vector<v8::Local<v8::Value>> names;
    for (const std::string &name : c->extensions)
        names.push_back(str(isolate, name.c_str()));
    a.GetReturnValue().Set(v8::Array::New(isolate, names.data(), names.size()));
}

METHOD(getContextAttributes)
{
    SELF;
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Context> context = current(a);
    v8::Local<v8::Object> result = v8::Object::New(isolate);
    const auto set = [&](const char *key, bool value) { result->Set(context, str(isolate, key), v8::Boolean::New(isolate, value)).Check(); };
    set("alpha", c->alpha);
    set("depth", true);
    set("stencil", true);
    set("antialias", false);
    set("premultipliedAlpha", true);
    set("preserveDrawingBuffer", false);
    set("failIfMajorPerformanceCaveat", false);
    set("desynchronized", false);
    result->Set(context, str(isolate, "powerPreference"), str(isolate, "default")).Check();
    a.GetReturnValue().Set(result);
}

// The extensions.  An extension is offered when the native one behind it
// exists; `native` is null for what OpenGL ES 3.0 has by itself.  `bit` is
// the Extension that getExtension() enables, 0 when this layer has nothing to
// check for it.
const struct {
    const char *native, *webgl;
    uint32_t bit;
} knownExtensions[] = {
    {"GL_EXT_color_buffer_float", "EXT_color_buffer_float", 0},
    {"GL_EXT_color_buffer_half_float", "EXT_color_buffer_half_float", 0},
    {"GL_OES_texture_float_linear", "OES_texture_float_linear", 0},
    {"GL_EXT_texture_filter_anisotropic", "EXT_texture_filter_anisotropic", ExtAnisotropic},
    {"GL_KHR_parallel_shader_compile", "KHR_parallel_shader_compile", 0},
    {"GL_EXT_blend_func_extended", "WEBGL_blend_func_extended", 0},
    {"GL_EXT_texture_compression_s3tc", "WEBGL_compressed_texture_s3tc", ExtS3tc},
    {"GL_EXT_texture_compression_s3tc_srgb", "WEBGL_compressed_texture_s3tc_srgb", ExtS3tcSrgb},
    {"GL_EXT_texture_compression_rgtc", "EXT_texture_compression_rgtc", ExtRgtc},
    {"GL_EXT_texture_compression_bptc", "EXT_texture_compression_bptc", ExtBptc},
    {"GL_KHR_texture_compression_astc_ldr", "WEBGL_compressed_texture_astc", ExtAstc},
    {"GL_EXT_clip_cull_distance", "WEBGL_clip_cull_distance", ExtClipCullDistance},
    {"GL_EXT_clip_control", "EXT_clip_control", ExtClipControl},
    {"GL_EXT_texture_norm16", "EXT_texture_norm16", ExtNorm16},
    // ETC2 and EAC are a part of OpenGL ES 3.0.
    {nullptr, "WEBGL_compressed_texture_etc", ExtEtc},
    // Done here with what OpenGL ES 3.0 has (multiDrawArraysCommon()): no
    // OpenGL ES driver has gl_DrawID.
    {nullptr, "WEBGL_multi_draw", ExtMultiDraw},
};

// enableExtension(name): getExtension() returned the extension for the first time.
METHOD(enableExtension)
{
    SELF;
    const std::string name = utf8(a, 0);
    if (!c->hasExtension(name.c_str()))
        return;
    for (const auto &entry : knownExtensions)
        if (name == entry.webgl)
            c->enabled |= entry.bit;
}

// clipControl(origin, depth): EXT_clip_control.clipControlEXT().
METHOD(clipControl)
{
    SELF;
    if (c->enabled & ExtClipControl)
        c->gl.ClipControlEXT(U(a, 0), U(a, 1));
}

// astcProfiles(): what WEBGL_compressed_texture_astc.getSupportedProfiles() returns.
METHOD(astcProfiles)
{
    SELF;
    v8::Isolate *isolate = a.GetIsolate();
    v8::Local<v8::Value> profiles[2] = {str(isolate, "ldr"), str(isolate, "hdr")};
    a.GetReturnValue().Set(v8::Array::New(isolate, profiles, c->astcHdr ? 2 : 1));
}

// ------------------------------------------------- the context as a whole

// lose(): WEBGL_lose_context.loseContext(), and the end of a canvas.
METHOD(lose)
{
    Context *c = anySelf(a);
    if (c)
        c->lose();
}

// resize(width, height): the canvas changed its size.
METHOD(resize)
{
    SELF;
    c->createDrawingBuffer(I(a, 0), I(a, 1));
}

// A new OpenGL ES context on the surface, with the state WebGL starts with,
// made m->context; or null.  The surface must have no context.
Context *makeContext(Module *m, GLint width, GLint height, bool alpha)
{
    if (!m->surface.createGlContext())
        return nullptr;
    if (const char *missing = m->gl.load([m](const char *name) { return m->surface.glFunction(name); })) {
        m->host.onConsole(LogLevel::Warn, std::string("WebGL: the OpenGL ES context lacks ") + missing);
        m->surface.destroyGlContext();
        return nullptr;
    }
    Gl &gl = m->gl;
    const char *version = reinterpret_cast<const char *>(gl.GetString(GL_VERSION));
    if (!version || strncmp(version, "OpenGL ES 3.", 12) != 0) {
        m->host.onConsole(LogLevel::Warn, std::string("WebGL: an OpenGL ES 3 context is needed, got ") + (version ? version : "none"));
        m->surface.destroyGlContext();
        return nullptr;
    }

    auto *c = new Context(*m);
    m->context = c;
    c->alpha = alpha;
    gl.GetIntegerv(GL_MAX_VERTEX_ATTRIBS, &c->maxAttributes);
    c->maxAttributes = std::min(c->maxAttributes, 32); // the enabled attributes are kept as bits
    gl.GetIntegerv(GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS, &c->maxUnits);
    gl.GetIntegerv(GL_MAX_UNIFORM_BUFFER_BINDINGS, &c->maxUniformBindings);
    gl.GetIntegerv(GL_MAX_TEXTURE_SIZE, &c->maxTextureSize);
    gl.GetIntegerv(GL_MAX_RENDERBUFFER_SIZE, &c->maxRenderbufferSize);
    gl.GetIntegerv(GL_MAX_DRAW_BUFFERS, &c->maxDrawBuffers);
    gl.GetIntegerv(GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT, &c->uniformOffsetAlignment);
    c->uniformOffsetAlignment = std::max(c->uniformOffsetAlignment, 1);
    c->defaultVertexArray.kind = KindVertexArray;
    c->defaultVertexArray.context = c;
    c->defaultVertexArray.attributes.resize(size_t(c->maxAttributes));
    c->units.resize(size_t(c->maxUnits));
    c->uniformBindings.resize(size_t(c->maxUniformBindings));
    GLint feedbackBuffers = 0;
    gl.GetIntegerv(GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS, &feedbackBuffers);
    c->defaultTransformFeedback.kind = KindTransformFeedback;
    c->defaultTransformFeedback.context = c;
    c->defaultTransformFeedback.buffers.resize(size_t(std::max(feedbackBuffers, 0)));
    c->attributeValues.resize(size_t(c->maxAttributes));

    GLint count = 0;
    gl.GetIntegerv(GL_NUM_EXTENSIONS, &count);
    for (GLint i = 0; i < count; ++i) {
        const char *name = reinterpret_cast<const char *>(gl.GetStringi(GL_EXTENSIONS, GLuint(i)));
        if (!name)
            continue;
        for (const auto &entry : knownExtensions) {
            if (!entry.native || strcmp(name, entry.native))
                continue;
            // Not without the function of the extension.
            if (entry.bit == ExtClipControl && !gl.ClipControlEXT)
                continue;
            c->extensions.push_back(entry.webgl);
        }
        if (!strcmp(name, "GL_KHR_texture_compression_astc_hdr"))
            c->astcHdr = true;
    }
    for (const auto &entry : knownExtensions)
        if (!entry.native)
            c->extensions.push_back(entry.webgl);
    c->extensions.push_back("WEBGL_debug_renderer_info");
    c->extensions.push_back("WEBGL_lose_context");

    if (!c->createDrawingBuffer(width, height)) {
        m->host.onConsole(LogLevel::Warn, "WebGL: the drawing buffer could not be made");
        delete c;
        m->context = nullptr;
        m->surface.destroyGlContext();
        return nullptr;
    }
    // The state WebGL starts with, where it differs from OpenGL ES.
    gl.Viewport(0, 0, c->width, c->height);
    gl.Scissor(0, 0, c->width, c->height);
    if (m->host.onLog) {
        const auto text = [&](GLenum name) {
            const char *value = reinterpret_cast<const char *>(gl.GetString(name));
            return std::string(value ? value : "?");
        };
        m->host.log("webgl", "context created: drawing buffer " + std::to_string(c->width) + "x" + std::to_string(c->height) + ", "
                                 + text(GL_VERSION) + ", " + text(GL_RENDERER) + " (" + text(GL_VENDOR) + ")");
    }
    return c;
}

// createContext(width, height, alpha) -> the context object, or null.
void createContext(const Info &a)
{
    auto *m = static_cast<Module *>(a.Data().As<v8::External>()->Value(v8::kExternalPointerTypeTagDefault));
    v8::Isolate *isolate = a.GetIsolate();
    a.GetReturnValue().SetNull();
    if (m->context) {
        if (!m->context->lost)
            return; // one context at a time
        m->retired.push_back(m->context);
        m->context = nullptr;
    }
    Context *c = makeContext(m, I(a, 0), I(a, 1), a[2]->BooleanValue(isolate));
    if (!c)
        return;
    v8::Local<v8::Object> wrapper = m->contextTemplate.Get(isolate)->NewInstance(isolate->GetCurrentContext()).ToLocalChecked();
    wrapper->SetAlignedPointerInInternalField(0, static_cast<NativeObject *>(c), v8::kEmbedderDataTypeTagDefault);
    c->wrapper.Reset(isolate, wrapper);
    a.GetReturnValue().Set(wrapper);
}

// restoreAllowed(allowed) -> allowed: WEBGL_lose_context.restoreContext()
// asks.  `allowed`: the context was lost by loseContext() and the page
// cancelled webglcontextlost; the script knows that.
METHOD(restoreAllowed)
{
    Context *c = anySelf(a);
    if (!c)
        return;
    a.GetReturnValue().Set(false);
    if (!c->lost)
        c->fail(GL_INVALID_OPERATION, "restoreContext", "the context is not lost");
    else if (!a[0]->BooleanValue(a.GetIsolate()))
        c->fail(GL_INVALID_OPERATION, "restoreContext", "the context was not lost by loseContext(), or webglcontextlost was not cancelled");
    else
        a.GetReturnValue().Set(true);
}

// restore(width, height) -> whether the context works again.  The same
// JavaScript object gets a new Context, with the state WebGL starts with.  The
// objects of the lost one stay with it in `retired`, so WebGL refuses them as
// objects of another context, and the extensions it had enabled are gone.
METHOD(restore)
{
    Context *old = anySelf(a);
    if (!old)
        return;
    a.GetReturnValue().Set(!old->lost);
    if (!old->lost)
        return;
    Module *m = &old->m;
    if (m->context && !m->context->lost)
        return; // another context has the surface
    if (m->context) {
        m->retired.push_back(m->context); // `old`, or a later context that was lost too
        m->context = nullptr;
    }
    Context *c = makeContext(m, I(a, 0), I(a, 1), old->alpha);
    if (!c)
        return;
    v8::Local<v8::Object> wrapper = a.This();
    wrapper->SetAlignedPointerInInternalField(0, static_cast<NativeObject *>(c), v8::kEmbedderDataTypeTagDefault);
    c->wrapper.Reset(a.GetIsolate(), wrapper);
    old->wrapper.Reset();
    m->host.log("webgl", "context restored");
    a.GetReturnValue().Set(true);
}

void illegalConstructor(const Info &a)
{
    throwTypeError(a, "Illegal constructor");
}

struct MethodEntry {
    const char *name;
    v8::FunctionCallback callback;
};

// A WebGL function with the clock around it (HostOptions::measureWebGL).
struct Measured {
    v8::FunctionCallback callback;
    Host *host;
};

void measured(const Info &a)
{
    const auto *entry = static_cast<const Measured *>(a.Data().As<v8::External>()->Value(v8::kExternalPointerTypeTagDefault));
    const auto before = std::chrono::steady_clock::now();
    entry->callback(a);
    entry->host->webgl.nanoseconds += uint64_t(std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - before).count());
    ++entry->host->webgl.count;
}

#define M(name) {#name, name}
const MethodEntry methods[] = {
    M(activeTexture), M(attachShader), M(bindAttribLocation), M(bindBuffer), M(bindBufferBase), M(bindBufferRange), M(bindFramebuffer),
    M(bindRenderbuffer), M(bindTexture), M(bindVertexArray), M(blendColor), M(blendEquation), M(blendEquationSeparate), M(blendFunc),
    M(blendFuncSeparate), M(blitFramebuffer), M(bufferData), M(bufferSubData), M(checkFramebufferStatus), M(clear), M(clearBufferfi),
    M(clearBufferfv), M(clearBufferiv), M(clearBufferuiv), M(clearColor),
    M(clearDepth), M(clearStencil), M(clientWaitSync), M(colorMask), M(compileShader),
    M(compressedTexImage2D), M(compressedTexImage3D), M(compressedTexSubImage2D), M(compressedTexSubImage3D), M(copyTexImage2D), M(copyTexSubImage2D), M(copyTexSubImage3D), M(createBuffer),
    M(createFramebuffer), M(createProgram), M(createRenderbuffer), M(createShader), M(createTexture), M(createVertexArray), M(cullFace),
    M(deleteBuffer), M(deleteFramebuffer), M(deleteProgram), M(deleteRenderbuffer), M(deleteShader), M(deleteSync), M(deleteTexture),
    M(deleteVertexArray), M(depthFunc), M(depthMask), M(depthRange), M(detachShader), M(disable), M(disableVertexAttribArray),
    M(drawArrays), M(drawArraysInstanced), M(drawBuffers), M(drawElements), M(drawElementsInstanced), M(enable),
    M(enableVertexAttribArray), M(fenceSync), M(finish), M(flush), M(framebufferRenderbuffer), M(framebufferTexture2D),
    M(framebufferTextureLayer), M(frontFace), M(generateMipmap), M(getActiveAttrib), M(getActiveUniform), M(getAttribLocation),
    M(getBufferParameter), M(getBufferSubData), M(getContextAttributes), M(getError), M(getParameter), M(getProgramInfoLog),
    M(getProgramParameter), M(getShaderInfoLog), M(getShaderParameter), M(getShaderPrecisionFormat), M(getShaderSource), M(getSupportedExtensions),
    M(getSyncParameter), M(getUniformBlockIndex), M(getUniformLocation), M(hint), M(invalidateFramebuffer), M(isContextLost),
    M(isEnabled), M(lineWidth), M(linkProgram), M(pixelStorei), M(polygonOffset), M(readBuffer), M(readPixels), M(renderbufferStorage),
    M(renderbufferStorageMultisample), M(sampleCoverage), M(scissor), M(shaderSource), M(stencilFunc), M(stencilFuncSeparate),
    M(stencilMask), M(stencilMaskSeparate), M(stencilOp), M(stencilOpSeparate), M(texImage2D), M(texImage3D), M(texParameterf),
    M(texParameteri), M(texStorage2D), M(texStorage3D), M(texSubImage2D), M(texSubImage3D), M(uniform1f), M(uniform1fv), M(uniform1i),
    M(uniform1iv), M(uniform1ui), M(uniform1uiv), M(uniform2f), M(uniform2fv), M(uniform2i), M(uniform2iv), M(uniform2ui), M(uniform2uiv), M(uniform3f), M(uniform3fv),
    M(uniform3i), M(uniform3iv), M(uniform3ui), M(uniform3uiv), M(uniform4f), M(uniform4fv), M(uniform4i), M(uniform4iv), M(uniform4ui), M(uniform4uiv),
    M(uniformBlockBinding), M(uniformMatrix2fv), M(uniformMatrix3fv), M(uniformMatrix4fv), M(useProgram), M(vertexAttrib1f),
    M(vertexAttrib1fv), M(vertexAttrib2f), M(vertexAttrib2fv), M(vertexAttrib3f), M(vertexAttrib3fv), M(vertexAttrib4f), M(vertexAttrib4fv), M(vertexAttribDivisor), M(vertexAttribI4i), M(vertexAttribI4ui),
    M(vertexAttribIPointer), M(vertexAttribPointer), M(viewport),
    M(getActiveUniformBlockName), M(getActiveUniformBlockParameter), M(getActiveUniforms), M(getAttachedShaders),
    M(getFragDataLocation), M(getUniformIndices), M(isBuffer), M(isFramebuffer), M(isProgram), M(isRenderbuffer), M(isShader),
    M(isSync), M(isTexture), M(isVertexArray), M(uniformMatrix2x3fv), M(uniformMatrix2x4fv), M(uniformMatrix3x2fv),
    M(uniformMatrix3x4fv), M(uniformMatrix4x2fv), M(uniformMatrix4x3fv), M(validateProgram), M(vertexAttribI4iv),
    M(vertexAttribI4uiv), M(getFramebufferAttachmentParameter), M(getIndexedParameter), M(getInternalformatParameter),
    M(getRenderbufferParameter), M(getTexParameter), M(getUniform), M(getVertexAttrib), M(getVertexAttribOffset),
    M(copyBufferSubData), M(drawRangeElements), M(invalidateSubFramebuffer), M(waitSync),
    M(bindSampler), M(createSampler), M(deleteSampler), M(getSamplerParameter), M(isSampler), M(samplerParameterf),
    M(samplerParameteri), M(beginQuery), M(createQuery), M(deleteQuery), M(endQuery), M(getQuery), M(getQueryParameter),
    M(isQuery), M(beginTransformFeedback), M(bindTransformFeedback), M(createTransformFeedback),
    M(deleteTransformFeedback), M(endTransformFeedback), M(getTransformFeedbackVarying), M(isTransformFeedback),
    M(pauseTransformFeedback), M(resumeTransformFeedback), M(transformFeedbackVaryings),
};
// Used by the runtime's script, not put on the prototype.
const MethodEntry privateMethods[] = {M(drawingBufferWidth), M(drawingBufferHeight), M(texImageSource), M(lose), M(restoreAllowed), M(restore), M(resize),
                                       M(enableExtension), M(astcProfiles), M(clipControl), M(multiDrawArrays), M(multiDrawArraysInstanced),
                                       M(multiDrawElements), M(multiDrawElementsInstanced)};
#undef M

} // namespace

// Puts `internal.webgl` in place for runtime/webapi/js/35-webgl.js:
//   methods         the functions of WebGL2RenderingContext.prototype
//   private         functions the script wraps
//   classes         WebGLBuffer and the other object types
//   createContext   (width, height, alpha) -> context object or null
void installWebGL(Host &host)
{
    if (!host.platform().surface)
        return;
    Engine &engine = host.engine();
    v8::Isolate *isolate = v8access::isolate(engine);
    v8::Isolate::Scope isolateScope(isolate);
    v8::HandleScope handleScope(isolate);
    v8::Local<v8::Context> context = v8access::context(engine);
    v8::Context::Scope contextScope(context);

    auto *m = new Module(host, *host.platform().surface, isolate);
    host.addCleanup([m] { delete m; });
    host.memoryReports.push_back([m] {
        size_t buffers = 0, bytes = 0, copies = 0;
        if (m->context && !m->context->lost) {
            for (const Object *object : m->context->objects) {
                if (object->kind != KindBuffer || object->deleted)
                    continue;
                const Buffer *buffer = static_cast<const Buffer *>(object);
                ++buffers;
                bytes += buffer->size;
                copies += buffer->shadow.capacity();
            }
        }
        char text[128];
        snprintf(text, sizeof text, "WebGL: %zu buffers of %.1f MB, %.1f MB of them copied in the runtime", buffers, bytes / 1048576.0, copies / 1048576.0);
        return std::string(text);
    });
    // A frame ends: what the page drew is shown.
    host.frameEndHooks.push_back([m] {
        if (m->context)
            m->context->endFrame();
    });

    const auto set = [&](v8::Local<v8::Object> target, const char *key, v8::Local<v8::Value> value) {
        target->Set(context, str(isolate, key), value).Check();
    };
    const bool measure = host.options().measureWebGL;
    const auto functions = [&](std::span<const MethodEntry> entries) {
        v8::Local<v8::Object> object = v8::Object::New(isolate);
        for (const MethodEntry &entry : entries) {
            // When the calls are measured, each goes through `measured`, which finds the real function in its data.
            v8::Local<v8::Value> data;
            if (measure)
                data = v8::External::New(isolate, new Measured{entry.callback, &host}, v8::kExternalPointerTypeTagDefault); // lives as long as the process
            v8::Local<v8::Function> function = v8::Function::New(context, measure ? measured : entry.callback, data, 0, v8::ConstructorBehavior::kThrow).ToLocalChecked();
            function->SetName(str(isolate, entry.name));
            set(object, entry.name, function);
        }
        return object;
    };

    v8::Local<v8::ObjectTemplate> contextTemplate = v8::ObjectTemplate::New(isolate);
    contextTemplate->SetInternalFieldCount(1);
    m->contextTemplate.Reset(isolate, contextTemplate);

    v8::Local<v8::Object> classes = v8::Object::New(isolate);
    for (int i = 0; i < objectKinds; ++i) {
        v8::Local<v8::FunctionTemplate> type = v8::FunctionTemplate::New(isolate, illegalConstructor);
        type->SetClassName(str(isolate, kindNames[i]));
        type->InstanceTemplate()->SetInternalFieldCount(1);
        m->templates[i].Reset(isolate, type);
        set(classes, kindNames[i], type->GetFunction(context).ToLocalChecked());
    }

    v8::Local<v8::Object> webgl = v8::Object::New(isolate);
    set(webgl, "methods", functions(methods));
    set(webgl, "private", functions(privateMethods));
    set(webgl, "classes", classes);
    set(webgl, "createContext", v8::Function::New(context, createContext, v8::External::New(isolate, m, v8::kExternalPointerTypeTagDefault)).ToLocalChecked());
    // setLostHandler(function (context)): Module::lostHandler.
    const auto setLostHandler = [](const Info &a) {
        auto *m = static_cast<Module *>(a.Data().As<v8::External>()->Value(v8::kExternalPointerTypeTagDefault));
        if (a[0]->IsFunction())
            m->lostHandler.Reset(a.GetIsolate(), a[0].As<v8::Function>());
    };
    set(webgl, "setLostHandler", v8::Function::New(context, setLostHandler, v8::External::New(isolate, m, v8::kExternalPointerTypeTagDefault)).ToLocalChecked());
    host.internal().set("webgl", v8access::wrap(engine, webgl));
}

} // namespace ewgl
