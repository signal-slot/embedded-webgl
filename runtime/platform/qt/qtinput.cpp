#include "platform/qt/qtinput.h"

#include "host.h"

#include <QCursor>
#include <QDesktopServices>
#include <QGuiApplication>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QTouchEvent>
#include <QUrl>
#include <QWheelEvent>
#include <QWindow>

#include <cmath>

namespace ewgl {

namespace {

unsigned modifiersOf(Qt::KeyboardModifiers modifiers)
{
    unsigned out = 0;
    if (modifiers & Qt::ShiftModifier) out |= input::Shift;
    if (modifiers & Qt::ControlModifier) out |= input::Control;
    if (modifiers & Qt::AltModifier) out |= input::Alt;
    if (modifiers & Qt::MetaModifier) out |= input::Meta;
    return out;
}

// MouseEvent.buttons: 1 left, 2 right, 4 middle.
unsigned buttonsOf(Qt::MouseButtons buttons)
{
    return (buttons & Qt::LeftButton ? 1u : 0u) | (buttons & Qt::RightButton ? 2u : 0u) | (buttons & Qt::MiddleButton ? 4u : 0u);
}

// MouseEvent.button: 0 left, 1 middle, 2 right.
int buttonOf(Qt::MouseButton button)
{
    return button == Qt::MiddleButton ? 1 : button == Qt::RightButton ? 2 : 0;
}

input::TouchPoint pointOf(const QEventPoint &point)
{
    input::TouchPoint out;
    out.id = point.id();
    // The position in the receiver: the window, or the Qt Quick item that
    // passed its event on (the scene position is that of the whole window).
    out.x = point.position().x();
    out.y = point.position().y();
    out.radiusX = point.ellipseDiameters().width() / 2;
    out.radiusY = point.ellipseDiameters().height() / 2;
    out.force = point.pressure();
    return out;
}

struct NamedKey {
    int qt;
    const char *key;
    const char *code;
    int keyCode;
    int location = 0;
};

// Keys that do not type a character, and those whose legacy code a map
// looks at (src/ui/handler/keyboard.ts).
const NamedKey namedKeys[] = {
    {Qt::Key_Left, "ArrowLeft", "ArrowLeft", 37}, {Qt::Key_Up, "ArrowUp", "ArrowUp", 38}, {Qt::Key_Right, "ArrowRight", "ArrowRight", 39},
    {Qt::Key_Down, "ArrowDown", "ArrowDown", 40}, {Qt::Key_Escape, "Escape", "Escape", 27}, {Qt::Key_Return, "Enter", "Enter", 13},
    {Qt::Key_Enter, "Enter", "NumpadEnter", 13, 3}, {Qt::Key_Tab, "Tab", "Tab", 9}, {Qt::Key_Backtab, "Tab", "Tab", 9},
    {Qt::Key_Backspace, "Backspace", "Backspace", 8}, {Qt::Key_Delete, "Delete", "Delete", 46}, {Qt::Key_Insert, "Insert", "Insert", 45},
    {Qt::Key_Home, "Home", "Home", 36}, {Qt::Key_End, "End", "End", 35}, {Qt::Key_PageUp, "PageUp", "PageUp", 33},
    {Qt::Key_PageDown, "PageDown", "PageDown", 34}, {Qt::Key_Shift, "Shift", "ShiftLeft", 16, 1}, {Qt::Key_Control, "Control", "ControlLeft", 17, 1},
    {Qt::Key_Alt, "Alt", "AltLeft", 18, 1}, {Qt::Key_Meta, "Meta", "MetaLeft", 91, 1}, {Qt::Key_CapsLock, "CapsLock", "CapsLock", 20},
    {Qt::Key_Space, " ", "Space", 32}, {Qt::Key_Plus, "+", "Equal", 187}, {Qt::Key_Equal, "=", "Equal", 187}, {Qt::Key_Minus, "-", "Minus", 189},
    {Qt::Key_Underscore, "_", "Minus", 189}, {Qt::Key_Comma, ",", "Comma", 188}, {Qt::Key_Period, ".", "Period", 190},
    {Qt::Key_Slash, "/", "Slash", 191}, {Qt::Key_Semicolon, ";", "Semicolon", 186}, {Qt::Key_Apostrophe, "'", "Quote", 222},
    {Qt::Key_BracketLeft, "[", "BracketLeft", 219}, {Qt::Key_BracketRight, "]", "BracketRight", 221}, {Qt::Key_Backslash, "\\", "Backslash", 220},
    {Qt::Key_QuoteLeft, "`", "Backquote", 192},
};

} // namespace

input::Key QtInput::translateKey(const QKeyEvent &event)
{
    input::Key out;
    out.down = event.type() == QEvent::KeyPress;
    out.repeat = event.isAutoRepeat();
    out.modifiers = modifiersOf(event.modifiers());
    const int key = event.key();
    const QString text = event.text();
    const bool keypad = event.modifiers() & Qt::KeypadModifier;
    for (const NamedKey &named : namedKeys) {
        if (named.qt != key)
            continue;
        out.key = named.key;
        out.code = named.code;
        out.keyCode = named.keyCode;
        out.location = named.location;
        if (keypad && key == Qt::Key_Plus) { out.code = "NumpadAdd"; out.keyCode = 107; out.location = 3; }
        if (keypad && key == Qt::Key_Minus) { out.code = "NumpadSubtract"; out.keyCode = 109; out.location = 3; }
        return out;
    }
    if (key >= Qt::Key_A && key <= Qt::Key_Z) {
        const char letter = char('A' + (key - Qt::Key_A));
        // Control turns the text into a control character; the key is still the letter.
        out.key = !text.isEmpty() && text[0].isPrint() ? text.toStdString() : std::string(1, char(letter + (event.modifiers() & Qt::ShiftModifier ? 0 : 32)));
        out.code = std::string("Key") + letter;
        out.keyCode = letter;
    } else if (key >= Qt::Key_0 && key <= Qt::Key_9) {
        const char digit = char('0' + (key - Qt::Key_0));
        out.key = std::string(1, digit);
        out.code = (keypad ? std::string("Numpad") : std::string("Digit")) + digit;
        out.keyCode = keypad ? 96 + (key - Qt::Key_0) : digit;
        out.location = keypad ? 3 : 0;
    } else if (key >= Qt::Key_F1 && key <= Qt::Key_F24) {
        out.key = out.code = "F" + std::to_string(key - Qt::Key_F1 + 1);
        out.keyCode = 112 + (key - Qt::Key_F1);
    } else if (!text.isEmpty() && text[0].isPrint()) {
        out.key = text.toStdString();
    } else {
        out.key = "Unidentified";
    }
    return out;
}

QtInput::QtInput(Host &host, QObject *source, QtMapOverlay *overlay) : m_host(host), m_source(source), m_overlay(overlay)
{
    openUrl = [](const QUrl &url) { QDesktopServices::openUrl(url); };
    m_size = QSizeF(host.options().environment.width, host.options().environment.height);
    source->installEventFilter(this);
    host.onPointerLock = [this](bool locked) { setPointerLocked(locked); };
}

void QtInput::setPointerLocked(bool locked)
{
    m_locked = locked;
    m_warping = false;
    if (auto *window = qobject_cast<QWindow *>(m_source)) {
        window->setCursor(locked ? Qt::BlankCursor : Qt::ArrowCursor);
        // Wayland gives a program no way to move the pointer, and a window
        // that is not shown has none.
        const QString platform = QGuiApplication::platformName();
        m_canWarp = locked && window->isExposed()
            && (platform == QLatin1String("xcb") || platform == QLatin1String("windows") || platform == QLatin1String("cocoa"));
    }
    if (pointerLockChanged)
        pointerLockChanged(locked);
}

QSizeF QtInput::size() const
{
    const QWindow *window = qobject_cast<QWindow *>(m_source);
    return window ? QSizeF(window->size()) : m_size;
}

bool QtInput::eventFilter(QObject *watched, QEvent *event)
{
    if (watched != m_source)
        return QObject::eventFilter(watched, event);
    QWindow *window = qobject_cast<QWindow *>(m_source);
    switch (event->type()) {
    case QEvent::MouseButtonPress:
    case QEvent::MouseButtonDblClick:
    case QEvent::MouseButtonRelease:
    case QEvent::MouseMove: {
        const auto *mouse = static_cast<QMouseEvent *>(event);
        const bool press = event->type() == QEvent::MouseButtonPress || event->type() == QEvent::MouseButtonDblClick;
        const bool release = event->type() == QEvent::MouseButtonRelease;
        // The overlay lies on top of the map: what is pressed there stays there.
        // A locked pointer is over the page's element only.
        const QtMapOverlay::Hit hit = m_overlay && !m_locked ? m_overlay->hitTest(mouse->position(), size()) : QtMapOverlay::Hit();
        if (window && !m_locked && !press && !release && mouse->buttons() == Qt::NoButton)
            window->setCursor(hit.kind == QtMapOverlay::Hit::Kind::None ? Qt::ArrowCursor : Qt::PointingHandCursor);
        if (press && mouse->button() == Qt::LeftButton && hit.kind != QtMapOverlay::Hit::Kind::None) {
            m_pressedOn = hit;
            return true;
        }
        if (release && mouse->button() == Qt::LeftButton && m_pressedOn.kind != QtMapOverlay::Hit::Kind::None) {
            const QtMapOverlay::Hit pressedOn = std::exchange(m_pressedOn, {});
            if (pressedOn == hit && hit.kind == QtMapOverlay::Hit::Kind::Link && openUrl)
                openUrl(QUrl(hit.url));
            else if (pressedOn == hit && hit.kind == QtMapOverlay::Hit::Kind::ToggleAttribution)
                overlay::toggleAttribution(m_host);
            return true;
        }
        input::Mouse out;
        out.type = press ? input::Mouse::Type::Down : release ? input::Mouse::Type::Up : input::Mouse::Type::Move;
        out.x = mouse->position().x();
        out.y = mouse->position().y();
        out.button = buttonOf(mouse->button());
        out.buttons = buttonsOf(mouse->buttons());
        out.modifiers = modifiersOf(mouse->modifiers());
        // Qt reports the second press of a double click as an event of its own kind.
        if (press)
            m_clickCount = event->type() == QEvent::MouseButtonDblClick ? 2 : 1;
        out.clickCount = m_clickCount;
        const QPointF at = mouse->position();
        if (m_locked) {
            // The page gets how far the mouse moved since its last event.
            const QPointF middle(std::floor(size().width() / 2), std::floor(size().height() / 2));
            out.relative = true;
            if (m_warping && (at - middle).manhattanLength() < 2) {
                // The event of the move this object made itself: no motion of the mouse.
                m_warping = false;
                if (!press && !release) {
                    m_lockPosition = at;
                    return true;
                }
            } else if (m_haveLockPosition && !press && !release) {
                out.movementX = at.x() - m_lockPosition.x();
                out.movementY = at.y() - m_lockPosition.y();
            }
            // Back to the middle when the pointer is a quarter of the window
            // away from it: long before an edge, and not for every event.
            if (m_canWarp && window && !m_warping
                && (std::abs(at.x() - middle.x()) > size().width() / 4 || std::abs(at.y() - middle.y()) > size().height() / 4)) {
                m_warping = true;
                QCursor::setPos(window->mapToGlobal(middle.toPoint()));
            }
        }
        m_lockPosition = at;
        m_haveLockPosition = true;
        input::mouse(m_host, out);
        return true;
    }
    case QEvent::Leave: {
        input::Mouse out;
        out.type = input::Mouse::Type::Leave;
        input::mouse(m_host, out);
        return false;
    }
    case QEvent::Wheel: {
        const auto *wheel = static_cast<QWheelEvent *>(event);
        input::Wheel out;
        out.x = wheel->position().x();
        out.y = wheel->position().y();
        // A touchpad reports pixels; a wheel reports eighths of a degree, 120 to
        // the notch, and a notch scrolls about 100 pixels in a browser.
        const QPointF delta = wheel->pixelDelta().isNull() ? QPointF(wheel->angleDelta()) * (100.0 / 120.0) : QPointF(wheel->pixelDelta());
        out.deltaX = -delta.x();
        out.deltaY = -delta.y();
        out.buttons = buttonsOf(wheel->buttons());
        out.modifiers = modifiersOf(wheel->modifiers());
        input::wheel(m_host, out);
        return true;
    }
    case QEvent::KeyPress:
    case QEvent::KeyRelease:
        input::key(m_host, translateKey(*static_cast<QKeyEvent *>(event)));
        return true;
    case QEvent::TouchBegin:
    case QEvent::TouchUpdate:
    case QEvent::TouchEnd:
    case QEvent::TouchCancel: {
        const auto *touch = static_cast<QTouchEvent *>(event);
        // One Qt event may hold points that began, moved and ended; the DOM has an event for each kind.
        input::Touch began, moved, ended;
        began.type = input::Touch::Type::Start;
        moved.type = input::Touch::Type::Move;
        ended.type = event->type() == QEvent::TouchCancel ? input::Touch::Type::Cancel : input::Touch::Type::End;
        std::vector<input::TouchPoint> active;
        for (const QEventPoint &point : touch->points()) {
            const input::TouchPoint p = pointOf(point);
            if (event->type() == QEvent::TouchCancel || point.state() == QEventPoint::Released) {
                ended.changed.push_back(p);
                continue;
            }
            active.push_back(p);
            if (point.state() == QEventPoint::Pressed)
                began.changed.push_back(p);
            else if (point.state() == QEventPoint::Updated)
                moved.changed.push_back(p);
        }
        for (input::Touch *out : {&began, &moved, &ended}) {
            if (out->changed.empty())
                continue;
            out->active = active;
            // Points that end in this event are still down while the others begin and move.
            if (out != &ended)
                out->active.insert(out->active.end(), ended.changed.begin(), ended.changed.end());
            out->modifiers = modifiersOf(touch->modifiers());
            input::touch(m_host, *out);
        }
        event->accept();
        return true;
    }
    case QEvent::Resize: {
        const auto *resize = static_cast<QResizeEvent *>(event);
        m_size = resize->size();
        input::resize(m_host, m_size.width(), m_size.height(), window ? window->devicePixelRatio() : m_devicePixelRatio);
        return false;
    }
    case QEvent::DevicePixelRatioChange:
        if (window)
            input::resize(m_host, window->width(), window->height(), window->devicePixelRatio());
        return false;
    case QEvent::FocusIn:
    case QEvent::FocusOut:
        input::setFocus(m_host, event->type() == QEvent::FocusIn);
        return false;
    case QEvent::Expose:
        if (window)
            input::setVisible(m_host, window->isExposed());
        return false;
    default:
        return QObject::eventFilter(watched, event);
    }
}

} // namespace ewgl
