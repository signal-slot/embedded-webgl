#include "platform/qt/qtmapoverlay.h"

#include <QFont>
#include <QFontMetricsF>
#include <QPainter>
#include <QPainterPath>
#include <QSvgRenderer>

namespace ewgl {

namespace {

// From mapbox-gl.css: the logo is 88 x 23, its mark the left 23; a control
// keeps 10 pixels from the edges, and the logo reaches 4 into that margin at
// the left and the bottom.
constexpr qreal logoWidth = 88, logoHeight = 23, markWidth = 23, margin = 10, logoInset = 4;
// The attribution: 12-pixel text on 20-pixel lines; 5 pixels of padding at the sides.
constexpr qreal lineHeight = 20, sidePadding = 5, buttonSize = 24;

QFont textFont(bool strong)
{
    QFont font;
    font.setFamilies({QStringLiteral("Helvetica Neue"), QStringLiteral("Arial"), QStringLiteral("Helvetica"), QStringLiteral("sans-serif")});
    font.setPixelSize(12);
    font.setBold(strong);
    return font;
}

bool atLeft(MapOverlay::Corner corner)
{
    return corner == MapOverlay::Corner::TopLeft || corner == MapOverlay::Corner::BottomLeft;
}

bool atTop(MapOverlay::Corner corner)
{
    return corner == MapOverlay::Corner::TopLeft || corner == MapOverlay::Corner::TopRight;
}

// A rectangle of `size` in the corner of `area`, `gap` away from its two edges.
QRectF inCorner(const QRectF &area, const QSizeF &size, MapOverlay::Corner corner, qreal gapX, qreal gapY)
{
    const qreal x = atLeft(corner) ? area.left() + gapX : area.right() - gapX - size.width();
    const qreal y = atTop(corner) ? area.top() + gapY : area.bottom() - gapY - size.height();
    return QRectF(QPointF(x, y), size);
}

} // namespace

QtMapOverlay::QtMapOverlay() = default;
QtMapOverlay::~QtMapOverlay() = default;

bool QtMapOverlay::setModel(const MapOverlay &model)
{
    m_model = model;
    // Whether an item is a link shows; where it leads does not.
    MapOverlay look = model;
    look.logo.href.clear();
    for (auto &item : look.attribution.items)
        item.href = item.href.empty() ? "" : "#";
    if (look == m_look)
        return false;
    m_look = std::move(look);
    return true;
}

bool QtMapOverlay::setStyleSheet(const QByteArray &css)
{
    m_logo.reset();
    m_logoImage = QImage();
    // a.mapboxgl-ctrl-logo{...background-image:url("data:image/svg+xml;charset=utf-8,<percent-encoded SVG>")}
    // MapLibre GL JS names the rule a.maplibregl-ctrl-logo.
    qsizetype rule = css.indexOf("a.mapboxgl-ctrl-logo");
    if (rule < 0)
        rule = css.indexOf("a.maplibregl-ctrl-logo");
    const qsizetype end = rule < 0 ? -1 : css.indexOf('}', rule);
    qsizetype url = rule < 0 ? -1 : css.indexOf("url(", rule);
    if (url < 0 || end < 0 || url > end)
        return false;
    url += 4;
    char quote = css.at(url);
    qsizetype close;
    if (quote == '"' || quote == '\'') {
        ++url;
        close = css.indexOf(quote, url);
    } else {
        close = css.indexOf(')', url);
    }
    if (close < 0)
        return false;
    const QByteArray data = css.mid(url, close - url);
    const qsizetype comma = data.indexOf(',');
    if (!data.startsWith("data:image/svg+xml") || comma < 0)
        return false;
    auto renderer = std::make_unique<QSvgRenderer>(QByteArray::fromPercentEncoding(data.mid(comma + 1)));
    if (!renderer->isValid())
        return false;
    m_logo = std::move(renderer);
    return true;
}

QtMapOverlay::Layout QtMapOverlay::layout(const QSizeF &size) const
{
    Layout out;
    const QRectF area(QPointF(0, 0), size);
    const MapOverlay::Logo &logo = m_model.logo;
    if (logo.visible) {
        const QSizeF logoSize(logo.compact ? markWidth : logoWidth, logoHeight);
        out.logo = inCorner(area, logoSize, logo.corner, atLeft(logo.corner) ? margin - logoInset : margin,
                            atTop(logo.corner) ? margin : margin - logoInset);
    }
    const MapOverlay::Attribution &attribution = m_model.attribution;
    if (!attribution.visible)
        return out;
    const bool left = atLeft(attribution.corner);
    if (attribution.compact) {
        out.button = inCorner(area, QSizeF(buttonSize, buttonSize), attribution.corner, margin, margin);
        if (!attribution.open)
            return out;
    }
    // The text is set in lines that fit the map: words in order, each with the space that follows it.
    const qreal before = attribution.compact ? (left ? 28 : 8) : sidePadding;
    const qreal after = attribution.compact ? (left ? 8 : 28) : sidePadding;
    const qreal outer = attribution.compact ? margin : 0, vertical = attribution.compact ? 2 : 0;
    const qreal available = std::max<qreal>(40, size.width() - 2 * outer - before - after);
    struct Word {
        QString text;
        int item;
        qreal width;
    };
    std::vector<std::vector<Word>> lines(1);
    qreal x = 0, widest = 0;
    for (int i = 0; i < int(attribution.items.size()); ++i) {
        const MapOverlay::Attribution::Item &item = attribution.items[size_t(i)];
        const QFontMetricsF metrics(textFont(item.strong));
        const QString text = QString::fromStdString(item.text);
        qsizetype from = 0;
        while (from < text.size()) {
            qsizetype to = text.indexOf(u' ', from);
            to = to < 0 ? text.size() : to + 1;
            const QString word = text.mid(from, to - from);
            const qreal width = metrics.horizontalAdvance(word);
            if (x > 0 && x + metrics.horizontalAdvance(word.trimmed()) > available) {
                lines.emplace_back();
                x = 0;
            }
            lines.back().push_back({word, i, width});
            x += width;
            widest = std::max(widest, x);
            from = to;
        }
    }
    const QSizeF boxSize(std::min(widest, available) + before + after, lineHeight * qreal(lines.size()) + 2 * vertical);
    out.box = inCorner(area, boxSize, attribution.corner, outer, outer);
    qreal y = out.box.top() + vertical;
    for (const std::vector<Word> &line : lines) {
        qreal at = out.box.left() + before;
        for (const Word &word : line) {
            out.runs.push_back({QRectF(at, y, word.width, lineHeight), word.text, word.item});
            at += word.width;
        }
        y += lineHeight;
    }
    return out;
}

void QtMapOverlay::paint(QPainter &painter, const QSizeF &size)
{
    const Layout l = layout(size);
    painter.save();
    painter.setRenderHints(QPainter::Antialiasing | QPainter::TextAntialiasing | QPainter::SmoothPixmapTransform);
    if (!l.logo.isNull()) {
        if (m_logo) {
            // Rendered once for the scale of the device, then drawn as an image.
            const qreal scale = painter.deviceTransform().m11() > 0 ? painter.deviceTransform().m11() : 1;
            if (m_logoImage.isNull() || m_logoScale != scale) {
                m_logoScale = scale;
                m_logoImage = QImage(QSizeF(logoWidth * scale, logoHeight * scale).toSize(), QImage::Format_ARGB32_Premultiplied);
                m_logoImage.fill(Qt::transparent);
                QPainter logo(&m_logoImage);
                m_logo->render(&logo, QRectF(QPointF(0, 0), QSizeF(m_logoImage.size())));
            }
            // The compact logo is the left part: the mark.
            const QRectF source(0, 0, l.logo.width() * scale, l.logo.height() * scale);
            painter.drawImage(l.logo, m_logoImage, source);
        } else {
            // No style sheet, no logo: the name at least.
            QFont font = textFont(true);
            font.setPixelSize(15);
            QPainterPath name;
            name.addText(l.logo.left() + 2, l.logo.bottom() - 6, font, m_model.logo.compact ? QStringLiteral("m") : QStringLiteral("mapbox"));
            painter.strokePath(name, QPen(QColor(0, 0, 0, 90), 2.5, Qt::SolidLine, Qt::RoundCap, Qt::RoundJoin));
            painter.fillPath(name, Qt::white);
        }
    }
    const MapOverlay::Attribution &attribution = m_model.attribution;
    if (!l.box.isNull()) {
        painter.setPen(Qt::NoPen);
        if (attribution.compact) {
            painter.setBrush(Qt::white);
            painter.drawRoundedRect(l.box, 12, 12);
        } else {
            painter.fillRect(l.box, QColor(255, 255, 255, 128));
        }
        for (const Run &run : l.runs) {
            const MapOverlay::Attribution::Item &item = attribution.items[size_t(run.item)];
            painter.setFont(textFont(item.strong));
            painter.setPen(item.href.empty() ? QColor(0, 0, 0) : QColor(0, 0, 0, 191));
            painter.drawText(run.rect, Qt::AlignLeft | Qt::AlignVCenter | Qt::TextSingleLine, run.text);
        }
    }
    if (!l.button.isNull()) {
        // The "i" in a ring that mapbox-gl.css draws from an SVG.
        painter.setPen(Qt::NoPen);
        painter.setBrush(attribution.open ? QColor(0, 0, 0, 13) : QColor(255, 255, 255, 128));
        painter.drawEllipse(l.button);
        const QPointF c = l.button.center();
        painter.setBrush(Qt::NoBrush);
        painter.setPen(QPen(QColor(51, 51, 51), 1.6));
        painter.drawEllipse(c, 7.2, 7.2);
        painter.setPen(Qt::NoPen);
        painter.setBrush(QColor(51, 51, 51));
        painter.drawEllipse(c + QPointF(0, -3.4), 1.1, 1.1);
        painter.drawRect(QRectF(c.x() - 0.9, c.y() - 1.2, 1.8, 5.2));
    }
    painter.restore();
}

QtMapOverlay::Hit QtMapOverlay::hitTest(const QPointF &point, const QSizeF &size) const
{
    const Layout l = layout(size);
    if (!l.button.isNull() && l.button.contains(point))
        return {Hit::Kind::ToggleAttribution, {}};
    for (const Run &run : l.runs) {
        const std::string &href = m_model.attribution.items[size_t(run.item)].href;
        if (!href.empty() && run.rect.contains(point))
            return {Hit::Kind::Link, QString::fromStdString(href)};
    }
    if (!l.logo.isNull() && l.logo.contains(point) && !m_model.logo.href.empty())
        return {Hit::Kind::Link, QString::fromStdString(m_model.logo.href)};
    return {};
}

} // namespace ewgl
