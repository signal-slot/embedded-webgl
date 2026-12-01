// Draws what a map must show on top of itself, the Mapbox logo and the
// attribution, from the model the runtime reports (runtime/overlay.h), and
// says what a click on it means.
//
// The measures follow mapbox-gl.css.  The logo itself is taken from that
// style sheet, which the application supplies with Mapbox GL JS: the runtime
// does not carry a copy (docs/research/licenses.md, 3.5).

#pragma once

#include "overlay.h"

#include <QImage>
#include <QRectF>
#include <QString>

#include <memory>
#include <vector>

class QPainter;
class QSvgRenderer;

namespace mbrt {

class QtMapOverlay {
public:
    QtMapOverlay();
    ~QtMapOverlay();

    // The text of mapbox-gl.css.  False when the logo is not found in it; the
    // name is then written as text.
    bool setStyleSheet(const QByteArray &css);

    // True when the overlay looks different from the one set before.  Where
    // the links lead is not painted, and Mapbox GL JS changes one of them
    // with every move of the map: a caller paints again only when told so.
    bool setModel(const MapOverlay &model);
    const MapOverlay &model() const { return m_model; }

    // `size` is the size of the map and the painter's unit is its pixel (a CSS pixel).
    void paint(QPainter &painter, const QSizeF &size);

    struct Hit {
        enum class Kind { None, Link, ToggleAttribution };
        Kind kind = Kind::None;
        QString url; // of a link
        bool operator==(const Hit &) const = default;
    };
    Hit hitTest(const QPointF &point, const QSizeF &size) const;

private:
    struct Run {
        QRectF rect;
        QString text;
        int item = -1;
    };
    struct Layout {
        QRectF logo;
        QRectF box;    // the background of the attribution; null when only the button shows
        QRectF button; // of a compact attribution
        std::vector<Run> runs;
    };
    Layout layout(const QSizeF &size) const;

    MapOverlay m_model;
    MapOverlay m_look; // the model without where its links lead
    std::unique_ptr<QSvgRenderer> m_logo;
    QImage m_logoImage; // rendered for m_logoScale device pixels per pixel
    qreal m_logoScale = 0;
};

} // namespace mbrt
