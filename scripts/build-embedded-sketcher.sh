#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
root=$PWD
target=${CARGO_TARGET_DIR:-$root/build/sketcher-target}
case "$target" in
    /*) ;;
    *) target=$root/$target ;;
esac
sketcher_source=${SVG_SKETCHER_SOURCE:-vendor/svg-sketcher}
mkdir -p build
staged=$(mktemp -d "$root/build/sketcher.XXXXXX")
trap 'rm -rf "$staged"' EXIT
tar -C "$sketcher_source" \
    --exclude=.git \
    --exclude=.codegraph \
    --exclude=target \
    --exclude=node_modules \
    --exclude=dist \
    --exclude=dist-bench \
    --exclude=public/kernel \
    -cf - . | tar -C "$staged" -xf -
cp integration/sketcher-entry.ts "$staged/src/main.ts"
cp integration/sketcher-bridge.ts "$staged/src/mircad-embed.ts"
cp integration/sketcher-automation.ts "$staged/src/mircad-automation.ts"
cp integration/sketcher-headless.ts "$staged/src/mircad-headless.ts"
cp integration/mircad-header.css "$staged/src/mircad-header.css"
cp integration/sketcher-projection.ts "$staged/src/mircad-projection.ts"
cp frontend/public/favicon.svg "$staged/public/mircad.svg"
cp frontend/src/sketchProtocol.ts "$staged/src/mircad-protocol.ts"

sh scripts/build-sketcher-kernel.sh "$staged" "$staged/public/kernel" "$target" "$@"
cd "$staged"
"$root/node_modules/.bin/tsc"
"$root/node_modules/.bin/vite" build --outDir "$root/dist/sketcher" --emptyOutDir
