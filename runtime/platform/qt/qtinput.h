// Turns the Qt events of a window into input for a Host (runtime/input.h):
// mouse, wheel, keys, touch, size, focus and visibility.  Presses on the
// overlay (a link of the attribution, its button, the logo) are handled here
// and do not reach the map.
//
// Pointer lock (Host::onPointerLock): while the page has the pointer, the
// cursor of the window is hidden and the page gets the motion of the mouse,
// not its position.  Where the system lets a program move the pointer (X11,
// Windows, macOS) it is put back to the middle of the window, so the mouse
// can move without end.  On Wayland Qt cannot do that: the motion stops
// when the hidden pointer reaches an edge of the window.

#pragma once

#include "input.h"

#include "platform/qt/qtmapoverlay.h"

#include <QObject>
#include <QPointF>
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

    // Called when the page takes or gives back the pointer, after the window
    // of the source, if it is one, has hidden or shown its cursor.  For a
    // source that is not a window: its owner hides the cursor of its item.
    // On the thread of the Host.
    std::function<void(bool locked)> pointerLockChanged;

    // The pixel ratio of a source that is not a window (an item of a scene).
    void setDevicePixelRatio(qreal ratio) { m_devicePixelRatio = ratio; }

    // The key of a Qt key event as the DOM names it.
    static input::Key translateKey(const QKeyEvent &event);

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    QSizeF size() const;
    void setPointerLocked(bool locked);

    Host &m_host;
    QObject *m_source;
    QtMapOverlay *m_overlay;
    QSizeF m_size; // of a source that is not a window, from its resize events
    QtMapOverlay::Hit m_pressedOn;
    int m_clickCount = 1;
    qreal m_devicePixelRatio = 1;
    bool m_locked = false;       // the page has the pointer
    bool m_canWarp = false;      // the system lets this program move the pointer
    bool m_warping = false;      // the pointer was sent to the middle; the event that says so has not come
    bool m_haveLockPosition = false;
    QPointF m_lockPosition;      // of the last mouse event: motion while locked is counted from it
};

} // namespace ewgl
