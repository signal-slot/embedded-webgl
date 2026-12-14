#!/usr/bin/env python3
# Makes decode.js, the audio files of the test decode.js as base64 text.
# Run it by hand when a file must change; its result is in the repository,
# so the tests need none of these tools:
#
#   python3 tests/runtime/webaudio/data/make.py
#
# Needs ffmpeg (with libmp3lame and libvorbis) and writes only decode.js,
# beside this file; what it makes on the way goes to a temporary directory.
#
# The sound of every file: 0.05 s (2205 frames) at 44100 Hz; left a sine of 441 Hz with an
# amplitude of 0.5, right a sine of 882 Hz with an amplitude of 0.25.  The
# mono files have the left channel.  441 Hz is 100 frames for a period.

import base64, math, os, struct, subprocess, sys, tempfile

RATE, FRAMES = 44100, 2205
left = [0.5 * math.sin(2 * math.pi * 441 * n / RATE) for n in range(FRAMES)]
right = [0.25 * math.sin(2 * math.pi * 882 * n / RATE) for n in range(FRAMES)]


def wav(path, channels, code, bits, pack, rate=RATE):
    """A WAV file written here, byte for byte: `code` 1 is PCM, 3 is float."""
    frames = b''.join(b''.join(pack(channel[n]) for channel in channels) for n in range(0, FRAMES, RATE // rate))
    block = len(channels) * bits // 8
    header = struct.pack('<4sI4s4sIHHIIHH4sI', b'RIFF', 36 + len(frames), b'WAVE', b'fmt ', 16, code, len(channels), rate, rate * block, block, bits, b'data', len(frames))
    with open(path, 'wb') as file:
        file.write(header + frames)


def ffmpeg(source, target, *options):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', source, '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', *options, target], check=True)


files = {}
with tempfile.TemporaryDirectory() as work:
    path = lambda name: os.path.join(work, name)
    # WAV, written above without any tool.
    wav(path('pcm16-stereo.wav'), [left, right], 1, 16, lambda v: struct.pack('<h', round(v * 32767)))
    wav(path('pcm8-mono.wav'), [left], 1, 8, lambda v: struct.pack('<B', round(v * 127) + 128))
    wav(path('pcm24-mono.wav'), [left], 1, 24, lambda v: struct.pack('<i', round(v * 8388607))[:3])
    wav(path('float32-mono.wav'), [left], 3, 32, lambda v: struct.pack('<f', v))
    # Every fourth frame: the same tones at 11025 Hz, for the test of resampling.
    wav(path('pcm16-mono-11025.wav'), [left], 1, 16, lambda v: struct.pack('<h', round(v * 32767)), RATE // 4)
    # The others are encoded by ffmpeg from the 16 bit stereo file.
    source = path('pcm16-stereo.wav')
    ffmpeg(source, path('stereo.flac'), '-c:a', 'flac')
    ffmpeg(source, path('stereo.mp3'), '-c:a', 'libmp3lame', '-b:a', '64k')
    ffmpeg(source, path('stereo.ogg'), '-c:a', 'libvorbis', '-q:a', '2')
    ffmpeg(source, path('stereo.m4a'), '-c:a', 'aac', '-b:a', '128k')
    for name in sorted(os.listdir(work)):
        with open(path(name), 'rb') as file:
            files[name] = file.read()

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'decode.js'), 'w') as out:
    out.write('// Made by make.py, which says what the files hold.  Do not edit.\n')
    out.write("'use strict';\nglobalThis.audioFiles = {\n")
    for name, data in files.items():
        out.write(f"    '{name}': '{base64.b64encode(data).decode()}',\n")
    out.write('};\n')
for name, data in files.items():
    print(f'{name}: {len(data)} bytes', file=sys.stderr)
