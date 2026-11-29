// canvas-lab: measures how closely QPainter on a QImage reproduces what Chrome's
// Canvas 2D produces for the calls Mapbox GL JS makes. It is not a Canvas 2D
// implementation; it replays recorded calls (tools/canvas-ref) and nothing else.
//
//   canvas-lab replay USVG_JSON COMMAND_DIR OUT_DIR
//   canvas-lab glyphs GLYPHS_CHROME_JSON OUT_JSON
//   canvas-lab threads GLYPHS_CHROME_JSON
#include <QtCore/QCryptographicHash>
#include <QtCore/QDir>
#include <QtCore/QElapsedTimer>
#include <QtCore/QFile>
#include <QtCore/QHash>
#include <QtCore/QJsonArray>
#include <QtCore/QJsonDocument>
#include <QtCore/QJsonObject>
#include <QtCore/QThread>
#include <QtGui/QFontMetricsF>
#include <QtGui/QGuiApplication>
#include <QtGui/QImage>
#include <QtGui/QPainter>
#include <QtGui/QPainterPath>
#include <QtGui/QRawFont>
#include <QtGui/QTextLayout>

#include <cmath>
#include <cstdio>
#include <functional>

namespace {

QJsonDocument readJson(const QString &path)
{
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly))
        qFatal("cannot read %s", qPrintable(path));
    return QJsonDocument::fromJson(file.readAll());
}

// ---------------------------------------------------------------- replay

struct Gradient
{
    bool radial = false;
    qreal v[6] = {};
    QGradientStops stops;

    QBrush brush() const
    {
        QGradientStops sorted = stops;
        std::stable_sort(sorted.begin(), sorted.end(),
                         [](const QGradientStop &a, const QGradientStop &b) { return a.first < b.first; });
        if (radial) {
            // Canvas paints nothing when the two circles coincide.
            if (v[0] == v[3] && v[1] == v[4] && v[2] == v[5])
                return Qt::NoBrush;
            // Qt names the end circle "center" and the start circle "focal".
            QRadialGradient g(QPointF(v[3], v[4]), v[5], QPointF(v[0], v[1]), v[2]);
            g.setStops(sorted);
            g.setInterpolationMode(QGradient::ComponentInterpolation);
            return g;
        }
        if (v[0] == v[2] && v[1] == v[3])
            return Qt::NoBrush;
        QLinearGradient g(v[0], v[1], v[2], v[3]);
        g.setStops(sorted);
        g.setInterpolationMode(QGradient::ComponentInterpolation);
        return g;
    }
};

// QPainterPath does not record whether a subpath was closed, and Qt's stroker joins
// the ends of any subpath that finishes exactly where it started. Canvas only joins
// after closePath(), so the end of such an open subpath is noted here and moved by a
// negligible amount before stroking.
struct CanvasPath
{
    QPainterPath path;
    QList<int> openEnds; // element indexes
    QPointF start;
    int pendingEnd = -1;

    void noteEnd()
    {
        const QPointF end = path.currentPosition();
        pendingEnd = (end == start) ? path.elementCount() - 1 : -1;
    }
    void flush()
    {
        if (pendingEnd >= 0)
            openEnds.append(pendingEnd);
        pendingEnd = -1;
    }
    QPainterPath forStroke() const
    {
        QPainterPath p = path;
        QList<int> ends = openEnds;
        if (pendingEnd >= 0)
            ends.append(pendingEnd);
        for (int i : ends) {
            const QPainterPath::Element e = p.elementAt(i);
            p.setElementPositionAt(i, e.x + 1e-6, e.y);
        }
        return p;
    }
};

struct State
{
    QTransform ctm;
    QBrush fill = QColor(Qt::black);
    QBrush stroke = QColor(Qt::black);
    qreal lineWidth = 1;
    qreal miterLimit = 10;
    qreal dashOffset = 0;
    QList<qreal> dash;
    Qt::PenCapStyle cap = Qt::FlatCap;
    Qt::PenJoinStyle join = Qt::SvgMiterJoin;
    qreal alpha = 1;
    QPainter::CompositionMode composition = QPainter::CompositionMode_SourceOver;
    bool hasClip = false;
    QPainterPath clip; // device coordinates
};

struct Canvas
{
    QImage image;
    State state;
    QList<State> stack;
    CanvasPath path; // device coordinates, as Canvas keeps the current path

