#!/bin/sh
set -eu

# The milling module is a crate of its own, built beside the modeling kernel.
cd "$(dirname "$0")/../cam"
cargo build --locked --release --lib --target wasm32-unknown-unknown "$@"
mkdir -p ../web/pkg
staged=$(mktemp -d ../web/pkg/.build.XXXXXX)
trap 'rm -rf "$staged"' EXIT
wasm-bindgen --target web --remove-name-section --omit-default-module-path --out-dir "$staged" \
    "${CARGO_TARGET_DIR:-../target}/wasm32-unknown-unknown/release/mircad_cam.wasm"
mv "$staged"/mircad_cam* ../web/pkg/
