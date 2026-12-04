#!/bin/sh
set -eu

source=$1
output=$2
target=$3
shift 3

cd "$source"
cargo build --locked --release --target wasm32-unknown-unknown --target-dir "$target" -p sketcher-wasm "$@"
wasm-bindgen --target web --out-dir "$output" --out-name sketcher_wasm \
    "$target/wasm32-unknown-unknown/release/sketcher_wasm.wasm"
