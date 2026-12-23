# Building PrepFlow

## Shared core (Rust) — headless-friendly

```bash
cargo test                       # 61 tests, no system dependencies
cargo build --release -p prepflow-core
```

## Desktop app (Tauri 2)

Prerequisites:

- **Rust** stable via https://rustup.rs
- **Tauri CLI**: `cargo install tauri-cli`
- Linux (Debian/Ubuntu): `sudo apt install libwebkit2gtk-4.1-dev
  build-essential libssl-dev libgtk-3-dev libayatana-appindicator3-dev
  librsvg2-dev` ( Fedora/AL equivalents: `webkit2gtk4.1-devel gtk3-devel
  librsvg2-devel libappindicator-gtk3-devel` )
- macOS: Xcode Command Line Tools
- Windows: MSVC + WebView2 runtime

Build and run:

```bash
cd apps/desktop/src-tauri
cargo tauri dev            # development run
cargo tauri build          # installers (dmg/msi/nsis/AppImage/deb/rpm)
```

macOS bundles need `.icns`; generate once from the source square:

```bash
cargo tauri icon icons/icon.png
```

### Feature flags

The backend's optional integrations are cargo features (all on by default):

| Feature | Provides | Without it |
| --- | --- | --- |
| `local-asr` | whisper.cpp engine (C/C++ compile) | ASR returns "feature not compiled" |
| `audio` | microphone capture (cpal) | dictation start reports the missing feature |
| `insertion` | target snapshot + keystroke typing | results stay in the overlay for review/copy |
| `network` | licensing client, model downloads, AI calls | offline-only build; cached license still verifies |

A headless logic check without any of them:

```bash
cd apps/desktop/src-tauri
cargo check --no-default-features
```

(This machine-independent check works anywhere Rust runs; the full app
additionally needs the Tauri system prerequisites above.)

## Browser companion

Single self-contained HTML file — no build needed. Regenerate from the
part sources:

```bash
cd apps/browser-companion
python3 build.py     # dist/prepflow-browser-companion.html
```

Then open `dist/prepflow-browser-companion.html` in any modern browser.

## Licensing API

```bash
cd services/licensing-api
pip install -r requirements.txt
python -m pytest                                    # 106 tests
PREPFLOW_SEED_DEMO_CODES=true uvicorn app.main:app --reload
```

For Whop webhook/checkout testing without a live Whop account, a mock
provider is included:

```bash
python3 scripts/mock_whop_api.py     # 127.0.0.1:8901, request log at
                                      # /tmp/mock-whop-requests.log
WHOP_WEBHOOK_SECRET=ws_... WHOP_API_KEY=k WHOP_ACCOUNT_ID=biz_... \
WHOP_AI_MONTHLY_VARIANT_ID=plan_... WHOP_AI_YEARLY_VARIANT_ID=plan_... \
PREPFLOW_WHOP_API_BASE_OVERRIDE=http://127.0.0.1:8901/api/v1 \
PREPFLOW_SEED_DEMO_CODES=true uvicorn app.main:app --reload
```

Production: PostgreSQL via `PREPFLOW_DATABASE_URL`, signing seed via
`PREPFLOW_SIGNING_SEED_HEX`, admin token via `PREPFLOW_ADMIN_TOKEN`,
Whop credentials via `WHOP_*` (production fails fast without them) —
see the API README and `docs/WHOP-SETUP.md` for the full deployment
runbook. Databases from the previous Stripe integration are migrated
automatically and safely at startup (archived to
`billing_legacy_stripe`).

## Desktop UI development without the shell

The desktop UI (`apps/desktop/ui`) runs in a plain browser with a mock
backend over localStorage:

```bash
cd apps/desktop/ui && python3 -m http.server 8902
# open http://localhost:8902/index.html  → "browser mock" badge
```

Under Tauri the same files call the Rust backend through the invoke
adapter (`js/backend.js`) with no code changes.
