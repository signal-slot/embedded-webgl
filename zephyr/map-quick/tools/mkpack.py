#!/usr/bin/env python3
"""Packs a directory of map files into the block runtime/platform/native/localdata.h reads.

    mkpack.py OUT DIR

Every file under DIR is answered at LocalData::urlPrefix + its path relative
to DIR (style.json, tiles/14/14552/6451.pbf, ...).  Tiles are stored as they
are given: decompressed, as an HTTP client hands them to Mapbox GL JS.

On the Verdin AM62P the block is placed in the DDR above the GPU carveout
when the firmware is started (see src/main.cpp, localDataAddress).
"""
import os
import struct
import sys
import zlib


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    out, root = sys.argv[1:]
    paths = sorted(os.path.relpath(os.path.join(d, f), root).replace(os.sep, '/')
                   for d, _, files in os.walk(root) for f in files)
    names = [p.encode() for p in paths]
    index_size = sum(24 + (len(n) + 7) // 8 * 8 for n in names)
    offset = 32 + index_size
    index, blobs = b'', []
    for name, path in zip(names, paths):
        with open(os.path.join(root, path), 'rb') as f:
            data = f.read()
        offset = (offset + 7) // 8 * 8
        index += struct.pack('<IIQQ', len(name), 0, offset, len(data)) + name.ljust((len(name) + 7) // 8 * 8, b'\0')
        blobs.append((offset, data))
        offset += len(data)
    body = bytearray(offset - 32)
    body[0:len(index)] = index
    for at, data in blobs:
        body[at - 32:at - 32 + len(data)] = data
    header = b'MBRTDATA' + struct.pack('<IIQII', 1, len(names), offset, zlib.crc32(body), 0)
    with open(out, 'wb') as f:
        f.write(header + body)
    print(f'{out}: {len(names)} files, {offset} bytes')


if __name__ == '__main__':
    main()
