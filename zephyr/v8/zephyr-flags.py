#!/usr/bin/env python3
"""Prints the compile flags of a configured Zephyr application's C++ file, as
GN args for //build/toolchain/zephyr (zephyr_cflags), without the flags V8's
own build sets (optimization, warnings, debug info, language level) and
without what the application adds for V8 itself (V8's include directories,
V8_GN_HEADER, the prelude: the toolchain adds that one)."""
import json, shlex, sys

build, source = sys.argv[1], sys.argv[2]
entry = next(x for x in json.load(open(f'{build}/compile_commands.json')) if x['file'].endswith(source))
args = shlex.split(entry['command'])[1:]
keep, i = [], 0
while i < len(args):
    a = args[i]
    if a in ('-o', '-c'):
        i += 2
        continue
    if a == '-include' and args[i + 1].endswith('zephyr-prelude.h'):
        i += 2
        continue
    if a in ('-isystem', '-imacros'):
        keep += [a, args[i + 1]]
        i += 2
        continue
    i += 1
    if a.endswith(('.obj', source)):
        continue
    if a.startswith(('-W', '-O', '-g', '-std=', '-fmacro-prefix-map', '-fdiagnostics-color')):
        continue
    if a == '-DV8_GN_HEADER' or (a.startswith('-I') and '/v8-build/' in a):
        continue
    if a in ('-fno-exceptions', '-fno-rtti', '-fno-strict-aliasing', '-fno-reorder-functions', '-fno-defer-pop'):
        continue
    keep.append(a)
print(' '.join(shlex.quote(a) for a in keep))
