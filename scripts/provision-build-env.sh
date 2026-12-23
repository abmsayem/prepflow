#!/bin/bash
# Re-provisions the user-local Rust + webkit2gtk sysroot this sandbox needs
# to compile the Tauri app without root. Idempotent; run from anywhere.
set -e
mkdir -p /tmp/sysroot-debs /tmp/sysroot

# 1) Rust toolchain (user-local)
if ! command -v cargo >/dev/null 2>&1 && [ ! -f "$HOME/.cargo/env" ]; then
  curl -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal
fi
source "$HOME/.cargo/env"

# 2) webkit2gtk dev closure extracted into a user-owned sysroot
cd /tmp/sysroot-debs
PKGS="libwebkit2gtk-4.1-dev libgtk-3-dev libglib2.0-dev libgobject-2.0-dev
libcairo2-dev libpango1.0-dev libgdk-pixbuf-2.0-dev libsoup-3.0-dev
libjavascriptcoregtk-4.1-dev libssl-dev libxdo-dev libclang-19-dev
libclang-cpp19-dev llvm-19-dev libayatana-appindicator3-dev librsvg2-dev
libasound2-dev libasound2t64"
for p in $PKGS; do
  apt download "$p" 2>/dev/null || echo "skip $p (unavailable)"
done
# dependency closure of the dev packages (headers + libs + pkg-config files)
DEPS=$(apt-cache depends --recurse --no-recommends --no-suggests \
        --no-conflicts --no-breaks --no-replaces --no-enhances \
        libwebkit2gtk-4.1-dev libgtk-3-dev libxdo-dev libayatana-appindicator3-dev \
        libclang-19-dev llvm-19-dev 2>/dev/null | grep "^\w" | sort -u || true)
for p in $DEPS; do
  apt download "$p" 2>/dev/null || true
done
for f in *.deb; do dpkg -x "$f" /tmp/sysroot; done
echo "sysroot ready: $(du -sh /tmp/sysroot | cut -f1)"

# 3) env for compiling against the sysroot (bindgen needs clang's builtin
#    headers — stdbool.h & friends — plus the host's C includes)
cat <<'ENVEOF'
Compile env (paste before cargo):
  source "$HOME/.cargo/env"
  export PKG_CONFIG_SYSROOT_DIR=/tmp/sysroot
  export PKG_CONFIG_PATH=/tmp/sysroot/usr/lib/x86_64-linux-gnu/pkgconfig:/tmp/sysroot/usr/share/pkgconfig
  export LIBCLANG_PATH=/tmp/sysroot/usr/lib/llvm-19/lib
  export BINDGEN_EXTRA_CLANG_ARGS_x86_64_unknown_linux_gnu="--sysroot=/tmp/sysroot -I/tmp/sysroot/usr/include -I/tmp/sysroot/usr/lib/llvm-19/lib/clang/19/include -I/usr/include"
ENVEOF
ls /tmp/sysroot/usr/lib/llvm-19/lib/libclang* 2>/dev/null | head -3
