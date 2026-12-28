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
        bool operator==(const Logo &) const = default;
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
            bool operator==(const Item &) const = default;
        };
        std::vector<Item> items;
        bool operator==(const Attribution &) const = default;
    } attribution;

    bool operator==(const MapOverlay &) const = default;
};
namespace overlay {

// The user pressed the button of a compact attribution: opens or closes it,
// as a click on the button in a browser does.
void toggleAttribution(Host &host);

} // namespace overlay

} // namespace ewgl
