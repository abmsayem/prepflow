# Privacy & security

This document is the PRD §8/§9 conformance reference: where every kind
of data lives, what leaves the device, and what enforces it.

## Data-flow table

| Data | Stored | Leaves the device | Enforcement |
| --- | --- | --- | --- |
| Raw microphone audio | **never** — buffer held in RAM for the duration of one dictation, discarded after inference | never | `dictation.rs` clears the buffer; no audio persistence path exists |
| Recognized raw text + cleaned text | SQLite in the app data folder (desktop) / IndexedDB (companion) | never for core features | history table; retention sweeps; export is the documented egress |
| Vocabulary, snippets, profiles | SQLite / IndexedDB | never | local stores only |
| Refined (AI) text | stored locally after you accept it | transcript **text only**, on explicit action, to the configured AI provider — never audio | disclosure modal before first send; `confirm_ai_send` setting; provider URL is a setting |
| Entitlement token | app data (`license.json`) | sent to the licensing API only with your action (redeem / device management) | Ed25519-verified locally; embedded public key |
| Subscription state | app data (`subscription.json`) | periodic verification call to the licensing API | cached; 72-hour grace keeps AI on network failure |
| Model files | app data `models/` | downloaded from the official whisper.cpp repository on explicit action | SHA-256 pinned or trust-on-first-use; progress events |
| Telemetry / analytics | — | **none** (PRD §14: no telemetry) | no analytics code path exists in any component |

## The lifetime/subscription boundary

Enforced structurally, not by convention:

- AI gating is decided by `prepflow-core::license::ai_gate` — a pure,
  unit-tested function. The dictation flow never calls it.
- AI failures (`ai.rs` errors) are surfaced as overlay/toast messages;
  the cleaned local text was already saved and/or inserted.
- Subscription expiry pauses only AI actions; the licensing cache and
  verification failures keep AI available for the 72-hour grace window
  (distinct, honest states — see `license.rs` tests).

## Safe insertion

The active application (process + window title) is snapshotted when
dictation starts and re-checked immediately before typing. If the target
changed, nothing is typed — the text stays in the overlay for review and
manual copy. The browser companion demonstrates the same principle
in-page with its focus-tracked Notes sandbox.

## Licensing security

- Entitlement tokens follow the exact PRD §6.10.1 schema and are signed
  with Ed25519 by the API; clients verify locally with the embedded
  public key (offline-first, PRD §9.5).
- The canonical token form is compact ordered JSON, pinned by a shared
  golden vector across the Rust client and the Python service.
- Device seats are enforced server-side; deactivation frees a seat for
  transfer.
- Billing runs through Whop: the hosted checkout is created server-side
  (the API key never reaches any client), and webhook deliveries are
  verified with the documented Standard-Webhooks scheme — HMAC-SHA256
  over `{webhook-id}.{webhook-timestamp}.{raw body}` with the complete
  `ws_` secret as literal UTF-8 bytes, constant-time base64 signature
  comparison, a five-minute timestamp window in both directions, and
  the webhook id as a transactional idempotency key. Membership events
  are the only source of subscription access — a checkout redirect,
  client success message, or payment event alone grants nothing, and
  refunded payments revoke access immediately (fail closed).
- The signing seed must come from a secret store in production
  (`PREPFLOW_SIGNING_SEED_HEX`); never commit it. Admin endpoints require
  `X-Admin-Token` (constant-time compare). Whop credentials
  (`WHOP_API_KEY`, `WHOP_WEBHOOK_SECRET`) are server-side only and
  production refuses to boot without them.

## Threat-model notes

- The API returns uniform, documented error codes (no stack traces).
- No secrets are logged; the app logs state events, not content.
- The companion runs fully client-side — it makes no requests at all
  except the optional AI action you explicitly invoke.
- Model files are only fetched from whitelisted official URLs, never from
  arbitrary links; checksum verification runs before activation.
- App bundle hardening (signing, updater channels per §9.7) is a release
  engineering step listed in `docs/VERIFICATION.md`.
