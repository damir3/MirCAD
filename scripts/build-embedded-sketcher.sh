#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
root=$PWD
target=${CARGO_TARGET_DIR:-$root/build/sketcher-target}
case "$target" in
    /*) ;;
    *) target=$root/$target ;;
esac
CARGO_TARGET_DIR=$target
export CARGO_TARGET_DIR
sketcher_source=${SVG_SKETCHER_SOURCE:-vendor/svg-sketcher}
sketcher_rev=$(git -C "$sketcher_source" rev-parse --verify HEAD)
mkdir -p build
staged=$(mktemp -d "$root/build/sketcher.XXXXXX")
trap 'rm -rf "$staged"' EXIT
git -C "$sketcher_source" archive --output "$staged/source.tar" "$sketcher_rev"
tar -xf "$staged/source.tar" -C "$staged"
rm "$staged/source.tar"
patch -s -p1 -d "$staged" < integration/svg-sketcher.patch
cp integration/sketcher-bridge.ts "$staged/src/mircad-embed.ts"
cp frontend/src/sketchProtocol.ts "$staged/src/mircad-protocol.ts"

cd "$staged"
cargo build --locked --release --target wasm32-unknown-unknown -p sketcher-wasm "$@"
wasm-bindgen --target web --out-dir public/kernel --out-name sketcher_wasm \
    "$target/wasm32-unknown-unknown/release/sketcher_wasm.wasm"
"$root/node_modules/.bin/tsc"
"$root/node_modules/.bin/vite" build --outDir "$root/dist/sketcher" --emptyOutDir
