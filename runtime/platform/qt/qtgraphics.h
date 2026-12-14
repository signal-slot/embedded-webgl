// Canvas 2D, ImageBitmap and image decoding on QImage and QPainter
// (docs/architecture.md, 4.4; docs/research/canvas2d.md).
//
// Needs a QGuiApplication for text.  One object serves the window and its
// workers: QPainter on a QImage, fonts and image decoding work on any thread.

#pragma once

#include "platform/platform.h"

namespace ewgl {

class QtGraphics : public Graphics {
public:
    void install(Host &host) override;
};

} // namespace ewgl
