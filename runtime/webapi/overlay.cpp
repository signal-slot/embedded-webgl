// The native half of the overlay model (js/42-overlay.js is the other half).

#include "overlay.h"

#include "host.h"

namespace mbrt {

namespace {

MapOverlay::Corner corner(const Value &value)
{
    const std::string name = value.toString();
    if (name == "top-left")
        return MapOverlay::Corner::TopLeft;
    if (name == "top-right")
        return MapOverlay::Corner::TopRight;
    if (name == "bottom-right")
        return MapOverlay::Corner::BottomRight;
    return MapOverlay::Corner::BottomLeft;
}

} // namespace

void installOverlay(Host &host)
{
    // overlayChanged({logo: {visible, corner, compact, href}, attribution: {visible, corner, compact, open, items: [{text, href, strong}]}})
    host.internal().set("overlayChanged", host.engine().function("overlayChanged", [&host](CallInfo &call) {
        if (!host.onOverlayChanged)
            return Value();
        MapOverlay model;
        const Value logo = call.arg(0).get("logo"), attribution = call.arg(0).get("attribution");
        model.logo.visible = logo.get("visible").toBoolean();
        model.logo.corner = corner(logo.get("corner"));
        model.logo.compact = logo.get("compact").toBoolean();
        model.logo.href = logo.get("href").toString();
        model.attribution.visible = attribution.get("visible").toBoolean();
        model.attribution.corner = corner(attribution.get("corner"));
        model.attribution.compact = attribution.get("compact").toBoolean();
        model.attribution.open = attribution.get("open").toBoolean();
        const Value items = attribution.get("items");
        const int count = int(items.get("length").toNumber());
        for (int i = 0; i < count && i < 256; ++i) {
            const Value item = items.get(std::to_string(i));
            model.attribution.items.push_back({item.get("text").toString(), item.get("href").toString(), item.get("strong").toBoolean()});
        }
        host.onOverlayChanged(model);
        return Value();
    }));
}

void overlay::toggleAttribution(Host &host)
{
    host.runTask([&] {
        const Value function = host.internal().get("overlayToggleAttribution");
        if (!function.isFunction())
            return;
        if (const auto result = function.call({}); !result)
            host.reportUncaught(result.error());
    });
}

} // namespace mbrt
