# Verification report — PrepFlow Whop integration (audit round)

What was actually run this round, against the current source, with the
commands that produced it. This document follows PRD §12 and the
"report honestly" rule.

Environment: headless Linux sandbox (no display, no physical
microphone, no root, **no live Whop account**). Rust toolchain +
user-local webkit2gtk sysroot re-provisioned per
`scripts/provision-build-env.sh`.

## Fresh execution results (this round, not carried over)

| Suite | Command | Result |
| --- | --- | --- |
| Licensing API | `python -m pytest tests/ -q` | **170 / 170** (152 → 170: +5 lifecycle guards, +13 plan-ID verifier) |
| Rust core | `cargo test -p prepflow-core` (clean target dir, fresh build) | **74 / 74** |
| Desktop (Tauri) | `cargo test --all-features --lib` (fresh build, full sysroot env) | **31 / 31** |
| Feature checks | `cargo check --all-features` / `--no-default-features` | RC=0, **0 errors, 0 warnings** |
| Browser self-tests | shipped companion build against the live service | **31 / 31** |
| Live E2E (real service + browser + mock provider) | §4 below | green |
| UI sweeps | both clients, all pages, light+dark, 1280/375 | zero console errors / overflow |
| Real browser-local Whisper | 16 kHz resample → whisper.cpp WASM | word-perfect, 3.8 s |

## 1. The ten plan ids — where the project actually stands

Searched exhaustively, this round: `upload/` (both copies of
`PrepFlow_Updated_PRD.md` are byte-identical and contain **zero**
Whop mentions), the entire git history (every commit, every text file),
and the working tree. The only `plan_…` strings anywhere are: this
project's test fixtures (`plan_test_*`, `plan_live_*`,
`plan_artisanal…`), doc-template tokens, and three example ids that
appear only inside Whop's own published OpenAPI example payloads
(Whop's documentation samples, not this account's plans). **No
ten-id entitlement mapping exists anywhere in the project inputs.**

So the mapping remains exactly where the architecture puts it: ten
`WHOP_PLAN_*` environment variables, one per standardized catalog key
(`lifetime_starter/plus/pro/ultimate`; `ai_starter/pro/unlimited` ×
monthly/yearly — no essential/max naming survives anywhere). What this
round adds so the ids are incorporated **with verification** the
moment they are pasted:

- `scripts/verify_whop_plans.py` — the deployment gate. Reads the ids
  from `--env-file` / `--set` / the environment, retrieves every plan
  from the live API (`GET /plans/{id}`, grounded in the spec), and
  fails unless each id maps to the correct catalog slot:
  `billing_type` one_time vs renewal, the billing-period window
  (≈30 / ≈365 days), `metadata.plan_key` when present, the
  `WHOP_ACCOUNT_ID` account, and id/title sanity. `--emit-env` prints
  the paste-ready `.env` block. 13 unit tests cover the checker
  (`tests/test_plan_verifier.py`: every mismatch class — renewal plan
  in a lifetime slot, one-time plan in an AI slot, monthly/yearly
  window violations, wrong metadata key, wrong account, warn-only
  cases, mapping priority, failure exit codes).
- `WhopClient.retrieve_plan` (GET /plans/{id}) — the client method the
  verifier uses.

## 2. Full audit of the Whop implementation (against the source)

Verified correct, unchanged: Standard-Webhooks signature verification
(literal `ws_` secret, constant-time, multi-entry), replay protection,
transactional idempotency (ledger-first insert; same-id redelivery →
`duplicate:true`), checkout creation (variant from the catalog env id,
license metadata, idempotency key), AI-membership lifecycle
(activated/updated/deactivated, dunning, cancellation, resubscription
under a new membership id, premium level/interval recording, unknown
status fail-closed), lifetime fulfillment from `payment.succeeded`
(variant→catalog match, pending-license association, status
contradiction refusal, foreign plan and spoofed-metadata refusals),
refund/dispute lifecycle with authoritative payment retrieval, plan-
kind-scoped revocation, dual-timestamp event ordering (delivery ts AND
membership `updated_at`, with retrieval on disagreement), payment
account guard, subscription expiry gating, lifetime/AI independence
(an AI refund never un-pays the lifetime license — explicit test).

Three findings, fixed this round with regression tests:

1. **Out-of-order refund/dispute vs fulfillment.** A refund that
   landed before its `payment.succeeded` (provider reorder) left no
   mark: the refund row recorded, then the late payment event would
   fulfill a purchase whose money was already returned. Fix:
   `_apply_lifetime_purchase` now refuses to fulfill when the payment
   row is flagged refunded, a SUCCEEDED refund row exists for that
   payment, or an OPEN/LOST dispute row does (PENDING refunds don't
   block — the later `refund.updated` decides). Tests:
   `test_refund_before_payment_never_fulfills`,
   `test_open_dispute_before_payment_never_fulfills`,
   `test_pending_refund_does_not_block_fulfillment`. Verified live
   against the running service: refund-first → the late
   `payment.succeeded` returned `applied:false`.
