// The native half of Canvas 2D and ImageBitmap (js/29-canvas.js is the other
// half).  Written against ewgl::Engine only: these functions are called a few
// thousand times per session, not per frame.
//
// What differs from QPainter's defaults is listed in docs/research/canvas2d.md, 4.1.

#include "platform/qt/qtgraphics.h"
#include "platform/qt/qtcompat.h"

#include "host.h"

#include <QtCore/QBuffer>
#include <QtCore/QRegularExpression>
#include <QtCore/QThreadPool>
#include <QtGui/QColorSpace>
#include <QtGui/QFontMetricsF>
#include <QtGui/QImage>
#include <QtGui/QImageReader>
#include <QtGui/QImageWriter>
#include <QtGui/QPainter>
#include <QtGui/QPainterPath>
#include <QtGui/QRawFont>
#include <QtGui/QTextLayout>

#include <atomic>
#include <cmath>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <unordered_map>

namespace ewgl {

namespace {

// No canvas, image or read-back is larger than this many pixels (256 MB as RGBA).
constexpr qint64 maxPixels = qint64(1) << 26;
constexpr int maxSide = 32767; // QImage's own limit

bool sizeAllowed(double width, double height)
{
    return width >= 1 && height >= 1 && width <= maxSide && height <= maxSide && qint64(width) * qint64(height) <= maxPixels;
}

// ------------------------------------------------------------------ colours

// A CSS colour as Canvas accepts it: names, #hex, rgb(), rgba(), hsl(), hsla().
std::optional<QColor> parseColor(const QString &input)
{
    const QString s = input.trimmed().toLower();
    if (s.isEmpty())
        return std::nullopt;
    if (s == u"transparent")
        return QColor(0, 0, 0, 0);
    if (s == u"currentcolor")
        return QColor(Qt::black);
    if (s[0] == u'#') {
        const QStringView hex = QStringView(s).mid(1);
        for (const QChar c : hex) {
            if (!((c >= u'0' && c <= u'9') || (c >= u'a' && c <= u'f')))
                return std::nullopt;
        }
        auto digit = [&](int i) { return hex.mid(i, 1).toInt(nullptr, 16) * 17; };
        auto pair = [&](int i) { return hex.mid(i, 2).toInt(nullptr, 16); };
        switch (hex.size()) {
        case 3: return QColor(digit(0), digit(1), digit(2));
        case 4: return QColor(digit(0), digit(1), digit(2), digit(3));
        case 6: return QColor(pair(0), pair(2), pair(4));
        case 8: return QColor(pair(0), pair(2), pair(4), pair(6));
        default: return std::nullopt;
        }
    }
    const qsizetype open = s.indexOf(u'(');
    if (open > 0 && s.endsWith(u')')) {
        const QString name = s.left(open);
        QString body = s.mid(open + 1, s.size() - open - 2);
        body.replace(u',', u' ').replace(u'/', u' ');
        const QStringList parts = body.split(u' ', Qt::SkipEmptyParts);
        if (parts.size() != 3 && parts.size() != 4)
            return std::nullopt;
        bool ok = true;
        // A number, or a percentage of `whole`.
        auto value = [&](const QString &part, double whole) {
            bool good = false;
            double v;
            if (part.endsWith(u'%'))
                v = part.chopped(1).toDouble(&good) / 100 * whole;
            else
                v = part.toDouble(&good);
            ok = ok && good && std::isfinite(v);
            return v;
        };
        const double alpha = parts.size() == 4 ? std::clamp(value(parts[3], 1), 0.0, 1.0) : 1;
        QColor color;
        if (name == u"rgb" || name == u"rgba") {
            auto channel = [&](const QString &part) { return int(std::lround(std::clamp(value(part, 255), 0.0, 255.0))); };
            const int r = channel(parts[0]), g = channel(parts[1]), b = channel(parts[2]);
            color = QColor(r, g, b);
        } else if (name == u"hsl" || name == u"hsla") {
            QString hue = parts[0];
            if (hue.endsWith(u"deg"))
                hue.chop(3);
            double h = std::fmod(value(hue, 360), 360);
            if (h < 0)
                h += 360;
            if (!parts[1].endsWith(u'%') || !parts[2].endsWith(u'%'))
                return std::nullopt;
            const double sat = std::clamp(value(parts[1], 1), 0.0, 1.0), light = std::clamp(value(parts[2], 1), 0.0, 1.0);
            if (ok)
                color = QColor::fromHslF(float(h / 360), float(sat), float(light)).toRgb();
        } else {
            return std::nullopt;
        }
        if (!ok)
            return std::nullopt;
        color.setAlphaF(float(alpha));
        return color;
    }
    for (const QChar c : s) {
        if (c < u'a' || c > u'z')
            return std::nullopt;
    }
    if (!QColor::isValidColorName(s))
        return std::nullopt;
    return QColor::fromString(s);
}

// As the fillStyle getter reports a colour.
QString serializeColor(const QColor &color)
{
    if (color.alpha() == 255)
        return color.name(QColor::HexRgb);
    return QStringLiteral("rgba(%1, %2, %3, %4)").arg(color.red()).arg(color.green()).arg(color.blue()).arg(QString::number(color.alphaF(), 'g', 3));
}

// ---------------------------------------------------------------- gradients

struct Gradient {
    bool radial = false;
    qreal v[6] = {};
    QGradientStops stops;