    void reset(int w, int h)
    {
        image = QImage(w, h, QImage::Format_ARGB32_Premultiplied);
        image.fill(Qt::transparent);
        state = State();
        stack.clear();
        path = CanvasPath();
    }
};

QColor parseColor(const QString &s)
{
    if (s.startsWith(QLatin1String("rgb"))) {
        const QStringList parts = s.mid(s.indexOf(u'(') + 1).chopped(1).split(u',');
        QColor c(qRound(parts[0].toDouble()), qRound(parts[1].toDouble()), qRound(parts[2].toDouble()));
        if (parts.size() > 3)
            c.setAlphaF(float(qBound(0.0, parts[3].trimmed().toDouble(), 1.0)));
        return c;
    }
    return QColor(s);
}

class Replayer
{
public:
    QHash<int, Canvas> canvases;
    QHash<int, CanvasPath> paths;
    QHash<int, Gradient> gradients;
    Gradient pendingGradient;
    QImage result;

    void run(const QJsonArray &log)
    {
        for (const QJsonValue &entry : log) {
            const QJsonArray op = entry.toArray();
            const QString kind = op[0].toString();
            const int id = op[1].toInt();
            if (kind == u"canvas") {
                canvases[id].reset(op[2].toInt(), op[3].toInt());
            } else if (kind == u"newPath") {
                paths[id] = CanvasPath();
            } else if (kind == u"path") {
                pathOp(paths[id], QTransform(), op, 2);
            } else if (kind == u"gradient") {
                gradients[id] = pendingGradient;
            } else if (kind == u"stop") {
                gradients[id].stops.append({op[2].toDouble(), parseColor(op[3].toString())});
            } else if (kind == u"set") {
                set(canvases[id], op[2].toString(), op[3]);
            } else if (kind == u"call") {
                call(canvases[id], op);
            } else if (kind == u"result") {
                result = canvases[id].image.copy(0, 0, op[2].toInt(), op[3].toInt())
                                 .convertToFormat(QImage::Format_RGBA8888);
            }
        }
    }

private:
    static QTransform matrix(const QJsonValue &v)
    {
        const QJsonArray m = v.toObject()[u"matrix"].toArray();
        return QTransform(m[0].toDouble(), m[1].toDouble(), m[2].toDouble(), m[3].toDouble(), m[4].toDouble(), m[5].toDouble());
    }

    // Path building shared by the context's current path and Path2D.
    bool pathOp(CanvasPath &cp, const QTransform &t, const QJsonArray &op, int at)
    {
        QPainterPath &p = cp.path;
        const QString name = op[at].toString();
        auto point = [&](int i) { return t.map(QPointF(op[at + 1 + i].toDouble(), op[at + 2 + i].toDouble())); };
        if (name == u"moveTo") {
            cp.flush();
            p.moveTo(point(0));
            cp.start = p.currentPosition();
        } else if (name == u"lineTo") {
            p.lineTo(point(0));
            cp.noteEnd();
        } else if (name == u"quadraticCurveTo") {
            p.quadTo(point(0), point(2));
            cp.noteEnd();
        } else if (name == u"bezierCurveTo") {
            p.cubicTo(point(0), point(2), point(4));
            cp.noteEnd();
        } else if (name == u"closePath") {
            cp.pendingEnd = -1;
            p.closeSubpath();
        } else if (name == u"rect") {
            const qreal x = op[at + 1].toDouble(), y = op[at + 2].toDouble();
            const qreal w = op[at + 3].toDouble(), h = op[at + 4].toDouble();
            QPainterPath r;
            r.moveTo(x, y);
            r.lineTo(x + w, y);
            r.lineTo(x + w, y + h);
            r.lineTo(x, y + h);
            r.closeSubpath();
            cp.flush();
            p.addPath(t.map(r));
        } else if (name == u"addPath") {
            const CanvasPath &other = paths[op[at + 1].toObject()[u"path"].toInt()];
            cp.flush();
            const int offset = p.elementCount();
            for (int i : other.openEnds)
                cp.openEnds.append(offset + i);
            if (other.pendingEnd >= 0)
                cp.openEnds.append(offset + other.pendingEnd);
            p.addPath(op[at + 2].isObject() ? matrix(op[at + 2]).map(other.path) : other.path);
        } else {
            return false;
        }
        return true;
    }

