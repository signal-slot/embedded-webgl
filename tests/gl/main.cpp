// gl-lab: replays a WebGL 2 call stream recorded in Chrome (tools/gl-capture)
// against a native OpenGL (ES) context created through Qt, to find out what a
// WebGL 2 layer has to do beyond forwarding calls. It is a measurement tool,
// not a WebGL implementation: it handles the calls Mapbox GL JS was seen to make.
//
//   gl-lab info [--gl]
//   gl-lab replay DIR [--gl] [--bench] [--quiet]
//
// --gl asks for a desktop OpenGL core context instead of OpenGL ES 3.0.
#include <QtCore/QDir>
#include <QtCore/QElapsedTimer>
#include <QtCore/QFile>
#include <QtCore/QHash>
#include <QtCore/QJsonArray>
#include <QtCore/QJsonDocument>
#include <QtCore/QJsonObject>
#include <QtCore/QMap>
#include <QtGui/QGuiApplication>
#include <QtGui/QImage>
#include <QtGui/QOffscreenSurface>
#include <QtGui/QOpenGLContext>
#include <QtGui/QOpenGLExtraFunctions>

#include <cstdio>
#include <functional>
#include <vector>

namespace {

// WebGL-only pixel store parameters; they have no OpenGL ES counterpart.
constexpr GLenum UNPACK_FLIP_Y_WEBGL = 0x9240;
constexpr GLenum UNPACK_PREMULTIPLY_ALPHA_WEBGL = 0x9241;
constexpr GLenum UNPACK_COLORSPACE_CONVERSION_WEBGL = 0x9243;

struct Blob
{
    const uchar *data = nullptr;
    qsizetype size = 0;
    int elementSize = 1;
};

class Replayer
{
public:
    Replayer(QOpenGLContext *context, const QString &dir, bool bench, bool quiet)
        : f(context->extraFunctions()), m_dir(dir), m_bench(bench), m_quiet(quiet)
    {
        m_blobFile.setFileName(dir + u"/blobs.bin");
        if (!m_blobFile.open(QIODevice::ReadOnly))
            qFatal("cannot read %s", qPrintable(m_blobFile.fileName()));
        m_blobs = m_blobFile.map(0, m_blobFile.size());
        registerCalls();
    }

    int run()
    {
        QFile file(m_dir + u"/ops.ndjson");
        if (!file.open(QIODevice::ReadOnly))
            qFatal("cannot read %s", qPrintable(file.fileName()));
        std::vector<QJsonArray> ops;
        while (!file.atEnd())
            ops.push_back(QJsonDocument::fromJson(file.readLine()).array());
        prescan(ops);

        QElapsedTimer total;
        total.start();
        qint64 glNs = 0;
        for (size_t i = 0; i < ops.size(); ++i) {
            const QString name = ops[i][0].toString();
            const QJsonArray args = ops[i][1].toArray();
            m_index = i;
            if (name.startsWith(u'@')) {
                marker(name, args);
                continue;
            }
            auto it = m_calls.find(name);
            if (it == m_calls.end()) {
                ++m_unhandled[name];
                continue;
            }
            Stat &stat = m_stats[name];
            QElapsedTimer timer;
            timer.start();
            (*it)(args, ops[i][2]);
            const qint64 ns = timer.nsecsElapsed();
            stat.ns += ns;
            ++stat.count;
            glNs += ns;
            m_frameNs += ns;
            ++m_frameCalls;
            if (!m_bench) {
                if (const GLenum error = f->glGetError()) {
                    ++m_errorCount;
                    if (++m_errors[name] <= 3)
                        printf("GL error 0x%04X after call %zu: %s %s\n", error, i, qPrintable(name),
                               QJsonDocument(args).toJson(QJsonDocument::Compact).left(200).constData());
                }
            }
        }
        f->glFinish();
        const qint64 wall = total.nsecsElapsed();

        qint64 calls = 0;
        for (const Stat &s : std::as_const(m_stats))
            calls += s.count;
        printf("replayed %lld calls in %.1f ms (%.0f ns per call inside GL), %d frames, %d GL errors\n", qlonglong(calls),
               wall / 1e6, double(glNs) / calls, m_frames, m_errorCount);
        printf("shaders: %d compiled, %d failed; programs: %d linked, %d failed\n", m_shadersOk, m_shadersFailed, m_programsOk,
               m_programsFailed);
        if (!m_frameTimes.isEmpty()) {
            std::sort(m_frameTimes.begin(), m_frameTimes.end());
            const auto median = m_frameTimes[m_frameTimes.size() / 2];
            const auto worst = m_frameTimes.last();
            printf("per frame: median %.2f ms in %d calls, worst %.2f ms in %d calls\n", median.first / 1e6, median.second,
                   worst.first / 1e6, worst.second);
        }
        if (m_attribMismatch)
            printf("attribute locations that had to be pinned to match Chrome: %d\n", m_attribMismatch);
        for (auto it = m_unhandled.cbegin(); it != m_unhandled.cend(); ++it)
            printf("unhandled: %s x%d\n", qPrintable(it.key()), it.value());
        if (m_bench && !m_quiet) {
            printf("\n%-28s %9s %10s\n", "call", "count", "ns/call");
            QList<QPair<qint64, QString>> order;
            for (auto it = m_stats.cbegin(); it != m_stats.cend(); ++it)
                order.append({it->ns, it.key()});
            std::sort(order.begin(), order.end(), std::greater<>());
            for (const auto &entry : std::as_const(order).first(qMin(order.size(), qsizetype(25)))) {
                const Stat &s = m_stats[entry.second];
                printf("%-28s %9lld %10.0f\n", qPrintable(entry.second), qlonglong(s.count), double(s.ns) / s.count);
            }
        }
        return (m_shadersFailed || m_programsFailed || !m_unhandled.isEmpty()) ? 1 : 0;
    }

private:
    using Call = std::function<void(const QJsonArray &, const QJsonValue &)>;
    struct Stat
    {
        qint64 count = 0, ns = 0;
    };