    QBrush brush() const
    {
        QGradientStops sorted = stops;
        std::stable_sort(sorted.begin(), sorted.end(), [](const QGradientStop &a, const QGradientStop &b) { return a.first < b.first; });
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

struct Style {
    QColor color = Qt::black;
    std::shared_ptr<Gradient> gradient; // live: stops added later still count
    QBrush brush() const { return gradient ? gradient->brush() : QBrush(color); }
};

// -------------------------------------------------------------------- paths

// QPainterPath does not record whether a subpath was closed, and Qt's stroker
// joins the ends of any subpath that finishes exactly where it started.
// Canvas only joins after closePath(), so the end of such an open subpath is
// noted here and moved by a negligible amount before stroking.
struct CanvasPath {
    QPainterPath path;
    QList<int> openEnds; // element indexes
    QPointF start;
    int pendingEnd = -1;

    void noteEnd()
    {
        pendingEnd = path.currentPosition() == start ? path.elementCount() - 1 : -1;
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
        for (const int i : ends) {
            const QPainterPath::Element e = p.elementAt(i);
            p.setElementPositionAt(i, e.x + 1e-6, e.y);
        }
        return p;
    }
    void moveTo(const QPointF &point)
    {
        flush();
        path.moveTo(point);
        start = point;
    }
    // Canvas starts a subpath where Qt would draw from the origin.
    void ensureSubpath(const QPointF &point)
    {
        if (path.elementCount() == 0)
            moveTo(point);
    }
    // A subpath made elsewhere that continues the current one with a line, as arc() does.
    void connect(const QPainterPath &piece)
    {
        if (piece.elementCount() == 0)
            return;
        if (path.elementCount() == 0) {
            moveTo(piece.elementAt(0));
            path.connectPath(piece);
        } else {
            path.connectPath(piece);
        }
        noteEnd();
    }
    void add(const CanvasPath &other, const QTransform &transform)
    {
        flush();
        const int offset = path.elementCount();
        for (const int i : other.openEnds)
            openEnds.append(offset + i);
        if (other.pendingEnd >= 0)
            openEnds.append(offset + other.pendingEnd);
        path.addPath(transform.map(other.path));
    }
};

enum PathOp { OpMoveTo, OpLineTo, OpQuadTo, OpCubicTo, OpClose, OpRect, OpArc, OpEllipse };

// Applies one path call.  `t` maps the arguments to the path's coordinates:
// the context's transform for its current path, identity for a Path2D.
// False when the call must throw an IndexSizeError (a negative radius).
bool pathOp(CanvasPath &cp, const QTransform &t, int op, const double *a)
{
    auto finite = [&](int count) {
        for (int i = 0; i < count; ++i) {
            if (!std::isfinite(a[i]))
                return false;
        }
        return true;
    };
    auto point = [&](int i) { return t.map(QPointF(a[i], a[i + 1])); };
    switch (op) {
    case OpMoveTo:
        if (finite(2))
            cp.moveTo(point(0));
        break;
    case OpLineTo:
        if (!finite(2))
            break;
        if (cp.path.elementCount() == 0) {
            cp.moveTo(point(0));
        } else {
            cp.path.lineTo(point(0));
            cp.noteEnd();
        }
        break;
    case OpQuadTo:
        if (!finite(4))
            break;
        cp.ensureSubpath(point(0));
        cp.path.quadTo(point(0), point(2));
        cp.noteEnd();
        break;
    case OpCubicTo:
        if (!finite(6))
            break;
        cp.ensureSubpath(point(0));
        cp.path.cubicTo(point(0), point(2), point(4));
        cp.noteEnd();
        break;
    case OpClose:
        if (cp.path.elementCount() == 0)
            break;
        cp.pendingEnd = -1;
        cp.path.closeSubpath();
        break;
    case OpRect: {
        if (!finite(4))
            break;
        QPainterPath r;
        r.moveTo(a[0], a[1]);
        r.lineTo(a[0] + a[2], a[1]);
        r.lineTo(a[0] + a[2], a[1] + a[3]);
        r.lineTo(a[0], a[1] + a[3]);
        r.closeSubpath();
        cp.flush();
        cp.path.addPath(t.map(r));
        // The next call starts at the rectangle's first corner.
        cp.start = t.map(QPointF(a[0], a[1]));
        break;
    }
    case OpArc:
    case OpEllipse: {
        // arc(x, y, r, start, end, ccw); ellipse(x, y, rx, ry, rotation, start, end, ccw)
        double x, y, rx, ry, rotation, from, to;
        bool ccw;
        if (op == OpArc) {
            if (!finite(5))
                break;
            x = a[0]; y = a[1]; rx = ry = a[2]; rotation = 0; from = a[3]; to = a[4]; ccw = a[5] != 0;
        } else {
            if (!finite(7))
                break;
            x = a[0]; y = a[1]; rx = a[2]; ry = a[3]; rotation = a[4]; from = a[5]; to = a[6]; ccw = a[7] != 0;
        }
        if (rx < 0 || ry < 0)
            return false;
        const double turn = 2 * M_PI;
        double sweep;
        if (!ccw)
            sweep = to - from >= turn ? turn : std::fmod(std::fmod(to - from, turn) + turn, turn);
        else
            sweep = from - to >= turn ? -turn : -std::fmod(std::fmod(from - to, turn) + turn, turn);
        // Qt measures angles in degrees, counter-clockwise on a y axis that points up.
        QPainterPath arc;
        arc.moveTo(std::cos(from), std::sin(from));
        arc.arcTo(QRectF(-1, -1, 2, 2), -from * 180 / M_PI, -sweep * 180 / M_PI);
        QTransform place;
        place.translate(x, y);
        place.rotateRadians(rotation);
        place.scale(rx, ry);
        cp.connect((place * t).map(arc));
        break;
    }
    default:
        break;
    }
    return true;
}

// ------------------------------------------------------------------- canvas

struct State {
    QTransform ctm;
    Style fill, stroke;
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
    QFont font;
    int textAlign = 0;    // 0 start, 1 end, 2 left, 3 right, 4 center
    int textBaseline = 0; // 0 alphabetic, 1 top, 2 hanging, 3 middle, 4 ideographic, 5 bottom
    bool smoothing = true;
};

QFont makeFont(const QStringList &families, int pixelSize, int weight, bool italic)
{
    QFont font;
    font.setFamilies(families);
    font.setPixelSize(pixelSize);
    font.setWeight(QFont::Weight(weight));
    font.setItalic(italic);
    // What matched Chrome best (docs/research/canvas2d.md, 4.3).
    font.setHintingPreference(QFont::PreferDefaultHinting);
    font.setStyleStrategy(QFont::StyleStrategy(QFont::PreferAntialias | QFont::NoSubpixelAntialias));
    return font;
}

struct Canvas {
    QImage image; // Format_ARGB32_Premultiplied; null when the canvas has no pixels
    State state;
    QList<State> stack;
    CanvasPath path; // device coordinates, as Canvas keeps the current path

    void reset(int width, int height)
    {
        image = QImage();
        if (sizeAllowed(width, height)) {
            image = QImage(width, height, QImage::Format_ARGB32_Premultiplied);
            image.fill(Qt::transparent);
        }
        state = State();
        state.font = makeFont({QStringLiteral("sans-serif")}, 10, 400, false);
        stack.clear();
        path = CanvasPath();
    }
};

// A painter on the canvas with the context's state applied.
class Paint {
public:
    explicit Paint(Canvas &c, bool withTransform = true)
    {
        if (c.image.isNull() || !p.begin(&c.image))
            return;
        ok = true;
        p.setRenderHint(QPainter::Antialiasing);
        p.setRenderHint(QPainter::SmoothPixmapTransform, c.state.smoothing);
        p.setCompositionMode(c.state.composition);
        p.setOpacity(c.state.alpha);
        if (c.state.hasClip)
            p.setClipPath(c.state.clip);
        if (withTransform)
            p.setTransform(c.state.ctm);
    }
    QPainter p;
    bool ok = false;
};

QPen penOf(const State &s)
{
    QPen pen(s.stroke.brush(), s.lineWidth, Qt::SolidLine, s.cap, s.join);
    pen.setMiterLimit(s.miterLimit);
    qreal total = 0;
    for (const qreal d : s.dash)
        total += d;
    if (total > 0) {
        // Qt measures dashes in units of the pen width, and drops a
        // zero-length dash where Canvas still draws its caps.
        QList<qreal> pattern;
        for (int i = 0; i < s.dash.size(); ++i)
            pattern.append(i % 2 == 0 && s.dash[i] == 0 && s.cap != Qt::FlatCap ? 1e-4 : s.dash[i] / s.lineWidth);
        pen.setDashPattern(pattern);
        pen.setDashOffset(s.dashOffset / s.lineWidth);
    }
    return pen;
}

const struct {
    const char *name;
    QPainter::CompositionMode mode;
} compositions[] = {
    {"source-over", QPainter::CompositionMode_SourceOver}, {"source-in", QPainter::CompositionMode_SourceIn},
    {"source-out", QPainter::CompositionMode_SourceOut}, {"source-atop", QPainter::CompositionMode_SourceAtop},
    {"destination-over", QPainter::CompositionMode_DestinationOver}, {"destination-in", QPainter::CompositionMode_DestinationIn},
    {"destination-out", QPainter::CompositionMode_DestinationOut}, {"destination-atop", QPainter::CompositionMode_DestinationAtop},
    {"lighter", QPainter::CompositionMode_Plus}, {"copy", QPainter::CompositionMode_Source}, {"xor", QPainter::CompositionMode_Xor},
    {"multiply", QPainter::CompositionMode_Multiply}, {"screen", QPainter::CompositionMode_Screen},
    {"overlay", QPainter::CompositionMode_Overlay}, {"darken", QPainter::CompositionMode_Darken},
    {"lighten", QPainter::CompositionMode_Lighten}, {"color-dodge", QPainter::CompositionMode_ColorDodge},
    {"color-burn", QPainter::CompositionMode_ColorBurn}, {"hard-light", QPainter::CompositionMode_HardLight},
    {"soft-light", QPainter::CompositionMode_SoftLight}, {"difference", QPainter::CompositionMode_Difference},
    {"exclusion", QPainter::CompositionMode_Exclusion},
};

// --------------------------------------------------------------------- text

// The CSS `font` shorthand: [style] [variant] [weight] [stretch] size[/line-height] family[, family]...
// The canonical form is what the getter returns.
bool parseFont(const QString &text, QFont *font, QString *canonical)
{
    static const QRegularExpression sizePattern(QStringLiteral("^(\\d*\\.?\\d+)(px|pt|pc|in|cm|mm|q|em|rem|%)(/\\S+)?$"));
    static const QRegularExpression space(QStringLiteral("\\s+"));
    const QString trimmed = text.trimmed();
    qsizetype at = 0;
    int weight = 400;
    bool italic = false;
    QString style;
    double pixels = 0;
    while (true) {
        if (at >= trimmed.size())
            return false;
        const QRegularExpressionMatch gap = space.match(trimmed, at);
        const qsizetype end = gap.hasMatch() ? gap.capturedStart() : trimmed.size();
        const QString token = trimmed.mid(at, end - at).toLower();
        at = gap.hasMatch() ? gap.capturedEnd() : trimmed.size();
        const QRegularExpressionMatch size = sizePattern.match(token);
        if (size.hasMatch()) {
            static const struct { const char *unit; double scale; } units[] = {{"px", 1}, {"pt", 4.0 / 3}, {"pc", 16}, {"in", 96},
                {"cm", 96 / 2.54}, {"mm", 96 / 25.4}, {"q", 96 / 101.6}, {"em", 16}, {"rem", 16}, {"%", 0.16}};
            for (const auto &unit : units) {
                if (size.captured(2) == QLatin1String(unit.unit))
                    pixels = size.captured(1).toDouble() * unit.scale;
            }
            break;
        }
        bool number = false;
        const int value = token.toInt(&number);
        if (token == u"normal" || token == u"small-caps" || token.endsWith(u"condensed") || token.endsWith(u"expanded")) {
            // nothing: the default, or not supported
        } else if (token == u"italic" || token == u"oblique") {
            italic = true;
            style = token;
        } else if (token == u"bold") {
            weight = 700;
        } else if (token == u"bolder") {
            weight = 700;
        } else if (token == u"lighter") {
            weight = 300;
        } else if (number && value >= 1 && value <= 1000) {
            weight = value;
        } else {
            return false;
        }
    }
    QStringList families, shown;
    for (const QString &part : trimmed.mid(at).split(u',')) {
        QString family = part.trimmed();
        if (family.isEmpty())
            return false;
        shown.append(family);
        if (family.size() >= 2 && (family[0] == u'"' || family[0] == u'\'') && family.back() == family[0])
            family = family.mid(1, family.size() - 2);
        families.append(family);
    }
    if (families.isEmpty() || !(pixels > 0) || pixels > 10000)
        return false;
    // QFont takes whole pixels.
    const int pixelSize = std::max(1, int(std::lround(pixels)));
    *font = makeFont(families, pixelSize, weight, italic);
    QStringList out;
    if (!style.isEmpty())
        out.append(style);
    if (weight != 400)
        out.append(weight == 700 ? QStringLiteral("bold") : QString::number(weight));
    out.append(QString::number(pixels, 'g', 6) + QStringLiteral("px"));
    out.append(shown.join(QStringLiteral(", ")));
    *canonical = out.join(u' ');
    return true;
}

struct TextMetrics {
    double width = 0;
    double left = 0, right = 0, ascent = 0, descent = 0; // of the ink, from the origin at the baseline
    double fontAscent = 0, fontDescent = 0;
};

// Canvas draws one line and treats every kind of white space as a space.
QString singleLine(QString text)
{
    for (QChar &c : text) {
        if (c == u'\t' || c == u'\n' || c == u'\f' || c == u'\r' || c == u'\v')
            c = u' ';
    }
    return text;
}

TextMetrics measure(const QFont &font, const QString &text)
{
    TextMetrics m;
    QTextLayout layout(text, font);
    layout.beginLayout();
    QTextLine line = layout.createLine();
    layout.endLayout();
    const QFontMetricsF metrics(font);
    m.fontAscent = metrics.ascent();
    m.fontDescent = metrics.descent();
    if (!line.isValid())
        return m;
    m.width = line.naturalTextWidth();
    // The extent of the rasterised glyphs, which is what Chrome reports (whole pixels).
    QRectF ink;
    const QList<QGlyphRun> runs = layout.glyphRuns();
    for (const QGlyphRun &run : runs) {
        const QRawFont raw = run.rawFont();
        const auto indexes = run.glyphIndexes();
        const auto positions = run.positions();
        for (int i = 0; i < indexes.size(); ++i)
            ink |= raw.boundingRect(indexes[i]).translated(positions[i].x(), positions[i].y() - line.ascent());
    }
    m.left = -ink.left();
    m.right = ink.right();
    m.ascent = -ink.top();
    m.descent = ink.bottom();
    return m;
}

// ------------------------------------------------------------------- images

// A decoded image.  Never changes once made, so that clones in other
// threads can share it.
struct Bitmap {
    QImage image; // Format_RGBA8888, not premultiplied
    // createImageBitmap's premultiplyAlpha was "none": a texture gets the
    // pixels as they are stored; otherwise it gets them premultiplied.
    // Set once, right after the bitmap is made; clones in other threads read it.
    std::atomic<bool> straightAlpha{false};
};

size_t bytesOf(const QImage &image)
{
    return size_t(image.sizeInBytes());
}

// Only the formats a map uses; the format is taken from the data, not from
// what the page says, and no other Qt image plugin is reachable.
QByteArray sniffFormat(const QByteArray &data)
{
    if (data.startsWith("\x89PNG\r\n\x1a\n"))
        return "png";
    if (data.startsWith("\xff\xd8\xff"))
        return "jpeg";
    if (data.startsWith("GIF87a") || data.startsWith("GIF89a"))
        return "gif";
    if (data.size() >= 12 && data.startsWith("RIFF") && data.mid(8, 4) == "WEBP")
        return "webp";
    return {};
}

QImage decodeImage(const QByteArray &data, QString *error)
{
    const QByteArray format = sniffFormat(data);
    if (format.isEmpty()) {
        *error = QStringLiteral("The image is not PNG, JPEG, WebP or GIF.");
        return {};
    }
    QBuffer buffer;
    buffer.setData(data);
    buffer.open(QIODevice::ReadOnly);
    QImageReader reader(&buffer, format);
    reader.setAutoTransform(true);
    const QSize size = reader.size();
    if (size.isValid() && !sizeAllowed(size.width(), size.height())) {
        *error = QStringLiteral("The image is too large.");
        return {};
    }
    QImage image = reader.read();
    if (image.isNull()) {
        *error = reader.errorString();
        return {};
    }
    if (!sizeAllowed(image.width(), image.height())) {
        *error = QStringLiteral("The image is too large.");
        return {};
    }
    // Browsers show images in sRGB.
    if (image.colorSpace().isValid() && image.colorSpace() != QColorSpace(QColorSpace::SRgb))
        image.convertToColorSpace(QColorSpace(QColorSpace::SRgb));
    return image.convertToFormat(QImage::Format_RGBA8888);
}

const NativeType canvasType{"Canvas"};
const NativeType pathType{"Path2D"};
const NativeType gradientType{"CanvasGradient"};
const NativeType bitmapType{"ImageBitmap", true};

// What one Host owns.
struct Module {
    explicit Module(Host &host) : host(host) {}
    Host &host;
    std::shared_ptr<bool> alive = std::make_shared<bool>(true);
    // Decoding runs on the thread pool; its callbacks stay here, on the Host's thread.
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
int toInt(const Value &value)
{
    const double number = value.toNumber();
    if (!(number == number))
        return 0;
    return int(std::clamp(number, -1073741824.0, 1073741824.0));
}

QString text(const Value &value)
{
    return QString::fromStdString(value.toString());
}

Value string(Engine &engine, const QString &value)
{
    return engine.string(value.toStdString());
}

Canvas *canvasOf(CallInfo &call, size_t index = 0)
{
    const std::shared_ptr<Canvas> canvas = call.arg(index).native<Canvas>(canvasType);
    if (!canvas)
        call.throwTypeError("Illegal invocation");
    return canvas.get(); // the argument keeps it alive for the call
}

// An ArrayBuffer over the pixels of `image`, which it keeps alive.
Value pixelBuffer(Engine &engine, const QImage &image)
{
    auto *held = new QImage(image);
    return engine.arrayBuffer(const_cast<uchar *>(held->constBits()), size_t(held->sizeInBytes()), [held] { delete held; });
}

// The rectangle (x, y, w, h) at arguments `from`.., or the whole image when they are missing.
QRect rectAt(CallInfo &call, size_t from, const QSize &whole)
{
    if (call.arg(from).isUndefined())
        return QRect(QPoint(0, 0), whole);
    return QRect(toInt(call.arg(from)), toInt(call.arg(from + 1)), toInt(call.arg(from + 2)),
                 toInt(call.arg(from + 3)));
}

Value newBitmap(Engine &engine, QImage image)
{
    auto bitmap = std::make_shared<Bitmap>();
    bitmap->image = std::move(image);
    const size_t bytes = bytesOf(bitmap->image);
    return engine.wrap(std::move(bitmap), bitmapType, bytes);
}

// A part of an image; what lies outside is transparent.  Null when the part is too large.
QImage cropped(const QImage &image, const QRect &rect, bool flipY)
{
    if (!sizeAllowed(rect.width(), rect.height()))
        return {};
    QImage out = rect == image.rect() ? image : image.copy(rect);
    return flipY ? ewgl::flippedVertically(out) : out;
}

} // namespace

void QtGraphics::install(Host &host)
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
        auto canvas = std::make_shared<Canvas>();
        canvas->reset(toInt(call.arg(0)), toInt(call.arg(1)));
        const size_t bytes = bytesOf(canvas->image);
        return call.engine.wrap(std::move(canvas), canvasType, bytes);
    });
    // resize(canvas, width, height): new pixels and the default state, as assigning canvas.width does.
    def("resize", [](CallInfo &call) {
        if (Canvas *c = canvasOf(call))
            c->reset(toInt(call.arg(1)), toInt(call.arg(2)));
        return Value();
    });
    def("save", [](CallInfo &call) {
        if (Canvas *c = canvasOf(call))
            c->stack.append(c->state);
        return Value();
    });
    def("restore", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (c && !c->stack.isEmpty())
            c->state = c->stack.takeLast();
        return Value();
    });
    // setTransform(canvas, a, b, c, d, e, f)
    def("setTransform", [](CallInfo &call) {
        if (Canvas *c = canvasOf(call)) {
            c->state.ctm = QTransform(call.arg(1).toNumber(), call.arg(2).toNumber(), call.arg(3).toNumber(), call.arg(4).toNumber(),
                                      call.arg(5).toNumber(), call.arg(6).toNumber());
        }
        return Value();
    });
    // set(canvas, name, value) -> the value as the getter reports it, or undefined when the value is not accepted
    def("set", [](CallInfo &call) -> Value {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        State &s = c->state;
        Engine &engine = call.engine;
        const std::string key = call.arg(1).toString();
        const Value value = call.arg(2);
        auto positive = [&](qreal *target) -> Value {
            const double v = value.toNumber();
            if (!std::isfinite(v) || v <= 0)
                return Value();
            *target = v;
            return engine.number(v);
        };
        if (key == "fillStyle" || key == "strokeStyle") {
            Style &style = key == "fillStyle" ? s.fill : s.stroke;
            if (auto gradient = value.native<Gradient>(gradientType)) {
                style.gradient = std::move(gradient);
                return value;
            }
            if (!value.isString())
                return Value();
            const std::optional<QColor> color = parseColor(text(value));
            if (!color)
                return Value();
            style.gradient.reset();
            style.color = *color;
            return string(engine, serializeColor(*color));
        }
        if (key == "globalAlpha") {
            const double v = value.toNumber();
            if (!(v >= 0 && v <= 1))
                return Value();
            s.alpha = v;
            return engine.number(v);
        }
        if (key == "lineWidth")
            return positive(&s.lineWidth);
        if (key == "miterLimit")
            return positive(&s.miterLimit);
        if (key == "lineDashOffset") {
            const double v = value.toNumber();
            if (!std::isfinite(v))
                return Value();
            s.dashOffset = v;
            return engine.number(v);
        }
        if (key == "lineDash") {
            QList<qreal> dash;
            const int length = int(value.get("length").toNumber());
            for (int i = 0; i < length; ++i) {
                const double v = value.get(std::to_string(i)).toNumber();
                if (!std::isfinite(v) || v < 0)
                    return Value();
                dash.append(v);
            }
            if (dash.size() % 2)
                dash += dash; // an odd list repeats itself
            s.dash = dash;
            return engine.boolean(true);
        }
        const std::string name = value.toString();
        if (key == "lineCap") {
            if (name != "butt" && name != "round" && name != "square")
                return Value();
            s.cap = name == "round" ? Qt::RoundCap : name == "square" ? Qt::SquareCap : Qt::FlatCap;
            return value;
        }
        if (key == "lineJoin") {
            if (name != "miter" && name != "round" && name != "bevel")
                return Value();
            // Canvas and SVG define the miter limit the same way; Qt::MiterJoin does not.
            s.join = name == "round" ? Qt::RoundJoin : name == "bevel" ? Qt::BevelJoin : Qt::SvgMiterJoin;
            return value;
        }
        if (key == "globalCompositeOperation") {
            for (const auto &entry : compositions) {
                if (name == entry.name) {
                    s.composition = entry.mode;
                    return value;
                }
            }
            return Value();
        }
        if (key == "font") {
            QString canonical;
            if (!parseFont(text(value), &s.font, &canonical))
                return Value();
            return string(engine, canonical);
        }
        if (key == "textAlign") {
            static const char *const names[] = {"start", "end", "left", "right", "center"};
            for (int i = 0; i < 5; ++i) {
                if (name == names[i]) {
                    s.textAlign = i;
                    return value;
                }
            }
            return Value();
        }
        if (key == "textBaseline") {
            static const char *const names[] = {"alphabetic", "top", "hanging", "middle", "ideographic", "bottom"};
            for (int i = 0; i < 6; ++i) {
                if (name == names[i]) {
                    s.textBaseline = i;
                    return value;
                }
            }
            return Value();
        }
        if (key == "imageSmoothingEnabled") {
            s.smoothing = value.toBoolean();
            return engine.boolean(s.smoothing);
        }
        return Value();
    });