    QBrush style(const QJsonValue &v)
    {
        if (v.isObject())
            return gradients[v.toObject()[u"gradient"].toInt()].brush();
        return parseColor(v.toString());
    }

    void set(Canvas &c, const QString &key, const QJsonValue &v)
    {
        State &s = c.state;
        if (key == u"fillStyle") {
            s.fill = style(v);
        } else if (key == u"strokeStyle") {
            s.stroke = style(v);
        } else if (key == u"globalAlpha") {
            s.alpha = v.toDouble();
        } else if (key == u"lineWidth") {
            if (v.toDouble() > 0) // Canvas ignores zero and negative widths
                s.lineWidth = v.toDouble();
        } else if (key == u"miterLimit") {
            if (v.toDouble() > 0)
                s.miterLimit = v.toDouble();
        } else if (key == u"lineDashOffset") {
            s.dashOffset = v.toDouble();
        } else if (key == u"lineCap") {
            const QString n = v.toString();
            s.cap = n == u"round" ? Qt::RoundCap : n == u"square" ? Qt::SquareCap : Qt::FlatCap;
        } else if (key == u"lineJoin") {
            const QString n = v.toString();
            // Canvas and SVG define the miter limit the same way; Qt::MiterJoin does not.
            s.join = n == u"round" ? Qt::RoundJoin : n == u"bevel" ? Qt::BevelJoin : Qt::SvgMiterJoin;
        } else if (key == u"globalCompositeOperation") {
            const QString n = v.toString();
            if (n == u"source-over")
                s.composition = QPainter::CompositionMode_SourceOver;
            else if (n == u"destination-in")
                s.composition = QPainter::CompositionMode_DestinationIn;
            else
                qFatal("unhandled composite operation %s", qPrintable(n));
        } else {
            qFatal("unhandled property %s", qPrintable(key));
        }
    }

    void begin(QPainter &p, Canvas &c)
    {
        p.begin(&c.image);
        p.setRenderHint(QPainter::Antialiasing);
        p.setCompositionMode(c.state.composition);
        p.setOpacity(c.state.alpha);
        if (c.state.hasClip)
            p.setClipPath(c.state.clip);
    }

    static Qt::FillRule rule(const QJsonValue &v)
    {
        return v.toString() == u"evenodd" ? Qt::OddEvenFill : Qt::WindingFill;
    }

