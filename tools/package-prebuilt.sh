#!/bin/sh
# Makes the archive of the library that the Rust crate's build script
# downloads (bindings/rust/build.rs), and writes its SHA-256 into the crate's
# list (bindings/rust/prebuilt.sha256).
#
# Usage: package-prebuilt.sh BUILD_DIR TARGET OUTPUT_DIR
#   BUILD_DIR   a CMake build of this repository for TARGET; it has
#               libembedded-webgl.so.0 and icudtl.dat
#   TARGET      the Rust target the library is for (x86_64-unknown-linux-gnu,
#               aarch64-unknown-linux-gnu)
#   OUTPUT_DIR  where the archive goes
# STRIP names the strip program for TARGET (default: strip).
#
# The archive embedded-webgl-VERSION-TARGET.tar.gz holds, at its top:
#   libembedded-webgl.so.0   the runtime with V8 inside, without debug
#                            information
#   libembedded-webgl.so     a link to it, for the linker
#   icudtl.dat               V8's ICU data; the library reads it from its
#                            own directory
#   LICENSES/                this project's licences, V8's, and those of the
#                            Rust crates in the library
set -eu
if [ $# -ne 3 ]; then
    sed -n '2,22p' "$0" >&2
    exit 2
fi
build=$(cd "$1" && pwd)
target=$2
mkdir -p "$3"
output=$(cd "$3" && pwd)
root=$(cd "$(dirname "$0")/.." && pwd)
crate=$root/bindings/rust
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$crate/Cargo.toml" | head -1)
name=embedded-webgl-$version-$target.tar.gz

for file in libembedded-webgl.so.0 icudtl.dat; do
    [ -f "$build/$file" ] || { echo "$build/$file is not there: build the target embedded-webgl first" >&2; exit 1; }
done

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp "$build/libembedded-webgl.so.0" "$build/icudtl.dat" "$stage/"
"${STRIP:-strip}" --strip-unneeded "$stage/libembedded-webgl.so.0"
ln -s libembedded-webgl.so.0 "$stage/libembedded-webgl.so"

licenses=$stage/LICENSES
mkdir -p "$licenses/v8" "$licenses/crates"
cp "$root/LICENSE-MIT" "$root/LICENSE-APACHE" "$licenses/"
# V8, with this project's patches (tools/v8-patches.sh).  Its LICENSE names
# the parts with their own terms; those files and ICU's are copied too.
v8=$root/third_party/v8-build/v8
cp "$v8"/LICENSE "$v8"/LICENSE.* "$licenses/v8/"
cp "$v8/third_party/icu/LICENSE" "$licenses/v8/LICENSE.icu"
for part in zlib abseil-cpp fp16 fast_float simdutf highway dragonbox libc++ libc++abi rapidhash-v8 siphash utf8-decoder fadec; do
    for file in "$v8/third_party/$part"/LICENSE "$v8/third_party/$part"/LICENSE.txt "$v8/third_party/$part"/LICENSE.TXT "$v8/third_party/$part"/src/LICENSE "$v8/third_party/$part"/src/LICENSE.txt "$v8/third_party/$part"/src/LICENSE.TXT; do
        if [ -f "$file" ]; then
            cp "$file" "$licenses/v8/LICENSE.$part"
            break
        fi
    done
done
# The Rust crates in the library (runtime/rust): the licence files each
# crate ships, under its name and version.
cargo metadata --format-version 1 --locked --manifest-path "$root/runtime/rust/Cargo.toml" --filter-platform "$target" |
    python3 -c '
import json, os, shutil, sys
out = sys.argv[1]
meta = json.load(sys.stdin)
listing = []
for package in sorted(meta["packages"], key=lambda p: (p["name"], p["version"])):
    if package["source"] is None:
        continue  # this repository
    directory = os.path.dirname(package["manifest_path"])
    name = "%s-%s" % (package["name"], package["version"])
    listing.append("%s: %s" % (name, package.get("license") or "see its files"))
    for entry in sorted(os.listdir(directory)):
        if entry.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE")) and os.path.isfile(os.path.join(directory, entry)):
            os.makedirs(os.path.join(out, name), exist_ok=True)
            shutil.copy(os.path.join(directory, entry), os.path.join(out, name, entry))
with open(os.path.join(out, "INDEX.txt"), "w") as index:
    index.write("\n".join(listing) + "\n")
' "$licenses/crates"
cat > "$licenses/README.txt" <<EOF
embedded-webgl $version for $target

libembedded-webgl.so.0 is licensed under MIT or Apache-2.0, at your option
(LICENSE-MIT, LICENSE-APACHE).  It contains:

- V8, with patches of this project (the directory v8: V8's licence and
  those of the parts inside it, ICU among them).  The patches are in the
  repository: zephyr/v8/patches, applied by tools/v8-patches.sh.
- Rust crates (the directory crates: INDEX.txt lists each with its licence;
  the licence files that a crate ships are in its directory).

It uses, and does not contain: the C and C++ standard libraries, EGL and
OpenGL ES, libcurl.
EOF

tar -C "$stage" --owner=0 --group=0 --numeric-owner --sort=name --mtime='2000-01-01 00:00Z' -cf - . | gzip -9n > "$output/$name"
sum=$(sha256sum "$output/$name" | cut -d' ' -f1)
list=$crate/prebuilt.sha256
grep -v "  $name\$" "$list" > "$list.new" || true
echo "$sum  $name" >> "$list.new"
mv "$list.new" "$list"
echo "$output/$name"
echo "sha256 $sum ($(du -h "$output/$name" | cut -f1); the library $(du -h "$stage/libembedded-webgl.so.0" | cut -f1))"