    // ---- paths

    // newPath(other?) -> a Path2D, empty or a copy
    def("newPath", [](CallInfo &call) {
        auto path = std::make_shared<CanvasPath>();
        if (const auto other = call.arg(0).native<CanvasPath>(pathType))
            *path = *other;
        return call.engine.wrap(std::move(path), pathType);
    });
    // path(target, op, a0..a7): one path call on a context's current path or on a Path2D.
    // False for a negative radius.
    def("path", [](CallInfo &call) {
        double a[8] = {};
        for (size_t i = 0; i < 8 && i + 2 < call.args.size(); ++i)
            a[i] = call.args[i + 2].toNumber();
        const int op = toInt(call.arg(1));
        bool ok = true;
        if (const auto path = call.arg(0).native<CanvasPath>(pathType))
            ok = pathOp(*path, QTransform(), op, a);
        else if (Canvas *c = canvasOf(call))
            ok = pathOp(c->path, c->state.ctm, op, a);
        return call.engine.boolean(ok);
    });
    // addPath(path, other, a, b, c, d, e, f)
    def("addPath", [](CallInfo &call) {
        const auto path = call.arg(0).native<CanvasPath>(pathType);
        const auto other = call.arg(1).native<CanvasPath>(pathType);
        if (!path || !other) {
            call.throwTypeError("Failed to execute 'addPath' on 'Path2D': parameter 1 is not of type 'Path2D'.");
            return Value();
        }
        const QTransform transform(call.arg(2).toNumber(), call.arg(3).toNumber(), call.arg(4).toNumber(), call.arg(5).toNumber(),
                                   call.arg(6).toNumber(), call.arg(7).toNumber());
        const CanvasPath copy = *other; // `other` may be `path`
        path->add(copy, transform);
        return Value();
    });
    def("beginPath", [](CallInfo &call) {
        if (Canvas *c = canvasOf(call))
            c->path = CanvasPath();
        return Value();
    });

