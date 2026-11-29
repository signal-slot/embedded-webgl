#!/usr/bin/env python3
"""Writes tests/runtime/canvas/data/images.js: small images in the formats the
runtime decodes, as base64, for tests/runtime/canvas/images.js.  Needs Pillow."""
import base64
import io
import pathlib

from PIL import Image

# 4 x 2, not premultiplied: the values a decoder must return exactly.
PIXELS = [
    (255, 0, 0, 255), (0, 255, 0, 255), (0, 0, 255, 255), (255, 255, 255, 255),
    (255, 0, 0, 128), (0, 0, 0, 0), (0, 0, 0, 255), (10, 20, 30, 255),
]


def encoded(image, fmt, **options):
    out = io.BytesIO()
    image.save(out, fmt, **options)
    return base64.b64encode(out.getvalue()).decode()


rgba = Image.new("RGBA", (4, 2))
rgba.putdata(PIXELS)
solid = Image.new("RGB", (8, 8), (200, 100, 50))
images = {
    "png": encoded(rgba, "PNG"),
    "webp": encoded(rgba, "WEBP", lossless=True, exact=True),
    "gif": encoded(solid, "GIF"),
    "jpeg": encoded(solid, "JPEG", quality=95),
    # A format the runtime must refuse although Qt could read it.
    "bmp": encoded(solid, "BMP"),
}
lines = ["// Written by tools/make-test-images.py; do not edit.", "'use strict';", "globalThis.testImages = {"]
lines += [f"    {name}: '{data}'," for name, data in images.items()]
lines += ["};", ""]
target = pathlib.Path(__file__).resolve().parent.parent / "tests/runtime/canvas/data/images.js"
target.write_text("\n".join(lines))
print(target)
