// The native half of input: calls the functions of js/41-input.js.

#include "input.h"

#include "host.h"

namespace ewgl::input {

namespace {

// Calls internal.input.<name>(args...) as one task; true when it returned true.
bool call(Host &host, const char *name, std::span<const Value> args)
{
    bool prevented = false;
    host.runTask([&] {
        const Value object = host.internal().get("input");
        const Value function = object.get(name);
        if (!function.isFunction())
            return; // not a window
        const auto result = function.call(object, args);
        if (!result)
            host.reportUncaught(result.error());
        else
            prevented = result->toBoolean();
    });
    return prevented;
}

// The points as one flat list of numbers, six per point.
Value points(Engine &engine, const std::vector<TouchPoint> &list)
{
    const Value array = engine.global().get("Array").call({}).value_or(Value());
    const Value push = array.get("push");
    for (const TouchPoint &point : list) {
        const Value args[] = {engine.number(point.id), engine.number(point.x), engine.number(point.y), engine.number(point.radiusX),
            engine.number(point.radiusY), engine.number(point.force)};
        (void)push.call(array, args);
    }
    return array;
}

} // namespace

bool mouse(Host &host, const Mouse &event)
{
    static const char *const types[] = {"move", "down", "up", "leave"};
    Engine &engine = host.engine();
    const Value args[] = {engine.string(types[int(event.type)]), engine.number(event.x), engine.number(event.y), engine.number(event.button),
        engine.number(event.buttons), engine.number(event.modifiers), engine.number(event.clickCount), engine.boolean(event.relative),
        engine.number(event.movementX), engine.number(event.movementY)};
    return call(host, "mouse", args);
}

bool wheel(Host &host, const Wheel &event)
{
    Engine &engine = host.engine();
    const Value args[] = {engine.number(event.x), engine.number(event.y), engine.number(event.deltaX), engine.number(event.deltaY),
        engine.number(event.buttons), engine.number(event.modifiers)};
    return call(host, "wheel", args);
}

bool key(Host &host, const Key &event)
{
    Engine &engine = host.engine();
    const Value args[] = {engine.boolean(event.down), engine.string(event.key), engine.string(event.code), engine.number(event.keyCode),
        engine.number(event.location), engine.boolean(event.repeat), engine.number(event.modifiers)};
    return call(host, "key", args);
}

bool touch(Host &host, const Touch &event)
{
    static const char *const types[] = {"start", "move", "end", "cancel"};
    Engine &engine = host.engine();
    const Value args[] = {engine.string(types[int(event.type)]), points(engine, event.changed), points(engine, event.active),
        engine.number(event.modifiers)};
    return call(host, "touch", args);
}

void resize(Host &host, double width, double height, double devicePixelRatio)
{
    Engine &engine = host.engine();
    const Value args[] = {engine.number(width), engine.number(height), engine.number(devicePixelRatio)};
    call(host, "resize", args);
}

void setFocus(Host &host, bool focused)
{
    const Value args[] = {host.engine().boolean(focused)};
    call(host, "focus", args);
}

void setVisible(Host &host, bool visible)
{
    const Value args[] = {host.engine().boolean(visible)};
    call(host, "visible", args);
}

void pointerLockLost(Host &host)
{
    call(host, "pointerLockLost", {});
}

} // namespace ewgl::input

namespace ewgl {

void installInput(Host &host)
{
    // pointerLock(locked): the page took or gave back the pointer (js/41-input.js).
    host.internal().set("pointerLock", host.engine().function("pointerLock", [&host](CallInfo &call) {
        if (host.onPointerLock)
            host.onPointerLock(call.arg(0).toBoolean());
        return Value();
    }));
}

} // namespace ewgl
