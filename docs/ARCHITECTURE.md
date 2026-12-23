# Architecture — mapped to the PRD

```
┌──────────────────────────────────────────────────────────────────┐
│ Desktop app (Tauri 2, apps/desktop)                               │
│                                                                  │
│  global hotkey ─► snapshot target app (active window)            │
│        ─► mic capture (cpal, 16 kHz mono f32)                   │
│        ─► energy VAD trim                                        │
│        ─► local ASR (whisper.cpp via whisper-rs)                 │
│        ─► deterministic pipeline (prepflow-core)                 │
│        ─► history save (SQLite, always before insertion)         │
│        ─► safe insertion: re-check target, then type (enigo)     │
│        ─► overlay window shows every state (pf://state events)   │
│                                                                  │
│  main window (vanilla JS UI) ◄──invoke──► Rust commands          │
└───────────────────────┬──────────────────────────────────────────┘
                        │ prepflow-core (crates/prepflow-core)
                        │ pipeline · vocabulary · entitlements · stores
┌───────────────────────┴──────────────────┐
│ Browser companion (single-file HTML)    │  same pipeline ported &
│ IndexedDB history · same UI patterns    │  browser-verified
└─────────────────────────────────────────┘
                        ▲ (independent — usable without the desktop app)
┌───────────────────────┴──────────────────┐
│ Licensing API (FastAPI + Postgres/SQLite)│  Ed25519-signed entitlement
│ redeem · device seats · subscriptions    │  tokens in the exact PRD
└─────────────────────────────────────────┘  schema; verified locally
```

## PRD requirement → implementation map

### §4 Product scope

| PRD | Where |
| --- | --- |
| 4.1 Browser companion core | `apps/browser-companion` (dictation, cleanup, vocab, history) |
| 4.2 Lifetime feature list | `prepflow-core` (pipeline/vocab/stores) + desktop app |
| 4.3 Vocabulary model | `crates/prepflow-core/src/vocab.rs` (whole-term, match modes, CSV) |
| 4.4 AI subscription layer | `apps/desktop/src-tauri/src/ai.rs` + UI gating |
| 4.5 Final product rule | `prepflow-core/src/license.rs` — expiry/never-blocked-by-AI gates, unit-tested |
| 4.6 AppSumo tiers | `entitlement::TIERS` (both Rust + Python), API `/v1/admin/codes` |

### §5 User journeys

| Journey | Implementation |
| --- | --- |
| 5.1 First run | companion onboarding (7 steps) · desktop first-run seeds + settings |
| 5.2 Dictation | `src-tauri/src/dictation.rs` — the state flow with overlay events |
| 5.3 Browser dictation | `apps/browser-companion` widget + engines + simulated engine |

### §6 Functional requirements

| ID | Area | Where |
| --- | --- | --- |
| ASR-001..005 | engine abstraction, empty/short audio, memory awareness | `src-tauri/src/asr.rs`, `dictation.rs` |
| ASR-006 | checksum verification | `src-tauri/src/models_manager.rs` |
| AUD-001..004 | devices, levels, one capture path | `src-tauri/src/audio.rs` + overlay meter |
| AUD-005 | permission/device errors | `dictation.rs` → `Permission` state |
| TXT-001..007 | pipeline stages, toggles, original preserved | `prepflow-core/src/pipeline.rs` (+ JS port) |
| VOC-001..008 | CRUD, import/export, safety, preview | `vocab.rs` + `Store` + UI pages |
| HIS-001..008 | history, search, export, retention | `history.rs` `Store` + UI pages |
| MOD-001..008 | explicit downloads, activate, delete | `models_manager.rs` + Models page |
| HKS-001..002 | global shortcut, discoverability | `tauri-plugin-global-shortcut` + tray tooltip |
| INS-001..005 | safe insertion, target re-check, fallback | `src-tauri/src/insertion.rs` + overlay review |
| AI-001..008 | gating, disclosure, compare, outage resilience | `ai.rs`, `license.rs::ai_gate`, UI |
| SUB (billing) | hosted checkout, webhook verification, membership lifecycle, event ordering, Stripe→Whop migration | `services/licensing-api/app/whop.py`, `webhooks.py`, `migrations.py` |

### §7–§10 (UX, UI, non-functional)

- Widget states §6.2/§10: `overlay.html/js` (9 states) + companion widget.
- UI §10.1–10.7: shared design system across desktop UI + companion.
- Keyboard §6.3/§10: global hotkey (plugin), configurable in Settings,
  recorder with conflict checking in the companion.

### §11–§14

- Privacy §8/§14: `docs/PRIVACY-SECURITY.md` data-flow table.
- Security §9.5/§9.7: local verification, no audio to licensing, signing
  seed policy in the API README.
- Supportability §13: structured errors everywhere; event log (companion
  Diagnostics); Rust panics never silently swallowed in commands.
- QA §12: `docs/VERIFICATION.md`.

## Key design decisions

1. **One core, three surfaces.** The deterministic pipeline and
   vocabulary engine exist as Rust (`prepflow-core`) and as the
   browser-verified JS port (companion + desktop-UI mock). The Rust and
   Python entitlement implementations share a golden vector proving
   byte-identical canonical tokens across languages.

2. **Insertion safety at the OS level.** The target application is
   snapshotted (process id + window title) the instant dictation starts;
   before typing, the active window is re-checked. If focus moved to a
   different app, the text is kept in the overlay for review and manual
   copy — the same principle the companion demonstrates in-page.

3. **History before insertion.** The transcript row is persisted before
   any typing happens, so a botched insertion can never lose the text.

4. **Grace, not expiry.** Licensing verification failures (network down)
   keep AI available during a 72-hour cached window; only a real expiry
   date pauses AI. Core features never consult the network at all.

5. **Feature-gated platform integrations.** whisper.cpp, cpal, enigo and
   the network stack are cargo features so the logic layers compile and
   test headlessly on any machine.

6. **No-bundler UI.** Both frontends are plain HTML/JS/CSS — no Node
   toolchain needed to build or audit them, and the desktop UI doubles as
   a browser demo through the mock adapter.