    QOpenGLExtraFunctions *f;
    QString m_dir;
    bool m_bench, m_quiet;
    QFile m_blobFile;
    const uchar *m_blobs = nullptr;
    QHash<QString, Call> m_calls;
    QMap<QString, Stat> m_stats;
    QMap<QString, int> m_unhandled, m_errors;
    QHash<int, GLuint> m_objects;        // recorded id -> GL name
    QHash<int, GLint> m_uniforms;        // recorded id -> uniform location
    QHash<int, QHash<QString, int>> m_attribs;          // program id -> name -> location Chrome reported
    QHash<int, QHash<int, GLuint>> m_blockIndexes;      // program id -> Chrome's block index -> native index
    QHash<int, QByteArray> m_shaderSources;
    size_t m_index = 0;
    int m_frames = 0, m_errorCount = 0;
    qint64 m_frameNs = 0;
    int m_frameCalls = 0;
    QList<QPair<qint64, int>> m_frameTimes; // time inside GL calls, number of calls
    int m_shadersOk = 0, m_shadersFailed = 0, m_programsOk = 0, m_programsFailed = 0, m_attribMismatch = 0;
    bool m_flipY = false, m_premultiply = false;

    // The canvas' drawing buffer. WebGL's framebuffer "null" is this object.
    GLuint m_fbo = 0, m_color = 0, m_depthStencil = 0;
    int m_width = 0, m_height = 0;

    static int id(const QJsonValue &v) { return v.toObject()[u"o"].toInt(); }
    GLuint object(const QJsonValue &v) const { return v.isObject() ? m_objects.value(id(v)) : 0; }
    GLint location(const QJsonValue &v) const { return v.isObject() ? m_uniforms.value(id(v), -1) : -1; }
    static GLenum e(const QJsonValue &v) { return GLenum(v.toDouble()); }
    static GLint i(const QJsonValue &v) { return GLint(v.toDouble()); }
    static GLfloat fl(const QJsonValue &v) { return GLfloat(v.toDouble()); }
    static GLboolean b(const QJsonValue &v) { return v.toBool() ? GL_TRUE : GL_FALSE; }

    Blob blob(const QJsonValue &v) const
    {
        const QJsonObject o = v.toObject();
        const QJsonArray d = o[u"d"].toArray();
        Blob r;
        r.data = m_blobs + qsizetype(d[0].toDouble());
        r.size = qsizetype(d[1].toDouble());
        const QString type = o[u"t"].toString();
        r.elementSize = type.contains(u"64") ? 8 : type.contains(u"32") ? 4 : type.contains(u"16") ? 2 : 1;
        return r;
    }

    // Uniform vectors arrive as a typed array or as a plain JS array.
    static std::vector<GLfloat> floats(const QJsonValue &v, const Blob &blob)
    {
        std::vector<GLfloat> out;
        if (v.isArray()) {
            for (const QJsonValue &x : v.toArray())
                out.push_back(GLfloat(x.toDouble()));
        } else {
            out.resize(blob.size / 4);
            memcpy(out.data(), blob.data, out.size() * 4);
        }
        return out;
    }

    void prescan(const std::vector<QJsonArray> &ops)
    {
        for (const QJsonArray &op : ops) {
            if (op[0].toString() == u"getAttribLocation") {
                const QJsonArray a = op[1].toArray();
                m_attribs[id(a[0])][a[1].toString()] = op[2].toInt();
            }
        }
    }