    void call(Canvas &c, const QJsonArray &op)
    {
        State &s = c.state;
        const QString name = op[2].toString();
        if (pathOp(c.path, s.ctm, op, 2))
            return;
        if (name == u"save") {
            c.stack.append(s);
        } else if (name == u"restore") {
            if (!c.stack.isEmpty())
                s = c.stack.takeLast();
        } else if (name == u"setTransform") {
            s.ctm = matrix(op[3]);
        } else if (name == u"beginPath") {
            c.path = CanvasPath();
        } else if (name == u"setLineDash") {
            s.dash.clear();
            const QJsonArray list = op[3].toArray();
            bool valid = true;
            for (const QJsonValue &d : list)
                valid = valid && d.toDouble() >= 0;
            if (valid) {
                for (const QJsonValue &d : list)
                    s.dash.append(d.toDouble());
                if (s.dash.size() % 2)
                    s.dash += s.dash; // an odd list repeats itself
            }
        } else if (name == u"createLinearGradient" || name == u"createRadialGradient") {
            pendingGradient = Gradient();
            pendingGradient.radial = name == u"createRadialGradient";
            for (int i = 0; i < op.size() - 3; ++i)
                pendingGradient.v[i] = op[3 + i].toDouble();
        } else if (name == u"fill") {
            QPainter p;
            begin(p, c);
            if (op[3].isObject()) { // fill(path2d, rule): the path is in user space
                QPainterPath path = paths[op[3].toObject()[u"path"].toInt()].path;
                path.setFillRule(rule(op[4]));
                p.setTransform(s.ctm);
                p.fillPath(path, s.fill);
            } else { // fill(rule): the path was transformed as it was built
                c.path.path.setFillRule(rule(op[3]));
                QBrush brush = s.fill;
                brush.setTransform(s.ctm);
                p.fillPath(c.path.path, brush);
            }
        } else if (name == u"stroke") {
            QPainter p;
            begin(p, c);
            QPen pen(s.stroke, s.lineWidth, Qt::SolidLine, s.cap, s.join);
            pen.setMiterLimit(s.miterLimit);
            qreal total = 0;
            for (qreal d : s.dash)
                total += d;
            if (total > 0) {
                // Qt measures dashes in units of the pen width.
                QList<qreal> pattern;
                // Qt drops a zero-length dash; Canvas still draws its caps.
                for (int i = 0; i < s.dash.size(); ++i)
                    pattern.append(i % 2 == 0 && s.dash[i] == 0 && s.cap != Qt::FlatCap ? 1e-4 : s.dash[i] / s.lineWidth);
                pen.setDashPattern(pattern);
                pen.setDashOffset(s.dashOffset / s.lineWidth);
            }
            p.setTransform(s.ctm);
            p.strokePath(paths[op[3].toObject()[u"path"].toInt()].forStroke(), pen);
        } else if (name == u"fillRect") {
            QPainter p;
            begin(p, c);
            p.setTransform(s.ctm);
            p.fillRect(QRectF(op[3].toDouble(), op[4].toDouble(), op[5].toDouble(), op[6].toDouble()), s.fill);
        } else if (name == u"clip") {
            QPainterPath path = s.ctm.map(paths[op[3].toObject()[u"path"].toInt()].path);
            path.setFillRule(rule(op[4]));
            s.clip = s.hasClip ? s.clip.intersected(path) : path;
            s.hasClip = true;
        } else if (name == u"drawImage") {
            const Canvas &source = canvases[op[3].toObject()[u"canvas"].toInt()];
            QPainter p;
            begin(p, c);
            p.setTransform(s.ctm);
            p.drawImage(QPointF(op[4].toDouble(), op[5].toDouble()), source.image);
        } else if (name == u"putImageData") {
            const QJsonArray image = op[3].toObject()[u"image"].toArray();
            const QByteArray data = QByteArray::fromBase64(image[2].toString().toLatin1());
            const QImage straight(reinterpret_cast<const uchar *>(data.constData()), image[0].toInt(), image[1].toInt(),
                                  image[0].toInt() * 4, QImage::Format_RGBA8888);
            QPainter p(&c.image); // ignores transform, clip, alpha and compositing
            p.setCompositionMode(QPainter::CompositionMode_Source);
            p.drawImage(QPoint(op[4].toInt(), op[5].toInt()), straight);
        } else {
            qFatal("unhandled call %s", qPrintable(name));
        }
    }
};

int replay(const QString &usvgJson, const QString &commandDir, const QString &outDir)
{
    const QJsonObject meta = readJson(usvgJson).object();
    QStringList names;
    for (const QJsonValue &v : meta[u"names"].toArray())
        names.append(v.toString());
    for (const QJsonValue &v : meta[u"extras"].toArray())
        names.append(v.toString());
    QDir().mkpath(outDir);

    Replayer replayer;
    qint64 drawNs = 0;
    for (const QString &name : std::as_const(names)) {
        const QJsonArray log = readJson(commandDir + u'/' + name + u".json").array();
        QElapsedTimer timer;
        timer.start();
        replayer.run(log);
        drawNs += timer.nsecsElapsed();
        const QImage &image = replayer.result;
        QFile out(outDir + u'/' + name + u".rgba");
        if (!out.open(QIODevice::WriteOnly))
            qFatal("cannot write %s", qPrintable(out.fileName()));
        const quint32 header[2] = {quint32(image.width()), quint32(image.height())};
        out.write(reinterpret_cast<const char *>(header), sizeof header);
        for (int y = 0; y < image.height(); ++y)
            out.write(reinterpret_cast<const char *>(image.constScanLine(y)), image.width() * 4);
    }
    printf("replayed %lld renders, %.1f ms in total (%.3f ms each, JSON parsing excluded)\n",
           qlonglong(names.size()), drawNs / 1e6, drawNs / 1e6 / names.size());
    return 0;
}

// ---------------------------------------------------------------- glyphs

struct Strategy
{
    const char *name;
    QFont::HintingPreference hinting;
    enum Bounds { FontMetrics, Outline, GlyphRun } bounds;
    bool fillOutline;
};

