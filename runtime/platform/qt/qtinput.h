// Turns the Qt events of a window into input for a Host (runtime/input.h):
// mouse, wheel, keys, touch, size, focus and visibility.  Presses on the
// overlay (a link of the attribution, its button, the logo) are handled here
// and do not reach the map.

#pragma once

#include "input.h"

#include "platform/qt/qtmapoverlay.h"

#include <QObject>
#include <QSizeF>

#include <functional>

class QKeyEvent;
class QUrl;

namespace ewgl {

class Host;

class QtInput : public QObject {
public:
    // Watches the events of `source`, normally the QWindow the map is shown
    // in.  `host`, `source` and `overlay` must outlive this object.
    QtInput(Host &host, QObject *source, QtMapOverlay *overlay = nullptr);

    // Called when the user follows a link of the overlay.  The default opens
    // the system's browser.
    std::function<void(const QUrl &)> openUrl;

    // The pixel ratio of a source that is not a window (an item of a scene).
    void setDevicePixelRatio(qreal ratio) { m_devicePixelRatio = ratio; }

    // The key of a Qt key event as the DOM names it.
    static input::Key translateKey(const QKeyEvent &event);

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    QSizeF size() const;

    Host &m_host;
    QObject *m_source;
    QtMapOverlay *m_overlay;
    QSizeF m_size; // of a source that is not a window, from its resize events
    QtMapOverlay::Hit m_pressedOn;
    int m_clickCount = 1;
    qreal m_devicePixelRatio = 1;
};

} // namespace ewgl