    void resizeDrawingBuffer(int w, int h)
    {
        if (w == m_width && h == m_height)
            return;
        m_width = w;
        m_height = h;
        GLint texture = 0, renderbuffer = 0, framebuffer = 0;
        f->glGetIntegerv(GL_TEXTURE_BINDING_2D, &texture);
        f->glGetIntegerv(GL_RENDERBUFFER_BINDING, &renderbuffer);
        f->glGetIntegerv(GL_FRAMEBUFFER_BINDING, &framebuffer);
        if (!m_fbo) {
            f->glGenFramebuffers(1, &m_fbo);
            f->glGenTextures(1, &m_color);
            f->glGenRenderbuffers(1, &m_depthStencil);
        }
        f->glBindTexture(GL_TEXTURE_2D, m_color);
        f->glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, nullptr);
        f->glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        f->glBindRenderbuffer(GL_RENDERBUFFER, m_depthStencil);
        f->glRenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH24_STENCIL8, w, h);
        f->glBindFramebuffer(GL_FRAMEBUFFER, m_fbo);
        f->glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, m_color, 0);
        f->glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_STENCIL_ATTACHMENT, GL_RENDERBUFFER, m_depthStencil);
        if (f->glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE)
            qFatal("drawing buffer is incomplete");
        f->glBindTexture(GL_TEXTURE_2D, texture);
        f->glBindRenderbuffer(GL_RENDERBUFFER, renderbuffer);
        // A fresh context has the drawing buffer bound; later resizes keep the binding.
        f->glBindFramebuffer(GL_FRAMEBUFFER, framebuffer ? GLuint(framebuffer) : m_fbo);
    }

    void marker(const QString &name, const QJsonArray &args)
    {
        if (name == u"@frame") {
            if (m_frames > 0)
                m_frameTimes.append({m_frameNs, m_frameCalls});
            m_frameNs = 0;
            m_frameCalls = 0;
            ++m_frames;
            if (args.size() == 2)
                resizeDrawingBuffer(args[0].toInt(), args[1].toInt());
        } else if (name == u"@snapshot") {
            GLint framebuffer = 0;
            f->glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &framebuffer);
            f->glBindFramebuffer(GL_READ_FRAMEBUFFER, m_fbo);
            QImage image(m_width, m_height, QImage::Format_RGBA8888_Premultiplied);
            f->glPixelStorei(GL_PACK_ALIGNMENT, 4);
            f->glReadPixels(0, 0, m_width, m_height, GL_RGBA, GL_UNSIGNED_BYTE, image.bits());
            f->glBindFramebuffer(GL_READ_FRAMEBUFFER, framebuffer);
            const QString path = m_dir + u"/native-" + QString::number(args[0].toInt()) + u".png";
#if QT_VERSION >= QT_VERSION_CHECK(6, 9, 0)
            image.flipped()
#else
            image.mirrored(false, true)
#endif
                .convertToFormat(QImage::Format_RGBA8888).save(path);
            if (!m_quiet)
                printf("snapshot %d at call %zu -> %s\n", args[0].toInt(), m_index, qPrintable(path));
        }
    }

    // Applies the WebGL-only unpack parameters, which GLES does not know.
    QByteArray unpack(const uchar *src, int w, int h, GLenum format, GLenum type, int alignment)
    {
        const int channels = format == GL_RGBA ? 4 : format == GL_RGB ? 3 : format == 0x8227 /*RG*/ ? 2 : 1;
        if (type != GL_UNSIGNED_BYTE)
            qFatal("call %zu: FLIP_Y/PREMULTIPLY on a non-byte texture is not handled", m_index);
        const int stride = (w * channels + alignment - 1) / alignment * alignment;
        QByteArray out(stride * h, Qt::Uninitialized);
        for (int y = 0; y < h; ++y) {
            const uchar *from = src + qsizetype(m_flipY ? h - 1 - y : y) * stride;
            uchar *to = reinterpret_cast<uchar *>(out.data()) + qsizetype(y) * stride;
            memcpy(to, from, stride);
            if (m_premultiply && channels == 4) {
                for (int x = 0; x < w; ++x) {
                    const int a = to[x * 4 + 3];
                    for (int c = 0; c < 3; ++c)
                        to[x * 4 + c] = uchar((to[x * 4 + c] * a + 127) / 255);
                }
            }
        }
        return out;
    }

    void texSubImage2D(const QJsonArray &a)
    {
        GLint alignment = 4;
        f->glGetIntegerv(GL_UNPACK_ALIGNMENT, &alignment);
        if (a.size() == 7) { // (target, level, x, y, format, type, image source)
            const QJsonArray img = a[6].toObject()[u"img"].toArray();
            const int w = img[0].toInt(), h = img[1].toInt();
            const uchar *pixels = m_blobs + qsizetype(img[2].toDouble());
            const GLenum format = e(a[4]);
            const int channels = format == GL_RGBA ? 4 : format == GL_RGB ? 3 : format == 0x8227 /*RG*/ ? 2 : format == 0x1903 /*RED*/ ? 1 : 0;
            if (!channels || e(a[5]) != GL_UNSIGNED_BYTE)
                qFatal("call %zu: image upload with format 0x%X type 0x%X is not handled", m_index, format, e(a[5]));
            // Image sources are tightly packed RGBA rows, whatever UNPACK_ALIGNMENT says.
            f->glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
            QByteArray converted = (m_flipY || m_premultiply) ? unpack(pixels, w, h, GL_RGBA, GL_UNSIGNED_BYTE, 1) : QByteArray();
            if (channels != 4) {
                // WebGL converts the decoded RGBA image to the requested format by dropping channels.
                const uchar *rgba = converted.isEmpty() ? pixels : reinterpret_cast<const uchar *>(converted.constData());
                QByteArray narrowed(qsizetype(w) * h * channels, Qt::Uninitialized);
                for (qsizetype p = 0; p < qsizetype(w) * h; ++p)
                    for (int ch = 0; ch < channels; ++ch)
                        narrowed[p * channels + ch] = char(rgba[p * 4 + ch]);
                converted = narrowed;
            }
            f->glTexSubImage2D(e(a[0]), i(a[1]), i(a[2]), i(a[3]), w, h, format, GL_UNSIGNED_BYTE,
                               converted.isEmpty() ? static_cast<const void *>(pixels) : converted.constData());
            f->glPixelStorei(GL_UNPACK_ALIGNMENT, alignment);
            return;
        }
        // (target, level, x, y, width, height, format, type, ArrayBufferView[, srcOffset])
        const Blob data = blob(a[8]);
        const uchar *pixels = data.data + (a.size() > 9 ? qsizetype(a[9].toDouble()) * data.elementSize : 0);
        if (m_flipY || m_premultiply) {
            const QByteArray converted = unpack(pixels, i(a[4]), i(a[5]), e(a[6]), e(a[7]), alignment);
            f->glTexSubImage2D(e(a[0]), i(a[1]), i(a[2]), i(a[3]), i(a[4]), i(a[5]), e(a[6]), e(a[7]), converted.constData());
        } else {
            f->glTexSubImage2D(e(a[0]), i(a[1]), i(a[2]), i(a[3]), i(a[4]), i(a[5]), e(a[6]), e(a[7]), pixels);
        }
    }

    void registerCalls()
    {
        auto &c = m_calls;
        using A = const QJsonArray &;
        using R = const QJsonValue &;

        c[u"getContext"_qs] = [this](A a, R) {
            resizeDrawingBuffer(a[2].toInt(), a[3].toInt());
            f->glViewport(0, 0, m_width, m_height);
            f->glScissor(0, 0, m_width, m_height);
        };

        // ---- objects
        auto create = [this](R r, GLuint name) { m_objects[id(r)] = name; };
        c[u"createBuffer"_qs] = [=, this](A, R r) { GLuint n; f->glGenBuffers(1, &n); create(r, n); };
        c[u"createTexture"_qs] = [=, this](A, R r) { GLuint n; f->glGenTextures(1, &n); create(r, n); };
        c[u"createVertexArray"_qs] = [=, this](A, R r) { GLuint n; f->glGenVertexArrays(1, &n); create(r, n); };
        c[u"createFramebuffer"_qs] = [=, this](A, R r) { GLuint n; f->glGenFramebuffers(1, &n); create(r, n); };
        c[u"createRenderbuffer"_qs] = [=, this](A, R r) { GLuint n; f->glGenRenderbuffers(1, &n); create(r, n); };
        c[u"createProgram"_qs] = [=, this](A, R r) { create(r, f->glCreateProgram()); };
        c[u"createShader"_qs] = [=, this](A a, R r) { create(r, f->glCreateShader(e(a[0]))); };
        c[u"deleteBuffer"_qs] = [this](A a, R) { GLuint n = object(a[0]); f->glDeleteBuffers(1, &n); };
        c[u"deleteTexture"_qs] = [this](A a, R) { GLuint n = object(a[0]); f->glDeleteTextures(1, &n); };
        c[u"deleteVertexArray"_qs] = [this](A a, R) { GLuint n = object(a[0]); f->glDeleteVertexArrays(1, &n); };
        c[u"deleteFramebuffer"_qs] = [this](A a, R) { GLuint n = object(a[0]); f->glDeleteFramebuffers(1, &n); };
        c[u"deleteRenderbuffer"_qs] = [this](A a, R) { GLuint n = object(a[0]); f->glDeleteRenderbuffers(1, &n); };
        c[u"deleteShader"_qs] = [this](A a, R) { f->glDeleteShader(object(a[0])); };
        c[u"deleteProgram"_qs] = [this](A a, R) { f->glDeleteProgram(object(a[0])); };

        // ---- shaders and programs
        c[u"shaderSource"_qs] = [this](A a, R) {
            const QByteArray source = a[1].toString().toUtf8();
            m_shaderSources[id(a[0])] = source;
            const char *text = source.constData();
            f->glShaderSource(object(a[0]), 1, &text, nullptr);
        };
        c[u"compileShader"_qs] = [this](A a, R) {
            f->glCompileShader(object(a[0]));
            GLint ok = 0;
            f->glGetShaderiv(object(a[0]), GL_COMPILE_STATUS, &ok);
            if (ok) {
                ++m_shadersOk;
                return;
            }
            char log[2048] = "";
            f->glGetShaderInfoLog(object(a[0]), sizeof log, nullptr, log);
            if (++m_shadersFailed <= 3)
                printf("shader %d failed to compile (first line: %s):\n%s\n", id(a[0]),
                       m_shaderSources[id(a[0])].left(m_shaderSources[id(a[0])].indexOf('\n')).constData(), log);
        };
        c[u"attachShader"_qs] = [this](A a, R) { f->glAttachShader(object(a[0]), object(a[1])); };
        c[u"linkProgram"_qs] = [this](A a, R) {
            const GLuint program = object(a[0]);
            // A recorded stream carries Chrome's attribute locations as plain numbers in later
            // calls, so the same numbers are requested here. A live runtime would not need this.
            const auto wanted = m_attribs.value(id(a[0]));
            f->glLinkProgram(program);
            bool relink = false;
            for (auto it = wanted.cbegin(); it != wanted.cend(); ++it) {
                if (it.value() >= 0 && f->glGetAttribLocation(program, it.key().toUtf8().constData()) != it.value()) {
                    f->glBindAttribLocation(program, GLuint(it.value()), it.key().toUtf8().constData());
                    ++m_attribMismatch;
                    relink = true;
                }
            }
            if (relink)
                f->glLinkProgram(program);
            GLint ok = 0;
            f->glGetProgramiv(program, GL_LINK_STATUS, &ok);
            if (ok) {
                ++m_programsOk;
                return;
            }
            char log[2048] = "";
            f->glGetProgramInfoLog(program, sizeof log, nullptr, log);
            if (++m_programsFailed <= 3)
                printf("program %d failed to link:\n%s\n", id(a[0]), log);
        };
        c[u"useProgram"_qs] = [this](A a, R) { f->glUseProgram(object(a[0])); };
        c[u"getProgramParameter"_qs] = [](A, R) {};
        c[u"getShaderParameter"_qs] = [](A, R) {};
        c[u"getAttribLocation"_qs] = [this](A a, R r) {
            const GLint native = f->glGetAttribLocation(object(a[0]), a[1].toString().toUtf8().constData());
            if (native != r.toInt())
                printf("call %zu: attribute %s is at %d, Chrome reported %d\n", m_index, qPrintable(a[1].toString()), native, r.toInt());
        };
        c[u"getUniformLocation"_qs] = [this](A a, R r) {
            if (r.isObject())
                m_uniforms[id(r)] = f->glGetUniformLocation(object(a[0]), a[1].toString().toUtf8().constData());
        };
        c[u"getUniformBlockIndex"_qs] = [this](A a, R r) {
            m_blockIndexes[id(a[0])][int(r.toDouble())] = f->glGetUniformBlockIndex(object(a[0]), a[1].toString().toUtf8().constData());
        };
        c[u"uniformBlockBinding"_qs] = [this](A a, R) {
            f->glUniformBlockBinding(object(a[0]), m_blockIndexes[id(a[0])].value(int(a[1].toDouble())), GLuint(i(a[2])));
        };

        // ---- uniforms
        c[u"uniform1i"_qs] = [this](A a, R) { f->glUniform1i(location(a[0]), i(a[1])); };
        c[u"uniform1f"_qs] = [this](A a, R) { f->glUniform1f(location(a[0]), fl(a[1])); };
        c[u"uniform2f"_qs] = [this](A a, R) { f->glUniform2f(location(a[0]), fl(a[1]), fl(a[2])); };
        c[u"uniform3f"_qs] = [this](A a, R) { f->glUniform3f(location(a[0]), fl(a[1]), fl(a[2]), fl(a[3])); };
        c[u"uniform4f"_qs] = [this](A a, R) { f->glUniform4f(location(a[0]), fl(a[1]), fl(a[2]), fl(a[3]), fl(a[4])); };
        auto vector = [this](int components, auto call) {
            return [=, this](A a, R) {
                const std::vector<GLfloat> v = floats(a[1], a[1].isObject() ? blob(a[1]) : Blob());
                call(location(a[0]), GLsizei(v.size() / components), v.data());
            };
        };
        c[u"uniform1fv"_qs] = vector(1, [this](GLint l, GLsizei n, const GLfloat *v) { f->glUniform1fv(l, n, v); });
        c[u"uniform2fv"_qs] = vector(2, [this](GLint l, GLsizei n, const GLfloat *v) { f->glUniform2fv(l, n, v); });
        c[u"uniform3fv"_qs] = vector(3, [this](GLint l, GLsizei n, const GLfloat *v) { f->glUniform3fv(l, n, v); });
        c[u"uniform4fv"_qs] = vector(4, [this](GLint l, GLsizei n, const GLfloat *v) { f->glUniform4fv(l, n, v); });
        auto matrix = [this](int components, auto call) {
            return [=, this](A a, R) {
                const std::vector<GLfloat> v = floats(a[2], a[2].isObject() ? blob(a[2]) : Blob());
                call(location(a[0]), GLsizei(v.size() / components), b(a[1]), v.data());
            };
        };
        c[u"uniformMatrix2fv"_qs] = matrix(4, [this](GLint l, GLsizei n, GLboolean t, const GLfloat *v) { f->glUniformMatrix2fv(l, n, t, v); });
        c[u"uniformMatrix3fv"_qs] = matrix(9, [this](GLint l, GLsizei n, GLboolean t, const GLfloat *v) { f->glUniformMatrix3fv(l, n, t, v); });
        c[u"uniformMatrix4fv"_qs] = matrix(16, [this](GLint l, GLsizei n, GLboolean t, const GLfloat *v) { f->glUniformMatrix4fv(l, n, t, v); });

        // ---- buffers and vertex state
        c[u"bindBuffer"_qs] = [this](A a, R) { f->glBindBuffer(e(a[0]), object(a[1])); };
        c[u"bindBufferBase"_qs] = [this](A a, R) { f->glBindBufferBase(e(a[0]), GLuint(i(a[1])), object(a[2])); };
        c[u"bufferData"_qs] = [this](A a, R) {
            if (a[1].isObject()) {
                const Blob d = blob(a[1]);
                f->glBufferData(e(a[0]), d.size, d.data, e(a[2]));
            } else { // bufferData(target, size, usage)
                f->glBufferData(e(a[0]), GLsizeiptr(a[1].toDouble()), nullptr, e(a[2]));
            }
        };
        c[u"bufferSubData"_qs] = [this](A a, R) {
            // bufferSubData(target, dstByteOffset, data[, srcOffset[, length]]): the last two count elements.
            const Blob d = blob(a[2]);
            const qsizetype offset = a.size() > 3 ? qsizetype(a[3].toDouble()) * d.elementSize : 0;
            const qsizetype length = a.size() > 4 && a[4].toDouble() > 0 ? qsizetype(a[4].toDouble()) * d.elementSize : d.size - offset;
            f->glBufferSubData(e(a[0]), GLintptr(a[1].toDouble()), length, d.data + offset);
        };
        c[u"bindVertexArray"_qs] = [this](A a, R) { f->glBindVertexArray(object(a[0])); };
        c[u"enableVertexAttribArray"_qs] = [this](A a, R) { f->glEnableVertexAttribArray(GLuint(i(a[0]))); };
        c[u"disableVertexAttribArray"_qs] = [this](A a, R) { f->glDisableVertexAttribArray(GLuint(i(a[0]))); };
        c[u"vertexAttribPointer"_qs] = [this](A a, R) {
            f->glVertexAttribPointer(GLuint(i(a[0])), i(a[1]), e(a[2]), b(a[3]), i(a[4]), reinterpret_cast<const void *>(quintptr(a[5].toDouble())));
        };
        c[u"vertexAttribIPointer"_qs] = [this](A a, R) {
            f->glVertexAttribIPointer(GLuint(i(a[0])), i(a[1]), e(a[2]), i(a[3]), reinterpret_cast<const void *>(quintptr(a[4].toDouble())));
        };
        c[u"vertexAttribDivisor"_qs] = [this](A a, R) { f->glVertexAttribDivisor(GLuint(i(a[0])), GLuint(i(a[1]))); };
        c[u"vertexAttrib4f"_qs] = [this](A a, R) { f->glVertexAttrib4f(GLuint(i(a[0])), fl(a[1]), fl(a[2]), fl(a[3]), fl(a[4])); };

        // ---- textures
        c[u"activeTexture"_qs] = [this](A a, R) { f->glActiveTexture(e(a[0])); };
        c[u"bindTexture"_qs] = [this](A a, R) { f->glBindTexture(e(a[0]), object(a[1])); };
        c[u"texParameteri"_qs] = [this](A a, R) { f->glTexParameteri(e(a[0]), e(a[1]), i(a[2])); };
        c[u"texParameterf"_qs] = [this](A a, R) { f->glTexParameterf(e(a[0]), e(a[1]), fl(a[2])); };
        c[u"texStorage2D"_qs] = [this](A a, R) { f->glTexStorage2D(e(a[0]), i(a[1]), e(a[2]), i(a[3]), i(a[4])); };
        c[u"texStorage3D"_qs] = [this](A a, R) { f->glTexStorage3D(e(a[0]), i(a[1]), e(a[2]), i(a[3]), i(a[4]), i(a[5])); };
        c[u"texSubImage2D"_qs] = [this](A a, R) { texSubImage2D(a); };
        c[u"texSubImage3D"_qs] = [this](A a, R) {
            const Blob d = blob(a[10]);
            f->glTexSubImage3D(e(a[0]), i(a[1]), i(a[2]), i(a[3]), i(a[4]), i(a[5]), i(a[6]), i(a[7]), e(a[8]), e(a[9]), d.data);
        };
        c[u"generateMipmap"_qs] = [this](A a, R) { f->glGenerateMipmap(e(a[0])); };
        c[u"pixelStorei"_qs] = [this](A a, R) {
            const GLenum name = e(a[0]);
            if (name == UNPACK_FLIP_Y_WEBGL)
                m_flipY = a[1].toBool() || a[1].toDouble() != 0;
            else if (name == UNPACK_PREMULTIPLY_ALPHA_WEBGL)
                m_premultiply = a[1].toBool() || a[1].toDouble() != 0;
            else if (name != UNPACK_COLORSPACE_CONVERSION_WEBGL)
                f->glPixelStorei(name, i(a[1]));
        };

        // ---- framebuffers
        c[u"bindFramebuffer"_qs] = [this](A a, R) { f->glBindFramebuffer(e(a[0]), a[1].isObject() ? object(a[1]) : m_fbo); };
        c[u"bindRenderbuffer"_qs] = [this](A a, R) { f->glBindRenderbuffer(e(a[0]), object(a[1])); };
        c[u"renderbufferStorage"_qs] = [this](A a, R) { f->glRenderbufferStorage(e(a[0]), e(a[1]), i(a[2]), i(a[3])); };
        c[u"renderbufferStorageMultisample"_qs] = [this](A a, R) { f->glRenderbufferStorageMultisample(e(a[0]), i(a[1]), e(a[2]), i(a[3]), i(a[4])); };
        c[u"framebufferTexture2D"_qs] = [this](A a, R) { f->glFramebufferTexture2D(e(a[0]), e(a[1]), e(a[2]), object(a[3]), i(a[4])); };
        c[u"framebufferTextureLayer"_qs] = [this](A a, R) { f->glFramebufferTextureLayer(e(a[0]), e(a[1]), object(a[2]), i(a[3]), i(a[4])); };
        c[u"framebufferRenderbuffer"_qs] = [this](A a, R) { f->glFramebufferRenderbuffer(e(a[0]), e(a[1]), e(a[2]), object(a[3])); };
        c[u"checkFramebufferStatus"_qs] = [this](A a, R r) {
            const GLenum status = f->glCheckFramebufferStatus(e(a[0]));
            if (status != e(r))
                printf("call %zu: framebuffer status 0x%X, Chrome reported 0x%X\n", m_index, status, e(r));
        };
        c[u"drawBuffers"_qs] = [this](A a, R) {
            std::vector<GLenum> list;
            for (const QJsonValue &v : a[0].toArray())
                list.push_back(e(v));
            f->glDrawBuffers(GLsizei(list.size()), list.data());
        };
        c[u"blitFramebuffer"_qs] = [this](A a, R) {
            f->glBlitFramebuffer(i(a[0]), i(a[1]), i(a[2]), i(a[3]), i(a[4]), i(a[5]), i(a[6]), i(a[7]), GLbitfield(a[8].toDouble()), e(a[9]));
        };
        c[u"invalidateFramebuffer"_qs] = [this](A a, R) {
            std::vector<GLenum> list;
            for (const QJsonValue &v : a[1].toArray())
                list.push_back(e(v));
            f->glInvalidateFramebuffer(e(a[0]), GLsizei(list.size()), list.data());
        };
        c[u"readPixels"_qs] = [this](A a, R) {
            QByteArray sink(qsizetype(i(a[2])) * i(a[3]) * 16, Qt::Uninitialized);
            f->glReadPixels(i(a[0]), i(a[1]), i(a[2]), i(a[3]), e(a[4]), e(a[5]), sink.data());
        };

        // ---- state
        c[u"enable"_qs] = [this](A a, R) { f->glEnable(e(a[0])); };
        c[u"disable"_qs] = [this](A a, R) { f->glDisable(e(a[0])); };
        c[u"viewport"_qs] = [this](A a, R) { f->glViewport(i(a[0]), i(a[1]), i(a[2]), i(a[3])); };
        c[u"scissor"_qs] = [this](A a, R) { f->glScissor(i(a[0]), i(a[1]), i(a[2]), i(a[3])); };
        c[u"clear"_qs] = [this](A a, R) { f->glClear(GLbitfield(a[0].toDouble())); };
        c[u"clearColor"_qs] = [this](A a, R) { f->glClearColor(fl(a[0]), fl(a[1]), fl(a[2]), fl(a[3])); };
        c[u"clearDepth"_qs] = [this](A a, R) { f->glClearDepthf(fl(a[0])); };
        c[u"clearStencil"_qs] = [this](A a, R) { f->glClearStencil(i(a[0])); };
        c[u"colorMask"_qs] = [this](A a, R) { f->glColorMask(b(a[0]), b(a[1]), b(a[2]), b(a[3])); };
        c[u"depthMask"_qs] = [this](A a, R) { f->glDepthMask(b(a[0])); };
        c[u"depthFunc"_qs] = [this](A a, R) { f->glDepthFunc(e(a[0])); };
        c[u"depthRange"_qs] = [this](A a, R) { f->glDepthRangef(fl(a[0]), fl(a[1])); };
        c[u"stencilFunc"_qs] = [this](A a, R) { f->glStencilFunc(e(a[0]), i(a[1]), GLuint(a[2].toDouble())); };
        c[u"stencilMask"_qs] = [this](A a, R) { f->glStencilMask(GLuint(a[0].toDouble())); };
        c[u"stencilOp"_qs] = [this](A a, R) { f->glStencilOp(e(a[0]), e(a[1]), e(a[2])); };
        c[u"blendColor"_qs] = [this](A a, R) { f->glBlendColor(fl(a[0]), fl(a[1]), fl(a[2]), fl(a[3])); };
        c[u"blendEquation"_qs] = [this](A a, R) { f->glBlendEquation(e(a[0])); };
        c[u"blendEquationSeparate"_qs] = [this](A a, R) { f->glBlendEquationSeparate(e(a[0]), e(a[1])); };
        c[u"blendFunc"_qs] = [this](A a, R) { f->glBlendFunc(e(a[0]), e(a[1])); };
        c[u"blendFuncSeparate"_qs] = [this](A a, R) { f->glBlendFuncSeparate(e(a[0]), e(a[1]), e(a[2]), e(a[3])); };
        c[u"cullFace"_qs] = [this](A a, R) { f->glCullFace(e(a[0])); };
        c[u"frontFace"_qs] = [this](A a, R) { f->glFrontFace(e(a[0])); };
        c[u"polygonOffset"_qs] = [this](A a, R) { f->glPolygonOffset(fl(a[0]), fl(a[1])); };
        c[u"lineWidth"_qs] = [this](A a, R) { f->glLineWidth(fl(a[0])); };
        c[u"flush"_qs] = [this](A, R) { f->glFlush(); };
        c[u"finish"_qs] = [this](A, R) { f->glFinish(); };

        // ---- drawing
        c[u"drawArrays"_qs] = [this](A a, R) { f->glDrawArrays(e(a[0]), i(a[1]), i(a[2])); };
        c[u"drawElements"_qs] = [this](A a, R) {
            f->glDrawElements(e(a[0]), i(a[1]), e(a[2]), reinterpret_cast<const void *>(quintptr(a[3].toDouble())));
        };
        c[u"drawElementsInstanced"_qs] = [this](A a, R) {
            f->glDrawElementsInstanced(e(a[0]), i(a[1]), e(a[2]), reinterpret_cast<const void *>(quintptr(a[3].toDouble())), i(a[4]));
        };
        c[u"drawArraysInstanced"_qs] = [this](A a, R) { f->glDrawArraysInstanced(e(a[0]), i(a[1]), i(a[2]), i(a[3])); };

        // ---- queries a runtime answers itself or forwards; nothing to replay
        for (const char *name : {"getParameter", "getExtension", "isContextLost", "getError", "getSupportedExtensions",
                                 "getShaderPrecisionFormat", "getContextAttributes", "getShaderInfoLog", "getProgramInfoLog",
                                 "WEBGL_lose_context.loseContext"})
            c[QString::fromLatin1(name)] = [](A, R) {};
    }
};

