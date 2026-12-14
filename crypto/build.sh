#!/usr/bin/env bash
# Build the VuCall crypto core to WebAssembly and copy it where the
# Next.js static export serves it from (public/crypto/).
#
# Requirements: Rust with the wasm32-unknown-unknown target installed
# (`rustup target add wasm32-unknown-unknown`). No wasm-bindgen needed:
# the module exposes a raw C ABI and imports only env.vc_host_random
# (see crypto/README.md and crypto/.cargo/config.toml).
set -euo pipefail

cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"

cargo build --target wasm32-unknown-unknown --release

mkdir -p ../public/crypto
cp target/wasm32-unknown-unknown/release/vucall_crypto.wasm \
   ../public/crypto/vucall_crypto.wasm

echo "public/crypto/vucall_crypto.wasm: $(stat -c%s ../public/crypto/vucall_crypto.wasm) bytes"
