#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Install only the Picoport client. Cargo handles the checkout and build.
set -euo pipefail

main() {
    local cargo_home="${CARGO_HOME:-$HOME/.cargo}"
    local -a runner=(cargo)

    # A broken system Cargo can shadow a working rustup installation.
    if ! { cargo --version; } >/dev/null 2>&1; then
        if rustup run stable cargo --version >/dev/null 2>&1; then
            runner=(rustup run stable cargo)
        elif "$cargo_home/bin/rustup" run stable cargo --version >/dev/null 2>&1; then
            runner=("$cargo_home/bin/rustup" run stable cargo)
        else
            printf '%s\n' 'Picoport needs a working Rust toolchain. Install stable Rust from https://rustup.rs/ and retry.' >&2
            return 1
        fi
    fi

    "${runner[@]}" install --locked --git https://github.com/picoport/picoport.git --bin picoport

    local bin="${CARGO_INSTALL_ROOT:-$cargo_home}/bin"
    if [[ -x "$bin/picoport" && "$(command -v picoport || true)" != "$bin/picoport" ]]; then
        printf 'To use this installation in your shell, run\n  export PATH=%q:"$PATH"\n' "$bin"
    fi
    printf '%s\n' 'Check the installation with picoport --version'
}

# Parse the whole function before invoking it when downloaded through a pipe.
main </dev/null
