#!/bin/bash
# Tauri app compile check against the user-local webkit2gtk sysroot
source "$HOME/.cargo/env"
export PKG_CONFIG_SYSROOT_DIR=/tmp/sysroot
export PKG_CONFIG_PATH=/tmp/sysroot/usr/lib/x86_64-linux-gnu/pkgconfig:/tmp/sysroot/usr/share/pkgconfig
export PATH="$HOME/.local/bin:$PATH"
cd /home/z/my-project/prepflow/apps/desktop/src-tauri
cargo check --no-default-features "$@"
