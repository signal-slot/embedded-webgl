// Animation frames that follow the display (docs/architecture.md, 3.3).
//
// internal.requestFrame(callback) asks the surface for one frame.  The
// script that implements requestAnimationFrame (js/40-window.js) uses it when
// it is there, and a timer otherwise.

#include "host.h"
#include "platform/surface.h"

#include <algorithm>
#include <cstdio>

namespace mbrt {

void installFrames(Host &host)
{
    Engine &engine = host.engine();
    auto alive = std::make_shared<bool>(true);
    host.addCleanup([alive] { *alive = false; });
    struct Stats {
        int frames = 0;
        double since = 0, script = 0, scriptMax = 0, show = 0, showMax = 0;
    };
    auto stats = std::make_shared<Stats>();
    host.internal().set("requestFrame", engine.function("requestFrame", [&host, alive, stats](CallInfo &call) {
        const Value callback = call.arg(0);
        host.platform().surface->requestFrame([&host, alive, callback, stats] {
            if (!*alive)
                return;
            const double start = host.loop().now();
            host.webgl = {};
            host.callback(callback);
            const double scripted = host.loop().now();
            for (const auto &hook : host.frameEndHooks)
                hook();
            const double shown = host.loop().now();
            if (host.onFrame)
                host.onFrame(start, scripted - start, shown - scripted);
            if (!host.onLog)
                return;
            // One line per 60 frames: the time in the page's callbacks (script
            // and WebGL calls), and the time to show the frame.
            stats->script += scripted - start;
            stats->scriptMax = std::max(stats->scriptMax, scripted - start);
            stats->show += shown - scripted;
            stats->showMax = std::max(stats->showMax, shown - scripted);
            if (stats->frames == 0)
                stats->since = start;
            if (++stats->frames < 60)
                return;
            char text[160];
            snprintf(text, sizeof text, "60 frames in %.0f ms: callbacks avg %.2f ms, max %.2f ms; present avg %.2f ms, max %.2f ms",
                     shown - stats->since, stats->script / 60, stats->scriptMax, stats->show / 60, stats->showMax);
            host.log("frame", text);
            *stats = {};
        });
        return Value();
    }));
}

} // namespace mbrt
