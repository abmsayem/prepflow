# PrepFlow Licensing API

FastAPI service for AppSumo-style code redemption, device seats, Ed25519-signed
entitlement tokens (exact PRD §6.10.1 schema) and the separate AI-writing
subscription state. SQLite for development, PostgreSQL in production.

## Run (development)

    pip install -r requirements.txt
    PREPFLOW_SEED_DEMO_CODES=true uvicorn app.main:app --reload

Seeds the demo codes `SUMO-T1..SUMO-T4` and serves on
http://127.0.0.1:8000 (interactive docs at `/docs`).

## Run (production)

    PREPFLOW_ENVIRONMENT=production \
    PREPFLOW_DATABASE_URL=postgresql+asyncpg://user:pass@host/prepflow \
    PREPFLOW_SIGNING_SEED_HEX=<64-hex-char ed25519 seed from your secret store> \
    PREPFLOW_ADMIN_TOKEN=<random value, >=16 chars> \
    PREPFLOW_CORS_ORIGINS=https://app.prepflow.example \
    WHOP_ENV=production \
    WHOP_API_KEY=<server-side Whop API key> \
    WHOP_WEBHOOK_SECRET=<ws_... exactly as Whop shows it> \
    WHOP_ACCOUNT_ID=<biz_... account that owns the products> \
    WHOP_PLAN_LIFETIME_T1..T4=<plan_... the four lifetime tiers> \
    WHOP_PLAN_AI_{ESSENTIAL|PRO|MAX}_{MONTHLY|YEARLY}=<plan_... the six AI plans> \
    uvicorn app.main:app --host 0.0.0.0 --port 8000

Production mode **fails fast at startup** (`app.config.validate_production`):
dev-default or banned signing seeds, weak/missing admin tokens, wildcard or
empty CORS, SQLite, seeded demo codes, enabled demo endpoints, a Whop
environment other than `production`, or any missing Whop credential
(API key / webhook secret / account / variant ids / version pin) each
refuse to boot with a precise problem list. Secrets must be injected via
the environment (secret-store pattern), not file defaults. Never enable
`PREPFLOW_SEED_DEMO_CODES` or `PREPFLOW_ENABLE_DEMO_ENDPOINTS` in
production — subscription state is written by Whop webhooks only.

## Whop integration

