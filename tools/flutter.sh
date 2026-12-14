#!/bin/sh
# Runs flutter (or dart, as tools/flutter.sh dart ...) with its package cache
# inside the repository, third_party/pub-cache, so that nothing is written to
# ~/.pub-cache.
# Usage: tools/flutter.sh ARGUMENT...
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$root/third_party/pub-cache"
export PUB_CACHE="$root/third_party/pub-cache"
if [ "${1:-}" = dart ]; then
    shift
    exec dart "$@"
fi
exec flutter --suppress-analytics "$@"
