# Third-party components

| Component | License | Use |
| --- | --- | --- |
| whisper.cpp + ggml models (ggerganov) | MIT | local ASR engine + model weights (downloaded, not bundled) |
| whisper-rs | MIT | Rust bindings to whisper.cpp |
| Tauri 2 and plugins | MIT / Apache-2.0 | desktop shell, single-instance, global shortcut, dialog |
| cpal | MIT/Apache-2.0 | microphone capture |
| enigo | MIT | keystroke insertion |
| active-win-pos-rs | MIT | active-window snapshot for safe insertion |
| FastAPI, SQLAlchemy, Uvicorn, Pydantic | MIT/BSD | licensing API |
| PyNaCl (libsodium) | ISC | Ed25519 signing/verification in the API |
| ed25519-dalek, base64, sha2, hex, thiserror, rusqlite, serde, reqwest, chrono, uuid, parking_lot | MIT/Apache-2.0/ISC | Rust dependencies |

Before shipping installers: (1) verify model redistribution terms — MIT
covers the code and weights, but confirm the specific quantization files
you ship; (2) run a full SBOM pass; (3) honor trademark checks for the
product name per the PRD.

This project contains no third-party product code, branding, text or
assets. All artwork (icons), UI text and code in this repository are
original work for PrepFlow.
