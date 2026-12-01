#!/usr/bin/env python3
"""Compares two pictures of the same map, pixel by pixel.

Usage: compare-images.py A.png B.png [DIFF.png] [--skip-bottom ROWS]

--skip-bottom leaves out the rows at the bottom, where the logo and the
attribution are: one side draws them with Qt and the other with CSS.

A picture with transparency is laid over white first, as a page shows it.

Prints the share of pixels whose largest channel difference exceeds each of a
few thresholds, and the mean absolute difference.  DIFF.png, when given, shows
A in grey with the pixels that differ by more than 32 in red.  Needs Pillow.
"""
import sys

from PIL import Image, ImageChops


def on_white(image):
    """The picture as a page shows it: what is transparent lets white through.

    A map that does not cover its canvas (a projection with empty corners, a
    custom layer that writes alpha) is transparent there in the runtime's
    picture, and white in a browser's picture of the page."""
    if image.mode not in ("RGBA", "LA"):
        return image.convert("RGB")
    image = image.convert("RGBA")
    page = Image.new("RGBA", image.size, (255, 255, 255, 255))
    return Image.alpha_composite(page, image).convert("RGB")


def main():
    skip = 0
    if "--skip-bottom" in sys.argv:
        at = sys.argv.index("--skip-bottom")
        skip = int(sys.argv[at + 1])
        del sys.argv[at:at + 2]
    a = on_white(Image.open(sys.argv[1]))
    b = on_white(Image.open(sys.argv[2]))
    if skip and a.size == b.size:
        a = a.crop((0, 0, a.size[0], a.size[1] - skip))
        b = b.crop((0, 0, b.size[0], b.size[1] - skip))
    print(f"sizes: {a.size} and {b.size}")
    if a.size != b.size:
        print("the sizes differ; nothing compared")
        return 1
    diff = ImageChops.difference(a, b)
    # The largest of the three channel differences, per pixel.
    r, g, bl = diff.split()
    worst = ImageChops.lighter(ImageChops.lighter(r, g), bl)
    histogram = worst.histogram()
    total = a.size[0] * a.size[1]
    for threshold in (0, 8, 32, 64, 128):
        over = sum(histogram[threshold + 1:])
        print(f"differ by more than {threshold:3d}: {100 * over / total:6.2f}% of the pixels")
    print(f"mean absolute difference: {sum(i * n for i, n in enumerate(histogram)) / total:.2f} of 255")
    if len(sys.argv) > 3:
        grey = a.convert("L").point(lambda v: 128 + v // 2).convert("RGB")
        mask = worst.point(lambda v: 255 if v > 32 else 0)
        grey.paste((255, 0, 0), mask=mask)
        grey.save(sys.argv[3])
    return 0


if __name__ == "__main__":
    sys.exit(main())