2. **Restore consulted the wrong payment.** On a license carrying both
   purchases (the lifetime payment and AI payments), the refund-restore
   decision queried "any payment row of the license" unordered — it
   could consult the lifetime payment's clean refund state while
   deciding an AI refund's restore (or vice versa). Fix: the restore
   now targets THE payment the refund/dispute reversed (the event's
   `payment_id`), falling back to the license's newest payment **of
   the same plan kind**. Test: `test_restore_targets_the_refunds_own_payment`
   (dual payments on one license; the wrong payment would have
   green-lit a wrongful restore).
3. **Membership events were exempt from the account guard.** Real Whop
   membership objects carry their `account` object; the parser didn't
   extract it, so the WHOP_ACCOUNT_ID guard only protected
   payment/refund/dispute events. Fix: `_membership_event` extracts
   `data.object.account.id` (validated) into `account_id`; the guard
   now applies to membership events too. Test:
   `test_membership_event_account_guard` (foreign account →
   `foreign_account:true`, zero state; own account → applies).

Lifetime-core entitlement model preserved: Ed25519 tokens, tier/device
limits from the catalog, device seats, offline grace — untouched; AI
Premium expiry never gates lifetime functionality (re-tested this
round in the E2E).

## 3. Regression coverage after this round

- All ten standardized plans: catalog shape (10 keys, 1/2/3/5 limits),
  env resolution, checkout request shape per plan, fulfillment per
  lifetime tier, premium level/interval recording for all six AI
  plans, live `/v1/plans` (10 keys, no provider ids exposed), both
  clients' plan pickers (4 + 6).
- Payment/webhook lifecycle: activation, renewal (period extension),
  dunning (past_due), failed payments, cancellation, refunds
  (succeeded → revoke; failed/canceled → restore with retrieval;
  pending → record; no-restore without an authoritative answer),
  disputes (open → revoke; won → restore; lost → permanent), lost
  dispute refund flags, resubscription, out-of-order delivery (stale
  envelope, stale object snapshot, refund-before-payment), duplicate
  deliveries (same id and new id), foreign-account events, unmapped
  licenses (rejected for retry), signature/replay rejections, and the
  plan-ID verifier's mismatch classes.

## 4. Live end-to-end (this round)

Service + `scripts/mock_whop_api.py` + the shipped companion build:

- `/v1/plans` → ten standardized keys; browser plan picker 4 + 6.
- Browser checkout `lifetime_pro` → pending code; real signed
  `payment.succeeded` (catalog variant) → **redeemed in the browser**,
  token tier 3 / device_limit 3 (catalog values).
- `membership.activated` first → `applied:false` (association only).
- Refund delivered BEFORE its payment event → recorded; the late
  `payment.succeeded` → **blocked** (`applied:false`) — the new
  out-of-order guard, live.
- Foreign-account `payment.succeeded` → `foreign_account:true`, zero
  state.
- Companion self-tests 31/31; UI sweeps clean; real transcription
  word-perfect.

## 5. Known honest gaps / remaining limitations

1. **No live Whop account.** A genuine sandbox
   checkout→webhook→entitlement run cannot be executed here; the mock
   provider uses real Whop payload shapes, real signatures and the
   real REST paths. Manual steps: WHOP-SETUP §2 step 6 (Send Test
   Event) and §6 step 4. Not claimed as done.
2. **The ten plan ids are still to be filled by the operator** — no
   id mapping exists in any project input (search documented in §1).
   The verifier makes that a validated one-command step.
3. Partial refunds (less than the full amount) revoke fully —
   fail-closed by design.
4. Tauri GUI not executed headless (compile + 31 lib tests only);
   Postgres-staging re-check recommended; per-instance rate limiting
   on the lifetime checkout.

## Production-readiness assessment

**Code: ready.** The P0/P1 corrections from the previous round are in,
this round's audit found and fixed the three remaining holes
(out-of-order refund/dispute blocking, restore payment targeting,
membership account guard), and the full matrix — 170 backend, 74 core,
31 desktop, 31 browser tests, fresh warning-free builds, live E2E — is
green with the lifetime-core/AI-premium separation re-verified.
**Deployment: blocked on operator inputs only** — (a) the ten real
plan ids (`scripts/verify_whop_plans.py` validates them against the
live API), (b) `WHOP_WEBHOOK_SECRET` / `WHOP_API_KEY` /
`WHOP_ACCOUNT_ID` from the dashboard, (c) the webhook event
subscription list (WHOP-SETUP §2), and (d) one real sandbox
checkout-to-webhook run once credentials exist.
