// Sizes and conversions of pixel data for texture uploads and read-backs.
// Independent of the JavaScript engine and of OpenGL.

#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <vector>

namespace mbrt::pixels {

// Bytes of one pixel for an OpenGL ES 3.0 format and type; 0 when the pair
// is not known.
int bytesPerPixel(uint32_t format, uint32_t type);

// Number of channels an unsigned-byte format has; 0 when it is not one that
// an RGBA image can be reduced to.
int channelsOf(uint32_t format);

// Bytes that `depth` images of `width` x `height` pixels occupy when rows are
// padded to `alignment`; nothing when the size overflows.
std::optional<size_t> imageBytes(int width, int height, int depth, int bytesPerPixel, int alignment);

// Copies rows bottom-up.  `stride` is the padded row size.
void flipRows(const uint8_t *source, uint8_t *target, int height, size_t stride);

// Multiplies the colour channels of RGBA8 pixels by alpha, in place.
void premultiply(uint8_t *rgba, size_t pixelCount);
// The inverse, for a premultiplied source uploaded without premultiplication.
void unpremultiply(uint8_t *rgba, size_t pixelCount);

// Reduces tightly packed RGBA8 to `channels` (1 to 3) leading channels.
// `alphaOnly` takes the alpha channel instead (for ALPHA), and
// `luminanceAlpha` red and alpha (for LUMINANCE_ALPHA).
std::vector<uint8_t> reduceChannels(const uint8_t *rgba, size_t pixelCount, uint32_t format);

} // namespace mbrt::pixels
