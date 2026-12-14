// What a map asks to be shown on top of it: the Mapbox logo and the
// attribution.  Mapbox GL JS builds both as DOM elements styled by
// mapbox-gl.css; this runtime has neither layout nor CSS, so it reads the
// state of those elements and hands it to the embedder, which draws them
// (docs/research/licenses.md, 3.5: the terms of the map data require both).

#pragma once

#include <string>
#include <vector>

namespace ewgl {

class Host;

struct MapOverlay {
    enum class Corner { TopLeft, TopRight, BottomLeft, BottomRight };

    struct Logo {
        bool visible = false;
        Corner corner = Corner::BottomLeft;
        bool compact = false; // the mark without the name, on a narrow map
        std::string href;     // where a click leads
    } logo;

    struct Attribution {
        bool visible = false;
        Corner corner = Corner::BottomRight;
        bool compact = false; // behind a button, on a narrow map
        bool open = false;    // compact, and the button was pressed
        struct Item {
            std::string text;
            std::string href; // empty for plain text
            bool strong = false; // "Improve this map"
        };
        std::vector<Item> items;
    } attribution;

    bool operator==(const MapOverlay &) const = default;
};
inline bool operator==(const MapOverlay::Logo &a, const MapOverlay::Logo &b)
{
    return a.visible == b.visible && a.corner == b.corner && a.compact == b.compact && a.href == b.href;
}
inline bool operator==(const MapOverlay::Attribution::Item &a, const MapOverlay::Attribution::Item &b)
{
    return a.text == b.text && a.href == b.href && a.strong == b.strong;
}
inline bool operator==(const MapOverlay::Attribution &a, const MapOverlay::Attribution &b)
{
    return a.visible == b.visible && a.corner == b.corner && a.compact == b.compact && a.open == b.open && a.items == b.items;
}

namespace overlay {

// The user pressed the button of a compact attribution: opens or closes it,
// as a click on the button in a browser does.
void toggleAttribution(Host &host);

} // namespace overlay

} // namespace ewgl