const Strategy strategies[] = {
    {"metrics-default", QFont::PreferDefaultHinting, Strategy::FontMetrics, false},
    {"outline-default", QFont::PreferDefaultHinting, Strategy::Outline, false},
    {"glyphrun-default", QFont::PreferDefaultHinting, Strategy::GlyphRun, false},
    {"outline-nohint", QFont::PreferNoHinting, Strategy::Outline, false},
    {"glyphrun-nohint", QFont::PreferNoHinting, Strategy::GlyphRun, false},
    {"outline-nohint-fill", QFont::PreferNoHinting, Strategy::Outline, true},
    {"glyphrun-vertical", QFont::PreferVerticalHinting, Strategy::GlyphRun, false},
    {"glyphrun-full", QFont::PreferFullHinting, Strategy::GlyphRun, false},
};

struct GlyphResult
{
    double measure[5]; // width, ascent, descent, left, right as TextMetrics reports them
    int width = 0, height = 0;
    QByteArray alpha;
    QString resolvedFamily;
};

QFont makeFont(QString family, int weight, QFont::HintingPreference hinting)
{
    family.remove(u'"');
    QFont font;
    font.setFamilies({family});
    font.setPixelSize(48);
    font.setWeight(QFont::Weight(weight));
    font.setHintingPreference(hinting);
    font.setStyleStrategy(QFont::StyleStrategy(QFont::PreferAntialias | QFont::NoSubpixelAntialias));
    return font;
}

// The first half of TinySDF.draw(): measure, place, rasterize, read the alpha channel.
GlyphResult drawGlyph(const QFont &font, const QString &text, const Strategy &strategy)
{
    constexpr int buffer = 6, size = 48 + buffer * 4, maxGlyphDim = size - buffer;
    GlyphResult r;

    QTextLayout layout(text, font);
    layout.beginLayout();
    QTextLine line = layout.createLine();
    layout.endLayout();
    const double advance = line.naturalTextWidth();
    const QList<QGlyphRun> runs = layout.glyphRuns();
    if (!runs.isEmpty())
        r.resolvedFamily = runs.first().rawFont().familyName();

    QPainterPath outline;
    outline.addText(QPointF(0, 0), font, text);

    QRectF ink;
    switch (strategy.bounds) {
    case Strategy::FontMetrics:
        ink = QFontMetricsF(font).tightBoundingRect(text);
        break;
    case Strategy::Outline:
        ink = outline.boundingRect();
        break;
    case Strategy::GlyphRun:
        for (const QGlyphRun &run : runs) {
            const QRawFont raw = run.rawFont();
            const auto indexes = run.glyphIndexes();
            const auto positions = run.positions();
            for (int i = 0; i < indexes.size(); ++i)
                ink |= raw.boundingRect(indexes[i]).translated(positions[i].x(), positions[i].y() - line.ascent());
        }
        break;
    }
    r.measure[0] = advance;
    r.measure[1] = -ink.top();
    r.measure[2] = ink.bottom();
    r.measure[3] = -ink.left();
    r.measure[4] = ink.right();

    const int glyphTop = int(std::ceil(r.measure[1]));
    const int glyphLeft = int(std::floor(-r.measure[3]));
    const int glyphWidth = qMax(0, qMin(maxGlyphDim, int(std::ceil(r.measure[4])) - glyphLeft));
    const int glyphHeight = qMax(0, qMin(maxGlyphDim, glyphTop + int(std::ceil(r.measure[2]))));
    r.width = glyphWidth;
    r.height = glyphHeight;
    if (glyphWidth == 0 || glyphHeight == 0)
        return r;

    QImage image(size, size, QImage::Format_ARGB32_Premultiplied);
    image.fill(Qt::transparent);
    {
        QPainter p(&image);
        p.setRenderHints(QPainter::Antialiasing | QPainter::TextAntialiasing);
        const QPointF origin(buffer - glyphLeft, buffer + glyphTop);
        if (strategy.fillOutline) {
            p.fillPath(outline.translated(origin), Qt::black);
        } else {
            p.setFont(font);
            p.setPen(Qt::black);
            p.drawText(origin, text);
        }
    }
    r.alpha.resize(glyphWidth * glyphHeight);
    for (int y = 0; y < glyphHeight; ++y) {
        const QRgb *row = reinterpret_cast<const QRgb *>(image.constScanLine(y + buffer));
        for (int x = 0; x < glyphWidth; ++x)
            r.alpha[y * glyphWidth + x] = char(qAlpha(row[x + buffer]));
    }
    return r;
}

