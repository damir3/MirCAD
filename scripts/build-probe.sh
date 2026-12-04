#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
cargo build --locked --release --target wasm32-unknown-unknown "$@"
mkdir -p web/pkg
staged=$(mktemp -d web/pkg/.build.XXXXXX)
trap 'rm -rf "$staged"' EXIT
wasm-bindgen --target web --remove-name-section --omit-default-module-path --out-dir "$staged" \
    "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/mircad_kernel.wasm"
gzip -9 -n -c "$staged/mircad_kernel_bg.wasm" > "$staged/mircad_kernel_bg.wasm.gz"
mv "$staged"/mircad_kernel* web/pkg/
