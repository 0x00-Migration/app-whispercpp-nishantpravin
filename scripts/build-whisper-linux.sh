#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPSTREAM_DIR="$ROOT_DIR/upstream"
VENDOR_DIR="$ROOT_DIR/vendor/linux-x86_64"
BUILD_DIR="${TMPDIR:-/tmp}/whisper-cpp-linux-build"

if [ ! -f "$UPSTREAM_DIR/CMakeLists.txt" ]; then
  echo "ERROR: upstream/ submodule not found. Run: git submodule update --init --recursive" >&2
  exit 1
fi

rm -rf "$BUILD_DIR" "$VENDOR_DIR/bin" "$VENDOR_DIR/lib"
mkdir -p "$BUILD_DIR" "$VENDOR_DIR/bin" "$VENDOR_DIR/lib"

cmake -S "$UPSTREAM_DIR" -B "$BUILD_DIR" \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF \
  -DGGML_SSE42=ON \
  -DGGML_AVX=ON \
  -DGGML_AVX2=ON \
  -DGGML_FMA=ON \
  -DGGML_F16C=ON \
  -DGGML_AVX512=OFF \
  -DGGML_OPENMP=ON \
  -DWHISPER_BUILD_EXAMPLES=ON \
  -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_SERVER=OFF \
  -DWHISPER_COMMON_FFMPEG=OFF \
  -DWHISPER_SDL2=OFF \
  -DWHISPER_CURL=OFF

cmake --build "$BUILD_DIR" --config Release --target whisper-cli -j"$(nproc)"

BIN_CANDIDATE=""
if [ -x "$BUILD_DIR/bin/whisper-cli" ]; then
  BIN_CANDIDATE="$BUILD_DIR/bin/whisper-cli"
elif [ -x "$BUILD_DIR/examples/cli/whisper-cli" ]; then
  BIN_CANDIDATE="$BUILD_DIR/examples/cli/whisper-cli"
fi

if [ -z "$BIN_CANDIDATE" ]; then
  echo "ERROR: Built whisper-cli binary not found in $BUILD_DIR" >&2
  find "$BUILD_DIR" -maxdepth 4 -type f -executable >&2
  exit 1
fi

cp "$BIN_CANDIDATE" "$VENDOR_DIR/bin/whisper-cli"
chmod 755 "$VENDOR_DIR/bin/whisper-cli"
strip --strip-unneeded "$VENDOR_DIR/bin/whisper-cli" || true

# Copy any non-glibc runtime shared libraries (e.g. libgomp) so the bundle runs on clean containers
GLIBC_ALLOW='^(linux-vdso\.so|ld-linux-x86-64\.so|libc\.so|libm\.so|libpthread\.so|libdl\.so|librt\.so|libstdc\+\+\.so|libgcc_s\.so)'
ldd "$VENDOR_DIR/bin/whisper-cli" | awk '/=> \// {print $3}' | while read -r lib; do
  base="$(basename "$lib")"
  if [[ "$base" =~ $GLIBC_ALLOW ]]; then
    continue
  fi
  if [ -f "$lib" ]; then
    cp -L "$lib" "$VENDOR_DIR/lib/$base"
    chmod 755 "$VENDOR_DIR/lib/$base"
  fi
done

if command -v patchelf >/dev/null 2>&1; then
  patchelf --set-rpath '$ORIGIN/../lib' "$VENDOR_DIR/bin/whisper-cli"
  for sofile in "$VENDOR_DIR/lib/"*.so*; do
    [ -f "$sofile" ] || continue
    patchelf --set-rpath '$ORIGIN' "$sofile" || true
  done
fi

echo "=== ldd verification ==="
LD_LIBRARY_PATH="$VENDOR_DIR/lib" "$VENDOR_DIR/bin/whisper-cli" --version
ldd "$VENDOR_DIR/bin/whisper-cli" || true
rm -rf "$BUILD_DIR"
