#include "webgl/pixels.h"

#include <cstring>

namespace ewgl::pixels {

namespace {

// OpenGL ES 3.0 constants; this file does not include an OpenGL header.
enum : uint32_t {
    BYTE = 0x1400, UNSIGNED_BYTE = 0x1401, SHORT = 0x1402, UNSIGNED_SHORT = 0x1403, INT = 0x1404, UNSIGNED_INT = 0x1405,
    FLOAT = 0x1406, HALF_FLOAT = 0x140B,
    UNSIGNED_SHORT_4_4_4_4 = 0x8033, UNSIGNED_SHORT_5_5_5_1 = 0x8034, UNSIGNED_SHORT_5_6_5 = 0x8363,
    UNSIGNED_INT_2_10_10_10_REV = 0x8368, UNSIGNED_INT_10F_11F_11F_REV = 0x8C3B, UNSIGNED_INT_5_9_9_9_REV = 0x8C3E,
    UNSIGNED_INT_24_8 = 0x84FA, FLOAT_32_UNSIGNED_INT_24_8_REV = 0x8DAD,
    DEPTH_COMPONENT = 0x1902, RED = 0x1903, ALPHA = 0x1906, RGB = 0x1907, RGBA = 0x1908, LUMINANCE = 0x1909,
    LUMINANCE_ALPHA = 0x190A, RG = 0x8227, RG_INTEGER = 0x8228, DEPTH_STENCIL = 0x84F9, RED_INTEGER = 0x8D94,
    RGB_INTEGER = 0x8D98, RGBA_INTEGER = 0x8D99
};

int components(uint32_t format)
{
    switch (format) {
    case RED: case RED_INTEGER: case DEPTH_COMPONENT: case ALPHA: case LUMINANCE: return 1;
    case RG: case RG_INTEGER: case LUMINANCE_ALPHA: return 2;
    case RGB: case RGB_INTEGER: return 3;
    case RGBA: case RGBA_INTEGER: return 4;
    default: return 0;
    }
}

} // namespace

int bytesPerPixel(uint32_t format, uint32_t type)
{
    switch (type) {
    case UNSIGNED_SHORT_4_4_4_4: case UNSIGNED_SHORT_5_5_5_1: case UNSIGNED_SHORT_5_6_5:
        return 2;
    case UNSIGNED_INT_2_10_10_10_REV: case UNSIGNED_INT_10F_11F_11F_REV: case UNSIGNED_INT_5_9_9_9_REV:
        return 4;
    case UNSIGNED_INT_24_8:
        return format == DEPTH_STENCIL ? 4 : 0;
    case FLOAT_32_UNSIGNED_INT_24_8_REV:
        return format == DEPTH_STENCIL ? 8 : 0;
    default:
        break;
    }
    const int count = components(format);
    switch (type) {
    case BYTE: case UNSIGNED_BYTE: return count;
    case SHORT: case UNSIGNED_SHORT: case HALF_FLOAT: return count * 2;
    case INT: case UNSIGNED_INT: case FLOAT: return count * 4;
    default: return 0;
    }
}

int channelsOf(uint32_t format)
{
    switch (format) {
    case RED: case ALPHA: case LUMINANCE: return 1;
    case RG: case LUMINANCE_ALPHA: return 2;
    case RGB: return 3;
    case RGBA: return 4;
    default: return 0;
    }
}

std::optional<size_t> imageBytes(int width, int height, int depth, int bytesPerPixel, int alignment)
{
    if (width < 0 || height < 0 || depth < 0 || bytesPerPixel <= 0 || alignment <= 0)
        return std::nullopt;
    if (width == 0 || height == 0 || depth == 0)
        return size_t(0);
    // All factors are below 2^31, so the products fit in 128 bits; check each step against size_t.
    const unsigned __int128 row = static_cast<unsigned __int128>(width) * unsigned(bytesPerPixel);
    const unsigned __int128 stride = (row + unsigned(alignment) - 1) / unsigned(alignment) * unsigned(alignment);
    // The last row of the last image is not padded.
    const unsigned __int128 total = stride * (static_cast<unsigned __int128>(height) * unsigned(depth) - 1) + row;
    if (total > static_cast<unsigned __int128>(SIZE_MAX / 2))
        return std::nullopt;
    return size_t(total);
}

void flipRows(const uint8_t *source, uint8_t *target, int height, size_t stride)
{
    for (int y = 0; y < height; ++y)
        memcpy(target + size_t(y) * stride, source + size_t(height - 1 - y) * stride, stride);
}

void premultiply(uint8_t *rgba, size_t pixelCount)
{
    for (size_t i = 0; i < pixelCount; ++i, rgba += 4) {
        const unsigned alpha = rgba[3];
        if (alpha == 255)
            continue;
        for (int c = 0; c < 3; ++c)
            rgba[c] = uint8_t((rgba[c] * alpha + 127) / 255);
    }
}

void unpremultiply(uint8_t *rgba, size_t pixelCount)
{
    for (size_t i = 0; i < pixelCount; ++i, rgba += 4) {
        const unsigned alpha = rgba[3];
        if (alpha == 255 || alpha == 0)
            continue;
        for (int c = 0; c < 3; ++c) {
            const unsigned value = (rgba[c] * 255u + alpha / 2) / alpha;
            rgba[c] = uint8_t(value > 255 ? 255 : value);
        }
    }
}

std::vector<uint8_t> reduceChannels(const uint8_t *rgba, size_t pixelCount, uint32_t format)
{
    const int channels = channelsOf(format);
    std::vector<uint8_t> out(pixelCount * size_t(channels));
    uint8_t *to = out.data();
    for (size_t i = 0; i < pixelCount; ++i, rgba += 4) {
        switch (format) {
        case ALPHA: *to++ = rgba[3]; break;
        case LUMINANCE_ALPHA: *to++ = rgba[0]; *to++ = rgba[3]; break;
        default:
            for (int c = 0; c < channels; ++c)
                *to++ = rgba[c];
        }
    }
    return out;
}

} // namespace ewgl::pixels
