// Canvas 2D, ImageBitmap, image decoding and encoding without Qt
// (ewgl::Graphics; js/29-canvas.js is the JavaScript half).
//
// The drawing is done by a library in Rust (graphics/, on tiny-skia), which
// this class reaches through a C interface (graphics/ewgl_graphics.h).
//
// One object serves the window and its workers, and must outlive their
// Hosts.  It owns the threads that decode images.

#pragma once

#include "platform/platform.h"

#include <memory>

namespace ewgl {

class NativeGraphics : public Graphics {
public:
    NativeGraphics();
    ~NativeGraphics() override;

    void install(Host &host) override;

    class DecodeThreads;

private:
    std::unique_ptr<DecodeThreads> m_threads;
};

} // namespace ewgl