struct GlyphRequest
{
    QString family, text;
    int weight;
};

QList<GlyphRequest> readRequests(const QString &path)
{
    QList<GlyphRequest> requests;
    for (const QJsonValue &v : readJson(path).array()) {
        const QJsonObject o = v.toObject();
        if (o.contains(u"char"))
            requests.append({o[u"fontFamily"].toString(), o[u"char"].toString(), o[u"fontWeight"].toString().toInt()});
    }
    return requests;
}

int glyphs(const QString &chromeJson, const QString &outJson)
{
    const QList<GlyphRequest> requests = readRequests(chromeJson);
    QJsonObject out;
    for (const Strategy &strategy : strategies) {
        QJsonArray list;
        QElapsedTimer timer;
        timer.start();
        QList<GlyphResult> results;
        for (const GlyphRequest &q : requests)
            results.append(drawGlyph(makeFont(q.family, q.weight, strategy.hinting), q.text, strategy));
        const double ms = timer.nsecsElapsed() / 1e6 / requests.size();
        for (const GlyphResult &r : std::as_const(results)) {
            QJsonObject o;
            o[u"measure"] = QJsonArray{r.measure[0], r.measure[1], r.measure[2], r.measure[3], r.measure[4]};
            o[u"size"] = QJsonArray{r.width, r.height};
            o[u"alpha"] = QString::fromLatin1(r.alpha.toBase64());
            o[u"family"] = r.resolvedFamily;
            list.append(o);
        }
        out[QLatin1String(strategy.name)] = list;
        printf("%-20s %.3f ms/glyph\n", strategy.name, ms);
    }
    QFile file(outJson);
    if (!file.open(QIODevice::WriteOnly))
        qFatal("cannot write %s", qPrintable(outJson));
    file.write(QJsonDocument(out).toJson(QJsonDocument::Compact));
    return 0;
}

// Draws every glyph on the calling thread and hashes the result.
QByteArray glyphDigest(const QList<GlyphRequest> &requests)
{
    QCryptographicHash hash(QCryptographicHash::Sha256);
    const Strategy &strategy = strategies[2];
    for (const GlyphRequest &q : requests) {
        const GlyphResult r = drawGlyph(makeFont(q.family, q.weight, strategy.hinting), q.text, strategy);
        hash.addData(QByteArrayView(reinterpret_cast<const char *>(r.measure), sizeof r.measure));
        hash.addData(r.alpha);
    }
    return hash.result().toHex();
}

int threads(const QString &chromeJson)
{
    const QList<GlyphRequest> requests = readRequests(chromeJson);
    const QByteArray expected = glyphDigest(requests);
    printf("main thread   %s\n", expected.constData());
    constexpr int count = 4;
    QByteArray digests[count];
    qint64 elapsed[count];
    QThread *workers[count];
    for (int i = 0; i < count; ++i) {
        workers[i] = QThread::create([&, i] {
            QElapsedTimer timer;
            timer.start();
            digests[i] = glyphDigest(requests);
            elapsed[i] = timer.elapsed();
        });
        workers[i]->start();
    }
    bool same = true;
    for (int i = 0; i < count; ++i) {
        workers[i]->wait();
        delete workers[i];
        printf("worker %d      %s  %lld ms\n", i, digests[i].constData(), qlonglong(elapsed[i]));
        same = same && digests[i] == expected;
    }
    printf("%s\n", same ? "all threads produced identical glyphs" : "MISMATCH between threads");
    return same ? 0 : 1;
}

} // namespace

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);
    const QStringList args = app.arguments();
    if (args.size() == 5 && args[1] == u"replay")
        return replay(args[2], args[3], args[4]);
    if (args.size() == 4 && args[1] == u"glyphs")
        return glyphs(args[2], args[3]);
    if (args.size() == 3 && args[1] == u"threads")
        return threads(args[2]);
    fprintf(stderr, "usage: canvas-lab replay USVG_JSON COMMAND_DIR OUT_DIR\n"
                    "       canvas-lab glyphs GLYPHS_CHROME_JSON OUT_JSON\n"
                    "       canvas-lab threads GLYPHS_CHROME_JSON\n");
    return 2;
}
