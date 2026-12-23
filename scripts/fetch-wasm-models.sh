#!/bin/bash
# Fetches the pinned whisper-tiny WASM runtime + model files and prints
# their SHA-256 digests (the pin values used by 25b-wasm.js).
set -e
D=/tmp/wasm-files
mkdir -p "$D"; cd "$D"
fetch() { # url, out
  if [ -s "$2" ]; then echo "have $2"; return 0; fi
  echo "fetching $2 …"
  curl -sL --retry 3 -m 600 -o "$2" "$1"
  [ -s "$2" ] && echo "ok $2 ($(stat -c%s "$2") bytes)"
}
fetch "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js" transformers.min.js
fetch "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/ort-wasm.wasm" ort-wasm.wasm
fetch "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/ort-wasm-simd.wasm" ort-wasm-simd.wasm
fetch "https://huggingface.co/Xenova/whisper-tiny/resolve/main/config.json" config.json
fetch "https://huggingface.co/Xenova/whisper-tiny/resolve/main/preprocessor_config.json" preprocessor_config.json
fetch "https://huggingface.co/Xenova/whisper-tiny/resolve/main/tokenizer.json" tokenizer.json
fetch "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/encoder_model_quantized.onnx" encoder_model_quantized.onnx
fetch "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/decoder_model_merged_quantized.onnx" decoder_model_merged_quantized.onnx
echo "=== SHA-256 pins ==="
sha256sum transformers.min.js ort-wasm.wasm ort-wasm-simd.wasm config.json preprocessor_config.json tokenizer.json encoder_model_quantized.onnx decoder_model_merged_quantized.onnx