The billing provider is [Whop](https://whop.com). The plan catalog
(`app/whop_plans.py`, ids from the environment) is the authoritative
mapping: **four lifetime one-time tiers** (device limits 1/2/3/5,
reusing the AppSumo tier architecture) and **six AI Premium plans**
(essential/pro/max × monthly/yearly). Purchases are identified by the
Whop plan id on the verified event, resolved against this catalog —
client-supplied metadata only ASSOCIATES a checkout with a license and
never grants anything.

### Plan list — `GET /v1/plans`

Public: keys, names, kinds and entitlement shapes for pricing UIs
(the desktop and companion license pages render from it). Provider
plan ids are never exposed.

### AI Premium checkout — `POST /v1/subscriptions/checkout`

Entitlement-authenticated (a valid Ed25519 token that OWNS the
account_ref). Body: `{"account_ref": "<license id>", "plan":
"ai_<level>_<interval>", "redirect_url": ...?}` (`"monthly"` /
`"yearly"` still work as essential aliases). The service creates a
checkout configuration server-side:

    POST {WHOP base}/checkout_configurations
    Authorization: Bearer $WHOP_API_KEY
    Api-Version-Date: $WHOP_API_VERSION_DATE (pinned, default 2026-12-23)
    Idempotency-Key: pfco-{license}-{variant}
    {"account_id": "...", "variant_id": "...",
     "metadata": {"license_id": "<account_ref>"}}

and returns `{"purchase_url": ..., "checkout_id": "ch_...", "plan":
...}` to the client, which opens the hosted page. Whop copies the
checkout metadata onto the resulting membership — that is how webhook
events resolve the license. The Whop API key never leaves the server
(never in responses, logs, or client-facing errors — errors are
sanitized). **The redirect alone grants nothing**: access starts only
when the membership webhook arrives. The provider's response is
validated (HTTP status, JSON object, usable `purchase_url`, string id)
— malformed responses become `502 whop_api_error`, never a crash.

### Lifetime checkout — `POST /v1/checkout/lifetime`

Unauthenticated (new buyers hold no entitlement token; lightly
rate-limited). Body: `{"plan": "lifetime_t1".."t4"}`. The service
provisions a PENDING license (`paid=false` — redeeming its code
returns `402 payment_pending`) and creates the checkout with the
license id in metadata. When the verified membership webhook arrives
for that plan id, the license flips to paid with the tier and device
limit from the CATALOG entry — never from client data. Refunds and
membership deactivations flip it back to unpaid (fail closed). The
buyer then redeems the code through the existing Ed25519 flow, and the
normal device-seat logic enforces the catalog limit.

### Webhooks — `POST /v1/webhooks/whop`

Standard Webhooks, exactly as Whop signs:

    webhook-id: msg_...
    webhook-timestamp: <unix seconds>
    webhook-signature: v1,<base64 of HMAC-SHA256 over "{id}.{timestamp}.{raw body}",
                       multiple space-separated v1 entries allowed>

The secret is the complete `ws_...` string from the Whop dashboard,
used as its literal UTF-8 bytes — the prefix is key material, never
stripped, never base64-decoded (the official whop-sdk has to pre-encode
its secret precisely because the standardwebhooks library base64-decodes
keys; this service signs with the raw bytes directly). Signatures are
compared constant-time; timestamps must be within
`PREPFLOW_WHOP_WEBHOOK_TOLERANCE_SECONDS` (default 300) in BOTH
directions (future timestamps are attacks, not clock skew). The
`webhook-id` is the idempotency key.

Subscribed events (select exactly these in the Whop dashboard):

- `membership.activated` / `membership.updated` /
  `membership.deactivated` — **the authoritative source for access**.
  The `data` is the Whop membership object (`id` `mem_...`, `status`,
  `current_period_end` / `expires_at` ISO 8601, `metadata.license_id`,
  `variant_id` `plan_...`, `updated_at`).
- `payment.succeeded` / `payment.failed` / `payment.requires_action` —
  payment records and notification/recovery state only (`last_payment_status`,
  `last_payment_event_at`, `payment_action_required` on the subscription
  row). A payment event NEVER grants access. A refunded payment
  (`refunded_at` / `auto_refunded` / `refunded_amount > 0`) REVOKES it
  immediately (fail closed).
- any other Whop event type — acknowledged + ledgered, no state change
  (forward compatibility; unknown membership statuses are likewise
  record-only, never guessed).

**Membership status → service status** (the service vocabulary is
exactly `active | cancelled | expired | none` — the contract the Rust
desktop client and browser companion parse):

| Whop status | Service status | Access policy |
| --- | --- | --- |
| `trialing` | `active` | eligible (task policy) |
| `active` | `active` | eligible |
| `completed` | `active` | one-time purchases keep access through the reported date |
| `past_due` | `cancelled` | dunning: access through the confirmed paid-through date only — never extended without a confirmed renewal |
| `canceling` | `cancelled` | scheduled to stop; access through period end |
| `canceled` | `cancelled` | access through the confirmed paid-through period |
| `expired` | `expired` | deny |
| `scheduled`, `drafted` | `expired` | not started / not live — deny |
| `unresolved` | `expired` | payment state unresolved — fail closed |
| anything else | — | record-only, never guessed |

`membership.deactivated` revokes immediately (dunning exhausted /
admin removal). A provider-set `expired` verdict is sticky: the
verification endpoint reports `expired` / `allowed: false` even while
the paid-until date is in the future (that date is bookkeeping, not
access). Resubscription after expiry/cancellation arrives as a NEW
membership id and restores access.

**Event ordering.** Whop delivers at-least-once and out of order. The
service orders by the delivery's `webhook-timestamp` against the newest
applied event for that membership: strictly older events are
acknowledged `out_of_order: true` and never applied (a stale "active"
cannot resurrect access); a different membership id is a new lifecycle
(resubscription) and applies; same-second ties never lift a
cancelled/expired verdict back to active. When ordering or state is
uncertain AND `WHOP_API_KEY` is configured, the service retrieves the
authoritative membership from
`GET {WHOP base}/memberships/{id}` and lets its `updated_at` version
decide (retrieval failures keep the local fail-closed verdict).

**Plan authority.** What a purchase grants is decided ONLY by the plan
id (plan_...) the event carries, resolved against the server-side
catalog. Lifetime one-time purchases are FULFILLED by verified
``payment.succeeded`` events (Whop's one-time flow): the payment
object's variant id is matched against the catalog, the license is the
pending one provisioned at checkout (plan association must match, and
the payment status must not contradict success); membership events for
lifetime plans only record the membership↔license association. An AI
Premium plan records its premium level and interval. Events for plan
ids not in the catalog (someone else's product, misconfiguration) are
acknowledged and ledgered with ZERO state state change — a spoofed
`plan_key` in metadata can never choose the tier. `whop_payments`
records every payment event (pay_ id keyed, variant, amount/currency/
refund state); `whop_refunds` and `whop_disputes` record the refund
and chargeback lifecycle. **Refunds** (`refund.created`/`updated`):
`succeeded` revokes what the payment bought — scoped by the plan kind
(a lifetime refund un-pays the license, an AI refund expires the
subscription only, same-account lifetime purchases stay); `failed`/
`canceled` restores only after the authoritative payment (GET
/payments/{id}) confirms it is not refunded — fail closed otherwise.
**Disputes** (`dispute.created`/`updated`): open states revoke
immediately; `won`/`prevented`/`warning_closed` restore (after payment
confirmation); `lost` revokes permanently. **Account guard**: event
objects carrying a biz_ account id are validated against
WHOP_ACCOUNT_ID — foreign events are ledgered with zero state change.
Ordering is decided by BOTH the delivery timestamp and the membership
object's `updated_at` (a fresh envelope delivering a stale object
snapshot is rejected; a stale envelope with a newer object version
applies), with authoritative membership retrieval when they disagree.

**License resolution.** Events resolve the license from
`data.metadata.license_id` (set by the checkout flows above) or from the
stored `whop_memberships` mapping (which also carries the Whop
customer reference, `whop_user_id`). Unresolvable membership events are
rejected with `400 unmapped_license` (the id is not consumed — Whop
retries); events pointing at a license that does not exist on this
deployment are likewise rejected. Unmapped payment events are
acknowledged and ledgered.

**Idempotency is transactional.** The ledger INSERT (keyed on
`webhook-id`) is flushed first inside the transaction; the subscription
transition commits WITH the ledger row. Concurrent duplicate deliveries
race on the primary key — exactly one applies (regression-tested with
genuinely concurrent requests on a file-backed database).

**Database migration (Stripe → Whop).** Databases created by the Stripe
integration are converted automatically and safely at startup
(`app/migrations.py`): every subscription row is preserved (entitlements
keep whatever access was paid for), the full old row incl. Stripe
bookkeeping is archived read-only into `billing_legacy_stripe`, the
Stripe columns and `stripe_customers` table are removed, and the
webhook-events ledger is kept (ids never collide: `evt_...` vs
`msg_...`) with a `provider` column added. The conversion runs in one
transaction — a failure rolls back and leaves the old schema intact —
and is idempotent.

Guarantees (all covered by `tests/test_whop_webhooks.py` +
`tests/test_whop_checkout.py` + `tests/test_whop_lifetime.py`, 115
tests; plus `tests/test_plan_verifier.py`, 13 tests for the deployment
plan-ID verifier):

- **Signature**: constant-time HMAC-SHA256 over
  `"{webhook-id}.{webhook-timestamp}.{raw body}"`, base64 `v1,`
  entries, raw UTF-8 `ws_` secret, five-minute tolerance both ways,
  non-JSON and non-object bodies rejected.
- **Eligibility**: membership events only; payments never grant; a
  checkout redirect never grants; refunds revoke.
- **Event ordering**: per webhook-timestamp, ties fail closed,
  authoritative retrieval on uncertainty, out-of-order idempotent.
- **Transactional idempotency** under concurrent duplicate delivery.
- **Malformed events** (wrong id prefixes, non-ISO dates, wrong types,
  unknown statuses) rejected without consuming their id.
- **Checkout**: request/response validation, ownership + entitlement
  auth, sanitized provider errors, mock-transport request-shape tests —
  for all ten standardized plans (four lifetime tiers with catalog
  device limits 1/2/3/5, six AI plans with their plan ids), pending
  license creation, paid-gated redemption, **payment.succeeded
  fulfillment** (per plan, with contradictory-status, plan-mismatch,
  foreign-plan, spoofed-metadata and account-guard refusals),
  membership-events-do-not-fulfill, the full refund lifecycle
  (succeeded revoke, failed/canceled restore with authoritative
  retrieval, fail-closed without it), the dispute lifecycle (open
  revoke, won restore, lost permanent), plan-scoped revocation (an AI
  refund never un-pays a same-account lifetime license), rate
  limiting, and payment/refund/dispute records.

Example (development, real Whop shapes):

    BODY='{"id":"msg_1","type":"membership.activated","data":{"id":"mem_1","status":"active","current_period_end":"2027-01-22T00:00:00.000Z","metadata":{"license_id":"pf-x"}}}'
    TS=$(date +%s)
    SIG=$(printf '%s.%s.%s' "$WEBHOOK_ID" "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WHOP_WEBHOOK_SECRET" -binary | base64)
    curl -X POST http://127.0.0.1:8000/v1/webhooks/whop \
      -H "webhook-id: msg_1" -H "webhook-timestamp: $TS" \
      -H "webhook-signature: v1,$SIG" -d "$BODY"

## Subscription endpoints are entitlement-authenticated

Every `/v1/subscriptions*` route requires a valid Ed25519 entitlement
token (`Authorization: Bearer <base64url(token JSON)>`) **that owns the
account_ref** — reading another account's state with someone else's valid
token is 403, and an unauthenticated read is 401. The desktop client and
the browser companion send this header on their verification calls. In
production these routes only read (and demo-write when explicitly
enabled); Whop's webhook is the sole production writer.

## Atomic device seats

Redemption takes the license row's write lock (a Postgres row lock; the
SQLite RESERVED write lock) BEFORE counting devices, so concurrent
activations of the last free seat yield exactly one winner — the loser
gets 409, never an over-limit row. Concurrent same-device redemption
stays idempotent. Both properties are regression-tested against a
file-backed database with real concurrent connections.

## Tests

    python -m pytest

The suite (170 tests) covers redemption, idempotent same-device
redemption, device limits, seat transfer, tampered bearer rejection, the
full subscription lifecycle, admin provisioning, the cross-language
golden vector shared with the Rust client (`crates/prepflow-core`), the
client-contract flow, production-config fail-fast rules, and the Whop
integration: Standard-Webhooks signature verification (valid/invalid/
altered payloads, stale and future timestamps, missing headers, wrong
secret derivations), malformed events, the full membership status map
(trial/renewal/cancellation/expiry/past-due dunning/resubscription/
refund revocation), payment events never granting access, license
metadata validation and foreign ids, out-of-order and same-second event
ordering with authoritative retrieval, sequential AND concurrent
duplicate delivery, checkout creation against a mock provider
(request shapes, ownership, malformed responses), the Stripe → Whop
database migration, and production fail-fast configuration.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET  | `/healthz` | liveness |
| GET  | `/v1/licenses/public-key` | Ed25519 public key clients embed |
| POST | `/v1/licenses/redeem` | redeem code + activate device (atomic, concurrency-safe seat limit) |
| POST | `/v1/licenses/verify` | stateless signature verification |
| GET  | `/v1/licenses/devices` | list seats (bearer = entitlement token) |
| POST | `/v1/licenses/devices/deactivate` | free a seat for transfer |
| POST | `/v1/subscriptions` | activate/renew demo subscription (dev only; entitlement-authenticated, ownership-checked) |
| POST | `/v1/subscriptions/cancel` | cancel at period end (dev only; entitlement-authenticated, ownership-checked) |
| GET  | `/v1/subscriptions/{ref}` | periodic client verification (entitlement-authenticated, ownership-checked) |
| POST | `/v1/webhooks/billing` | Stripe events (real structures, signed, transactionally idempotent) |
| POST | `/v1/admin/codes` | provision a tier code (X-Admin-Token) |

## Production hardening (before launch)

- Terminate TLS; add rate limiting and per-IP throttling on `/redeem`.
- Run behind Postgres with automated backups; the database is the only
  source of redemption state.
- Rotate the signing seed via a two-key window (clients refresh the
  public key from `/v1/licenses/public-key`).
- Never log entitlement signatures or account refs at info level.
