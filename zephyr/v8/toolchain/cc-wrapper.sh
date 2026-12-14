#!/bin/sh
# Runs the Zephyr compiler without the flags that V8's Linux build files add
# and Zephyr's gcc does not take (-pthread: threads come from Zephyr itself).
compiler="$1"; shift
for arg; do
    shift
    case "$arg" in
    -pthread) ;;
    *) set -- "$@" "$arg" ;;
    esac
done
exec "$compiler" "$@"
