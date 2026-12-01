#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."

bin="$HOME/.local/bin"
cargo_bin="${CARGO_HOME:-$HOME/.cargo}/bin"
mkdir -p "$bin"
export PATH="$bin:$PATH"

if ! command -v cargo >/dev/null && [[ ! -x "$cargo_bin/cargo" ]]; then
  installer=$(mktemp -t opencut-rustup.XXXXXX)
  trap 'rm -f -- "$installer"' EXIT
  curl --fail --silent --show-error --location https://sh.rustup.rs --output "$installer"
  sh "$installer" -y --profile minimal --default-toolchain stable \
    --component rustfmt,clippy --no-modify-path
fi

for tool in cargo rustc rustup; do
  if ! command -v "$tool" >/dev/null && [[ -x "$cargo_bin/$tool" ]]; then
    ln -s "$cargo_bin/$tool" "$bin/$tool"
  fi
done

# Corepack uses Node's HTTP client, which needs explicit proxy support in Cloud.
export NODE_USE_ENV_PROXY=1
corepack enable --install-directory "$bin" pnpm
pnpm install --frozen-lockfile
cargo fetch --locked
