// What the embedder tells a window about its surface and its user: input,
// size, focus and visibility (docs/architecture.md, 4.6).  The runtime turns
// each call into the DOM events a browser would dispatch.
//
// Positions and sizes are in CSS pixels from the top left of the surface.
// Every function is called on the thread of the Host, which must be a window.

#pragma once

#include <string>
#include <vector>

namespace mbrt {

class Host;

namespace input {

enum Modifier : unsigned { Shift = 1, Control = 2, Alt = 4, Meta = 8 };

struct Mouse {
    enum class Type { Move, Down, Up, Leave };
    Type type = Type::Move;
    double x = 0, y = 0;
    int button = 0;       // of Down and Up: 0 left, 1 middle, 2 right, as in MouseEvent.button
    unsigned buttons = 0; // held after the event: 1 left, 2 right, 4 middle, as in MouseEvent.buttons
    unsigned modifiers = 0;
    int clickCount = 1;   // of Down and Up: 2 for the second press of a double click
};

struct Wheel {
    double x = 0, y = 0;
    double deltaX = 0, deltaY = 0; // pixels; positive scrolls right and down
    unsigned buttons = 0;
    unsigned modifiers = 0;
};

struct Key {
    bool down = true;
    std::string key;  // KeyboardEvent.key: "a", "ArrowLeft", "Shift"
    std::string code; // KeyboardEvent.code: "KeyA", "ArrowLeft", "ShiftLeft"; may be empty
    int keyCode = 0;  // the legacy KeyboardEvent.keyCode
    int location = 0;
    bool repeat = false;
    unsigned modifiers = 0;
};

struct TouchPoint {
    int id = 0;
    double x = 0, y = 0;
    double radiusX = 0, radiusY = 0;
    double force = 0;
};

struct Touch {
    enum class Type { Start, Move, End, Cancel };
    Type type = Type::Start;
    std::vector<TouchPoint> changed; // the points this event is about
    std::vector<TouchPoint> active;  // every point on the surface after the event
    unsigned modifiers = 0;
};

// Each returns true when a listener called preventDefault().
bool mouse(Host &host, const Mouse &event);
bool wheel(Host &host, const Wheel &event);
bool key(Host &host, const Key &event);
bool touch(Host &host, const Touch &event);

// The surface has a new size or pixel ratio: `resize` is dispatched on the window.
void resize(Host &host, double width, double height, double devicePixelRatio);
// The window gained or lost the keyboard focus.
void setFocus(Host &host, bool focused);
// The surface became visible or hidden (document.visibilityState).
void setVisible(Host &host, bool visible);

} // namespace input

} // namespace mbrt
