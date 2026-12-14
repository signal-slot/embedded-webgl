// Small differences between the Qt versions the runtime builds with.
#pragma once

#include "platform/surface.h"

#include <QtGui/QImage>
#include <QtGui/QOpenGLContext>

#include <algorithm>

namespace ewgl {

// The image upside down.  QImage::flipped() is new in Qt 6.9; Debian 13 on
// the Raspberry Pi has Qt 6.8, where mirrored() does the same.
inline QImage flippedVertically(const QImage &image)
{
#if QT_VERSION >= QT_VERSION_CHECK(6, 9, 0)
    return image.flipped(Qt::Vertical);
#else
    return image.mirrored(false, true);
#endif
}

// What a context of Qt is to EGL, for Surface::eglShare().  Nothing when Qt
// does not use EGL on this platform (GLX): the caller then does without.
inline EglShare eglShareOf(QOpenGLContext *context)
{
#if QT_CONFIG(egl)
    if (const auto *egl = context ? context->nativeInterface<QNativeInterface::QEGLContext>() : nullptr)
        return {egl->display(), egl->nativeContext(), egl->config()};
#else
    Q_UNUSED(context);
#endif
    return {};
}

// Limits every colour of a picture read from a WebGL canvas (RGBA, 8 bits,
// premultiplied) to its alpha.  A page may leave a colour above its alpha
// there (a custom layer that blends with SRC_ALPHA writes one); composited,
// such a pixel only saturates, but Qt's conversion to straight alpha divides
// by the alpha, and the quotient above 255 is cut off on x86 and wraps
// around on ARM (Qt 6.8.2: 253 at alpha 191 becomes 82).
inline void limitToAlpha(QImage &image)
{
    for (int y = 0; y < image.height(); ++y) {
        uchar *pixel = image.scanLine(y);
        for (int x = 0; x < image.width(); ++x, pixel += 4) {
            const uchar alpha = pixel[3];
            if (alpha == 255)
                continue;
            pixel[0] = std::min(pixel[0], alpha);
            pixel[1] = std::min(pixel[1], alpha);
            pixel[2] = std::min(pixel[2], alpha);
        }
    }
}

// The smallest rectangle that holds every pixel of `image` (32 bits per
// pixel) that is not transparent black; empty when there is none.
inline QRect paintedRect(const QImage &image)
{
    int left = image.width(), right = -1, top = -1, bottom = -1;
    for (int y = 0; y < image.height(); ++y) {
        const auto *row = reinterpret_cast<const quint32 *>(image.constScanLine(y));
        int first = -1, last = -1;
        for (int x = 0; x < image.width(); ++x) {
            if (row[x]) {
                if (first < 0)
                    first = x;
                last = x;
            }
        }
        if (first < 0)
            continue;
        if (top < 0)
            top = y;
        bottom = y;
        left = std::min(left, first);
        right = std::max(right, last);
    }
    return top < 0 ? QRect() : QRect(QPoint(left, top), QPoint(right, bottom));
}

} // namespace ewgl
