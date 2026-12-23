# PrepFlow

**Private, local-first voice dictation.** Press a global shortcut, speak, and
accurate, cleaned text is typed into whatever application you are using — with
speech recognition running on your machine, audio and transcripts staying on
your device by default, and no recurring fee for the core product.

This repository is the complete product: the Tauri 2 desktop app with local
whisper.cpp inference, the shared Rust core (deterministic cleanup pipeline,
vocabulary engine, Ed25519 entitlements, SQLite stores), the licensing API,
and the browser companion.

```
├── crates/prepflow-core/       Shared Rust core — pipeline, vocabulary,
│                              entitlements, licensing state, SQLite stores
├── apps/desktop/              Tauri 2 desktop app (system-wide dictation)
│   ├── src-tauri/             Rust backend: audio, ASR, safe insertion,
│   │                          hotkeys, overlay, tray, models, licensing
│   └── ui/                    Main window + floating overlay (vanilla JS)
├── apps/browser-companion/     Single-file HTML companion (no build step)
├── services/licensing-api/    FastAPI: redemption, seats, signed tokens
└── docs/                      Building, architecture, verification, privacy
```

## The two commercial layers (PRD §4)

**Lifetime core** (one-time purchase): local transcription, system-wide
dictation, deterministic cleanup, custom vocabulary, transcript history,
model management, snippets.

**Optional AI subscription**: grammar/fluency refinement, rewriting, tone
changes, conciseness, restructuring, custom instructions. Expiry pauses
only these actions — dictation, cleanup, vocabulary, history and saved
data are never affected. See `docs/PRIVACY-SECURITY.md` for the data-flow
boundaries that enforce this.

## Quick start

| Component | Command | Verified in this repo? |
| --- | --- | --- |
| Core (Rust) | `cargo test` | ✅ 74/74 tests |
| Licensing API | `pip install -r requirements.txt && python -m pytest` | ✅ 170/170 tests |
| Desktop backend | `cd apps/desktop/src-tauri && cargo test --all-features` | ✅ 29/29 tests, both configs compile clean |
| Desktop app | `cargo tauri dev` | needs a real desktop (GUI launch not possible headless) |
| Browser companion | open `apps/browser-companion/dist/prepflow-browser-companion.html` | ✅ browser-tested |

Desktop prerequisites (see `docs/BUILDING.md` for full instructions; a
headless Linux box can provision them with `scripts/provision-build-env.sh`):

- Rust stable, Node.js for the Tauri CLI (`cargo install tauri-cli`)
- Linux: `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev`
- macOS: Xcode CLT · Windows: WebView2 (MSVC)

The browser companion needs no installation — it is a single self-contained
HTML file that runs in any modern browser.

## Verification summary

Everything that can run headlessly was run here:

- `prepflow-core`: 74 unit tests including the full deterministic pipeline
  fixture suite, vocabulary safety cases, tampered-entitlement rejection,
  grace-vs-expiry gating (including provider-expired verdicts with a future
  paid-until date), retention sweeps, and a cross-language golden vector
  (a token signed by the Python service verifies in Rust).
- `licensing-api`: 170 integration tests over a real ASGI transport,
  including the Whop integration matrix (Standard-Webhooks signature
  verification, checkout creation against a mock provider, the full
  membership status map, payment events, refund revocation, out-of-order
  events with authoritative retrieval, transactional idempotency under
  concurrent duplicate delivery, entitlement auth + ownership), the
  Stripe → Whop database migration, production fail-fast configuration,
  and concurrent device activation on a file-backed database.
- Desktop backend: compiles clean in both feature configs (zero warnings)
  and passes 29 unit tests including subscription response validation.
- Browser companion: built-in 31-fixture self-test suite (Settings →
  Diagnostics in the app), real browser-local Whisper transcription, and
  an end-to-end authenticated licensing flow (checkout → webhook → sync)
  against a live service.
- Desktop UI: every page verified in mock mode (zero console errors, no
  375px overflow).

Details and the QA matrix mapping to PRD §12: `docs/VERIFICATION.md`.

## Honest boundaries

Completed implementation (verified here, needs a real machine only to
run interactively):

- The desktop backend **compiles and passes its tests in this
  environment** (webkit2gtk sysroot provisioned by
  `scripts/provision-build-env.sh`); launching the actual GUI window and
  physical-microphone capture need a desktop machine.
- Model downloads use the official ggerganov/whisper.cpp HuggingFace
  URLs. Every catalog ASR model ships a **pinned official SHA-256** and
  is verified strictly on download; trust-on-first-use exists only as a
  code path for non-catalog custom models and never applies to the
  shipped catalog.
- The Whop integration is complete and production-corrected — the
  ten-plan catalog with the standardized keys (lifetime_starter/
  plus/pro/ultimate + ai_starter/pro/unlimited × monthly/yearly; plan
  ids from the environment, fail-fast in production), hosted checkout
  for both plan kinds, verified Standard-Webhooks events where the
  plan id on the event is the sole authority for what was purchased.
  Lifetime one-time purchases are fulfilled by `payment.succeeded`
  (Whop's one-time flow: variant matched against the catalog, pending
  license association, status-contradiction refusal); membership
  events control AI Premium. Refunds (`refund.created`/`updated`) and
  disputes (`dispute.created`/`updated`) revoke and restore per
  confirmed outcomes with authoritative payment retrieval, scoped to
  the purchase's plan kind. Event ordering uses both the delivery
  timestamp and the membership's `updated_at`, with retrieval when
  they disagree; event objects are validated against WHOP_ACCOUNT_ID.
  Creating the Whop products/plans and the webhook in the dashboard,
  and supplying the credentials + the ten plan ids, are deployment
  steps (`docs/WHOP-SETUP.md`, `services/licensing-api/README.md`).
  A real sandbox checkout-to-webhook run still needs a live Whop
  account (see Known honest gaps).
- The AI writing provider contract is defined (`{action, text, instructions}`
  → `{text}`) and client-gated; wiring a specific provider (e.g. an
  OpenAI-compatible endpoint) is a configuration step, not a code change.

## License & third-party

Application code: MIT. whisper.cpp and its models: MIT (weights) — verify
redistribution terms before bundling; see `LICENSE-THIRD-PARTY.md`.
This project contains no third-party product code, branding or assets.