    // ---- drawing

    // fill(canvas, path or null, evenOdd)
    def("fill", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const Qt::FillRule rule = call.arg(2).toBoolean() ? Qt::OddEvenFill : Qt::WindingFill;
        if (const auto given = call.arg(1).native<CanvasPath>(pathType)) {
            // A Path2D is in user space.
            Paint paint(*c);
            if (paint.ok) {
                QPainterPath path = given->path;
                path.setFillRule(rule);
                paint.p.fillPath(path, c->state.fill.brush());
            }
        } else {
            // The current path was transformed as it was built; the transform now applies to the paint only.
            Paint paint(*c, false);
            if (paint.ok) {
                c->path.path.setFillRule(rule);
                QBrush brush = c->state.fill.brush();
                brush.setTransform(c->state.ctm);
                paint.p.fillPath(c->path.path, brush);
            }
        }
        return Value();
    });
    // stroke(canvas, path or null)
    def("stroke", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        QPainterPath path;
        if (const auto given = call.arg(1).native<CanvasPath>(pathType)) {
            path = given->forStroke();
        } else {
            // The pen is in user space, the current path in device space.
            bool invertible = false;
            const QTransform back = c->state.ctm.inverted(&invertible);
            if (!invertible)
                return Value();
            path = back.map(c->path.forStroke());
        }
        Paint paint(*c);
        if (paint.ok)
            paint.p.strokePath(path, penOf(c->state));
        return Value();
    });
    // clip(canvas, path or null, evenOdd)
    def("clip", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        State &s = c->state;
        const auto given = call.arg(1).native<CanvasPath>(pathType);
        QPainterPath path = given ? s.ctm.map(given->path) : c->path.path;
        path.setFillRule(call.arg(2).toBoolean() ? Qt::OddEvenFill : Qt::WindingFill);
        s.clip = s.hasClip ? s.clip.intersected(path) : path;
        s.hasClip = true;
        return Value();
    });
    // rect(canvas, mode, x, y, w, h): mode 0 fillRect, 1 strokeRect, 2 clearRect
    def("rect", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const double x = call.arg(2).toNumber(), y = call.arg(3).toNumber(), w = call.arg(4).toNumber(), h = call.arg(5).toNumber();
        if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(w) || !std::isfinite(h))
            return Value();
        const QRectF rect = QRectF(x, y, w, h).normalized();
        Paint paint(*c);
        if (!paint.ok)
            return Value();
        switch (toInt(call.arg(1))) {
        case 0:
            paint.p.fillRect(rect, c->state.fill.brush());
            break;
        case 1: {
            QPainterPath path;
            path.addRect(rect);
            paint.p.strokePath(path, penOf(c->state));
            break;
        }
        default:
            paint.p.setCompositionMode(QPainter::CompositionMode_Clear);
            paint.p.setOpacity(1);
            paint.p.fillRect(rect, Qt::black);
            break;
        }
        return Value();
    });
    // drawImage(canvas, source, sx, sy, sw, sh, dx, dy, dw, dh): the source is a canvas or a bitmap.
    def("drawImage", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        QImage source;
        if (const auto bitmap = call.arg(1).native<Bitmap>(bitmapType))
            source = bitmap->image;
        else if (const auto canvas = call.arg(1).native<Canvas>(canvasType))
            source = canvas->image; // shares the pixels; painting on `c` detaches when it is the same canvas
        if (source.isNull())
            return Value();
        double v[8];
        for (int i = 0; i < 8; ++i) {
            v[i] = call.arg(size_t(i) + 2).toNumber();
            if (!std::isfinite(v[i]))
                return Value();
        }
        // Only the part of the source rectangle that lies in the image is drawn,
        // to the matching part of the destination.
        const QRectF from = QRectF(v[0], v[1], v[2], v[3]).normalized(), to = QRectF(v[4], v[5], v[6], v[7]).normalized();
        const QRectF part = from & QRectF(source.rect());
        if (from.isEmpty() || part.isEmpty())
            return Value();
        const double sx = to.width() / from.width(), sy = to.height() / from.height();
        const QRectF target(to.x() + (part.x() - from.x()) * sx, to.y() + (part.y() - from.y()) * sy, part.width() * sx, part.height() * sy);
        Paint paint(*c);
        if (paint.ok)
            paint.p.drawImage(target, source, part);
        return Value();
    });
    // getImageData(canvas, x, y, w, h) -> ArrayBuffer of RGBA, not premultiplied; transparent outside the canvas
    def("getImageData", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const QRect rect = rectAt(call, 1, c->image.size());
        if (!sizeAllowed(rect.width(), rect.height())) {
            call.throwRangeError("Failed to execute 'getImageData': the size is out of range.");
            return Value();
        }
        QImage part;
        if (c->image.isNull()) {
            part = QImage(rect.size(), QImage::Format_RGBA8888);
            part.fill(Qt::transparent);
        } else {
            part = c->image.copy(rect).convertToFormat(QImage::Format_RGBA8888);
        }
        return pixelBuffer(call.engine, part);
    });
    // putImageData(canvas, bytes, width, height, dx, dy, dirtyX, dirtyY, dirtyWidth, dirtyHeight)
    def("putImageData", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c || c->image.isNull())
            return Value();
        const std::span<const uint8_t> bytes = call.arg(1).bytes();
        const int width = toInt(call.arg(2)), height = toInt(call.arg(3));
        if (!sizeAllowed(width, height) || bytes.size() < size_t(width) * size_t(height) * 4) {
            call.throwTypeError("Failed to execute 'putImageData': the image data is detached or too small.");
            return Value();
        }
        const QImage straight(bytes.data(), width, height, width * 4, QImage::Format_RGBA8888);
        const QRect dirty = rectAt(call, 6, straight.size()).normalized().intersected(straight.rect());
        // Ignores the transform, the clip, the alpha and the compositing.
        QPainter p(&c->image);
        p.setCompositionMode(QPainter::CompositionMode_Source);
        p.drawImage(QPoint(toInt(call.arg(4)) + dirty.x(), toInt(call.arg(5)) + dirty.y()), straight, dirty);
        return Value();
    });

    // ---- text

    // measureText(canvas, text) -> {width, left, right, ascent, descent, fontAscent, fontDescent}
    def("measureText", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const TextMetrics metrics = measure(c->state.font, singleLine(text(call.arg(1))));
        Engine &engine = call.engine;
        const Value out = engine.object();
        out.set("width", engine.number(metrics.width));
        out.set("left", engine.number(metrics.left));
        out.set("right", engine.number(metrics.right));
        out.set("ascent", engine.number(metrics.ascent));
        out.set("descent", engine.number(metrics.descent));
        out.set("fontAscent", engine.number(metrics.fontAscent));
        out.set("fontDescent", engine.number(metrics.fontDescent));
        return out;
    });
    // text(canvas, stroke, text, x, y, maxWidth?)
    def("text", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c)
            return Value();
        const State &s = c->state;
        const QString line = singleLine(text(call.arg(2)));
        double x = call.arg(3).toNumber(), y = call.arg(4).toNumber();
        if (!std::isfinite(x) || !std::isfinite(y) || line.isEmpty())
            return Value();
        const TextMetrics metrics = measure(s.font, line);
        double squeeze = 1;
        if (!call.arg(5).isUndefined()) {
            const double maxWidth = call.arg(5).toNumber();
            if (!(maxWidth > 0))
                return Value();
            if (metrics.width > maxWidth)
                squeeze = maxWidth / metrics.width;
        }
        const double width = metrics.width * squeeze;
        // Text runs left to right: "start" is left.
        if (s.textAlign == 1 || s.textAlign == 3)
            x -= width;
        else if (s.textAlign == 4)
            x -= width / 2;
        switch (s.textBaseline) {
        case 1: y += metrics.fontAscent; break;
        case 2: y += metrics.fontAscent * 0.8; break;
        case 3: y += (metrics.fontAscent - metrics.fontDescent) / 2; break;
        case 4:
        case 5: y -= metrics.fontDescent; break;
        default: break;
        }
        Paint paint(*c);
        if (!paint.ok)
            return Value();
        QPainter &p = paint.p;
        p.setRenderHint(QPainter::TextAntialiasing);
        p.translate(x, y);
        p.scale(squeeze, 1);
        if (call.arg(1).toBoolean()) {
            QPainterPath outline;
            outline.addText(QPointF(0, 0), s.font, line);
            p.strokePath(outline, penOf(s));
        } else {
            p.setFont(s.font);
            p.setPen(QPen(s.fill.brush(), 0));
            p.drawText(QPointF(0, 0), line);
        }
        return Value();
    });

    // ---- gradients

    // gradient(radial, v0..v5) -> a CanvasGradient
    def("gradient", [](CallInfo &call) {
        auto gradient = std::make_shared<Gradient>();
        gradient->radial = call.arg(0).toBoolean();
        for (size_t i = 0; i < 6; ++i)
            gradient->v[i] = call.arg(i + 1).isUndefined() ? 0 : call.arg(i + 1).toNumber();
        return call.engine.wrap(std::move(gradient), gradientType);
    });
    // addColorStop(gradient, offset, color) -> false when the colour cannot be parsed
    def("addColorStop", [](CallInfo &call) {
        const auto gradient = call.arg(0).native<Gradient>(gradientType);
        const std::optional<QColor> color = parseColor(text(call.arg(2)));
        if (!gradient || !color)
            return call.engine.boolean(false);
        gradient->stops.append({call.arg(1).toNumber(), *color});
        return call.engine.boolean(true);
    });

    // ---- images

    // decode(bytes, callback): callback(error) or callback(null, bitmap), in a later task.
    // The image is decoded on another thread.
    def("decode", [m](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        const QByteArray data(reinterpret_cast<const char *>(bytes.data()), qsizetype(bytes.size()));
        const uint32_t id = ++m->nextId;
        m->callbacks[id] = call.arg(1);
        {
            std::lock_guard lock(m->pending->mutex);
            ++m->pending->count;
        }
        EventLoop *loop = &m->host.loop();
        // The task must not hold `m`: its last reference would then go away on the wrong thread.
        Module *module = m.get();
        QThreadPool::globalInstance()->start([data, id, loop, module, alive = m->alive, pending = m->pending] {
            QString error;
            const QImage image = decodeImage(data, &error);
            // Posted before the count drops, so the loop still exists (the cleanup waits for the count).
            loop->postFromAnyThread([image, error, id, module, alive] {
                if (!*alive)
                    return;
                const auto it = module->callbacks.find(id);
                if (it == module->callbacks.end())
                    return;
                const Value callback = it->second;
                module->callbacks.erase(it);
                Engine &engine = module->host.engine();
                if (image.isNull()) {
                    const Value args[] = {engine.string(error.toStdString())};
                    module->host.callback(callback, {}, args);
                } else {
                    const Value args[] = {engine.null(), newBitmap(engine, image)};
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
        const auto bitmap = call.arg(0).native<Bitmap>(bitmapType);
        if (!bitmap)
            return call.engine.null();
        const Value out = call.engine.object();
        out.set("width", call.engine.number(bitmap->image.width()));
        out.set("height", call.engine.number(bitmap->image.height()));
        out.set("straightAlpha", call.engine.boolean(bitmap->straightAlpha.load()));
        return out;
    });
    // bitmapSetStraightAlpha(bitmap, straight): createImageBitmap's premultiplyAlpha, right after the bitmap is made
    def("bitmapSetStraightAlpha", [](CallInfo &call) {
        if (const auto bitmap = call.arg(0).native<Bitmap>(bitmapType))
            bitmap->straightAlpha.store(call.arg(1).toBoolean());
        return Value();
    });
    // bitmapFromPixels(bytes, width, height, flipY, sx?, sy?, sw?, sh?): from RGBA that is not premultiplied
    def("bitmapFromPixels", [](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        const int width = toInt(call.arg(1)), height = toInt(call.arg(2));
        if (!sizeAllowed(width, height) || bytes.size() < size_t(width) * size_t(height) * 4)
            return call.engine.null();
        const QImage view(bytes.data(), width, height, width * 4, QImage::Format_RGBA8888);
        const QImage image = cropped(view.copy(), rectAt(call, 4, view.size()), call.arg(3).toBoolean());
        return image.isNull() ? call.engine.null() : newBitmap(call.engine, image);
    });
    // bitmapFromCanvas(canvas, flipY, sx?, sy?, sw?, sh?)
    def("bitmapFromCanvas", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c || c->image.isNull())
            return call.engine.null();
        const QImage image = cropped(c->image, rectAt(call, 2, c->image.size()), call.arg(1).toBoolean());
        return image.isNull() ? call.engine.null() : newBitmap(call.engine, image.convertToFormat(QImage::Format_RGBA8888));
    });
    // bitmapCrop(bitmap, flipY, sx?, sy?, sw?, sh?)
    def("bitmapCrop", [](CallInfo &call) {
        const auto bitmap = call.arg(0).native<Bitmap>(bitmapType);
        if (!bitmap)
            return call.engine.null();
        const QImage image = cropped(bitmap->image, rectAt(call, 2, bitmap->image.size()), call.arg(1).toBoolean());
        return image.isNull() ? call.engine.null() : newBitmap(call.engine, image);
    });
    // bitmapPixels(bitmap) -> ArrayBuffer of RGBA, not premultiplied.  It shares the bitmap's memory: read only.
    def("bitmapPixels", [](CallInfo &call) {
        const auto bitmap = call.arg(0).native<Bitmap>(bitmapType);
        return bitmap ? pixelBuffer(call.engine, bitmap->image) : call.engine.null();
    });
    // canvasPixels(canvas) -> ArrayBuffer of premultiplied RGBA, a copy
    def("canvasPixels", [](CallInfo &call) {
        Canvas *c = canvasOf(call);
        if (!c || c->image.isNull())
            return call.engine.null();
        return pixelBuffer(call.engine, c->image.convertToFormat(QImage::Format_RGBA8888_Premultiplied));
    });
    // close(bitmap)
    def("close", [](CallInfo &call) {
        if (call.arg(0).native(bitmapType))
            call.arg(0).releaseNative();
        return Value();
    });

    // encode(bytes, width, height, premultiplied, format, quality) -> ArrayBuffer of the image
    // file, or null when this build of Qt cannot write the format.  `bytes` are RGBA rows,
    // top row first.  `format`: "png", "jpeg" or "webp".  `quality`: 0..1, or negative
    // for the default of the format.
    def("encode", [](CallInfo &call) {
        const std::span<const uint8_t> bytes = call.arg(0).bytes();
        const int width = toInt(call.arg(1)), height = toInt(call.arg(2));
        if (!sizeAllowed(width, height) || bytes.size() < size_t(width) * size_t(height) * 4)
            return call.engine.null();
        const QByteArray format = QByteArray::fromStdString(call.arg(4).toString());
        const double quality = call.arg(5).toNumber();
        QImage image(bytes.data(), width, height, width * 4,
                     call.arg(3).toBoolean() ? QImage::Format_RGBA8888_Premultiplied : QImage::Format_RGBA8888);
        if (format == "jpeg") {
            // JPEG has no alpha: the image is drawn over opaque black, as the standard says.
            QImage opaque(width, height, QImage::Format_RGB888);
            opaque.fill(Qt::black);
            QPainter(&opaque).drawImage(0, 0, image);
            image = opaque;
        }
        auto *file = new QByteArray;
        QBuffer buffer(file);
        buffer.open(QIODevice::WriteOnly);
        QImageWriter writer(&buffer, format);
        // The defaults of browsers: 0.92 for JPEG, 0.8 for WebP.
        if (format != "png")
            writer.setQuality(qRound((quality >= 0 && quality <= 1 ? quality : format == "jpeg" ? 0.92 : 0.8) * 100));
        if (!writer.write(image) || file->isEmpty()) {
            delete file;
            return call.engine.null();
        }
        return call.engine.arrayBuffer(file->data(), size_t(file->size()), [file] { delete file; });
    });

    host.internal().set("canvas2d", api);
}

} // namespace ewgl
