#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS_DIR="$ROOT_DIR/models"
mkdir -p "$MODELS_DIR"

fetch_verified() {
  local url="$1"
  local dest="$2"
  local expected_bytes="$3"
  if [ -f "$dest" ] && [ "$(wc -c < "$dest")" -eq "$expected_bytes" ]; then
    echo "Verified existing $(basename "$dest") ($expected_bytes bytes)"
    return 0
  fi
  echo "Downloading $(basename "$dest")..."
  curl -fsSL --retry 3 -L "$url" -o "$dest"
  local actual
  actual="$(wc -c < "$dest")"
  if [ "$actual" -ne "$expected_bytes" ]; then
    echo "Size mismatch for $dest: expected $expected_bytes, got $actual" >&2
    exit 1
  fi
}

fetch_verified \
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin" \
  "$MODELS_DIR/ggml-base-q5_1.bin" \
  59707625

fetch_verified \
  "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin" \
  "$MODELS_DIR/ggml-silero-v6.2.0.bin" \
  885098
