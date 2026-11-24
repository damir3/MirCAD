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
cp integration/sketcher-entry.ts "$staged/src/main.ts"
cp integration/sketcher-bridge.ts "$staged/src/mircad-embed.ts"
cp integration/mircad-header.css "$staged/src/mircad-header.css"
cp integration/sketcher-projection.ts "$staged/src/mircad-projection.ts"
cp integration/mircad-projection.css "$staged/src/mircad-projection.css"
cp frontend/public/favicon.svg "$staged/public/mircad.svg"
cp frontend/src/sketchProtocol.ts "$staged/src/mircad-protocol.ts"

cd "$staged"
cargo build --locked --release --target wasm32-unknown-unknown -p sketcher-wasm "$@"
wasm-bindgen --target web --out-dir public/kernel --out-name sketcher_wasm \
    "$target/wasm32-unknown-unknown/release/sketcher_wasm.wasm"
"$root/node_modules/.bin/tsc"
"$root/node_modules/.bin/vite" build --outDir "$root/dist/sketcher" --emptyOutDir