QOpenGLContext *createContext(QOffscreenSurface &surface, bool desktop)
{
    QSurfaceFormat format;
    if (desktop) {
        format.setRenderableType(QSurfaceFormat::OpenGL);
        format.setVersion(4, 3);
        format.setProfile(QSurfaceFormat::CoreProfile);
    } else {
        format.setRenderableType(QSurfaceFormat::OpenGLES);
        format.setVersion(3, 0);
    }
    surface.setFormat(format);
    surface.create();
    auto *context = new QOpenGLContext;
    context->setFormat(format);
    if (!context->create() || !context->makeCurrent(&surface))
        qFatal("could not create the requested OpenGL context");
    return context;
}

int info(QOpenGLContext *context)
{
    QOpenGLFunctions *f = context->functions();
    printf("platform:  %s\n", qPrintable(QGuiApplication::platformName()));
    printf("is GLES:   %s\n", context->isOpenGLES() ? "yes" : "no");
    printf("version:   %s\n", reinterpret_cast<const char *>(f->glGetString(GL_VERSION)));
    printf("GLSL:      %s\n", reinterpret_cast<const char *>(f->glGetString(GL_SHADING_LANGUAGE_VERSION)));
    printf("renderer:  %s\n", reinterpret_cast<const char *>(f->glGetString(GL_RENDERER)));
    // Native counterparts of the WebGL extensions Mapbox GL JS asks for.
    const char *wanted[][2] = {
        {"EXT_color_buffer_float", "GL_EXT_color_buffer_float"},
        {"EXT_color_buffer_half_float", "GL_EXT_color_buffer_half_float"},
        {"EXT_disjoint_timer_query_webgl2", "GL_EXT_disjoint_timer_query"},
        {"EXT_texture_filter_anisotropic", "GL_EXT_texture_filter_anisotropic"},
        {"KHR_parallel_shader_compile", "GL_KHR_parallel_shader_compile"},
        {"OES_texture_float_linear", "GL_OES_texture_float_linear"},
        {"WEBGL_blend_func_extended", "GL_EXT_blend_func_extended"},
    };
    for (const auto &pair : wanted)
        printf("%-34s %-36s %s\n", pair[0], pair[1], context->hasExtension(pair[1]) ? "yes" : "no");
    const struct { const char *name; GLenum value; } limits[] = {
        {"MAX_TEXTURE_SIZE", 0x0D33}, {"MAX_UNIFORM_BLOCK_SIZE", 0x8A30}, {"MAX_VERTEX_ATTRIBS", 0x8869},
        {"MAX_TEXTURE_IMAGE_UNITS", 0x8872}, {"MAX_UNIFORM_BUFFER_BINDINGS", 0x8A2F}, {"MAX_DRAW_BUFFERS", 0x8824},
        {"MAX_SAMPLES", 0x8D57}, {"MAX_ARRAY_TEXTURE_LAYERS", 0x88FF}, {"MAX_3D_TEXTURE_SIZE", 0x8073},
    };
    for (const auto &limit : limits) {
        GLint value = 0;
        f->glGetIntegerv(limit.value, &value);
        printf("%-34s %d\n", limit.name, value);
    }
    GLfloat anisotropy = 0;
    f->glGetFloatv(0x84FF, &anisotropy);
    printf("%-34s %g\n", "MAX_TEXTURE_MAX_ANISOTROPY_EXT", anisotropy);
    return 0;
}

} // namespace

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);
    QStringList args = app.arguments();
    const bool desktop = args.removeAll(u"--gl"_qs) > 0;
    const bool bench = args.removeAll(u"--bench"_qs) > 0;
    const bool quiet = args.removeAll(u"--quiet"_qs) > 0;
    if (args.size() < 2 || (args[1] != u"info" && !(args[1] == u"replay" && args.size() == 3))) {
        fprintf(stderr, "usage: gl-lab info [--gl]\n       gl-lab replay DIR [--gl] [--bench] [--quiet]\n");
        return 2;
    }
    QOffscreenSurface surface;
    QOpenGLContext *context = createContext(surface, desktop);
    if (args[1] == u"info")
        return info(context);
    printf("context: %s, %s\n", reinterpret_cast<const char *>(context->functions()->glGetString(GL_VERSION)),
           reinterpret_cast<const char *>(context->functions()->glGetString(GL_RENDERER)));
    Replayer replayer(context, args[2], bench, quiet);
    return replayer.run();
}
