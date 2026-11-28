#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
cargo build --locked --release --target wasm32-unknown-unknown "$@"
wasm-bindgen --target web --remove-name-section --omit-default-module-path --out-dir web/pkg \
    "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/mircad_kernel.wasm"
gzip -9 -n -c web/pkg/mircad_kernel_bg.wasm > web/pkg/mircad_kernel_bg.wasm.gz
