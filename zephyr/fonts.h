// The font files of the image (EWGL_ZEPHYR_FONTS, runtime.cmake): Zephyr has
// no file system, so they are bytes in the image, and the application hands
// them to the graphics library with ewgfx_fonts_add().

#pragma once

#include <cstddef>
#include <cstdint>

struct EwglFont {
    const uint8_t *data;
    size_t size;
};

// Ended by an entry whose data is null.
extern "C" const EwglFont ewgl_fonts[];
