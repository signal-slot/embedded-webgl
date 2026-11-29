// Small differences between the Qt versions the runtime builds with.
#pragma once

#include <QtGui/QImage>

#include <algorithm>

namespace mbrt {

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

} // namespace mbrt
