# Whop setup & deployment runbook

The AI-writing subscription is billed through [Whop](https://whop.com).
This runbook covers the sandbox setup, the exact API permissions, the
product/variant and webhook creation, the environment variables, and
the production promotion.

Grounded in Whop's public API getting-started guide and the API's
OpenAPI spec (`https://api.whop.com/api/v1/openapi.json`); the webhook
verification matches the official `whop-sdk` 2.8.1
(`whop_sdk.lib.verify_webhook`).

## 1. Environments

Whop's sandbox and production are **fully separate deployments**: they
share no accounts, keys, products, variants or webhooks, and their API
keys look identical (nothing in a key tells you which environment it
belongs to — the `WHOP_ENV` label exists for that reason).

| | Sandbox | Production |
| --- | --- | --- |
| Dashboard | `sandbox.whop.com/dashboard` | `whop.com/dashboard` |
| API base | `https://sandbox-api.whop.com/api/v1` | `https://api.whop.com/api/v1` |
| API keys | Dashboard → Developer | Dashboard → Developer |
| Webhooks | must be created fresh | must be created fresh (separate) |

## 2. Sandbox setup (step by step)

1. **Account**: sign up at `sandbox.whop.com`. The account id
   (`biz_...`, shown in Dashboard → Developer, returned by `accounts.me`)
   becomes `WHOP_ACCOUNT_ID`.
2. **API key**: Dashboard → Developer → API keys → create. Use an
   **Admin** key for the quickstart; before production, switch to a
   custom permission set limited to the endpoints this service calls:
   - `POST /checkout_configurations` (create hosted checkouts)
   - `GET /memberships/{id}` (authoritative retrieval on uncertain event
     ordering)
   - `accounts.me` (key/account sanity check)
   Set it as `WHOP_API_KEY`. **Server-side only** — it is never sent to
   any client; the service sanitizes every provider error.
3. **Product**: Dashboard → create a product ("PrepFlow AI writing").
   Note its `prod_...` id.
4. **Plans (variants)**: create the TEN catalog plans on the product
   and paste each `plan_...` id into the matching environment variable
   (see `.env.example`):

   | Plan key | Whop setup | Env var |
   | --- | --- | --- |
   | `lifetime_starter` | one-time, tier 1 (1 device) | `WHOP_PLAN_LIFETIME_STARTER` |
   | `lifetime_plus` | one-time, tier 2 (2 devices) | `WHOP_PLAN_LIFETIME_PLUS` |
   | `lifetime_pro` | one-time, tier 3 (3 devices) | `WHOP_PLAN_LIFETIME_PRO` |
   | `lifetime_ultimate` | one-time, tier 4 (5 devices) | `WHOP_PLAN_LIFETIME_ULTIMATE` |
   | `ai_starter_monthly` / `_yearly` | recurring | `WHOP_PLAN_AI_STARTER_*` |
   | `ai_pro_monthly` / `_yearly` | recurring | `WHOP_PLAN_AI_PRO_*` |
   | `ai_unlimited_monthly` / `_yearly` | recurring | `WHOP_PLAN_AI_UNLIMITED_*` |

   **Verify the mapping before first boot** (from the repo root, with
   `WHOP_API_KEY` in the environment):

   ```bash
   python scripts/verify_whop_plans.py --env-file services/licensing-api/.env
   ```

   It retrieves each plan from the live API (`GET /plans/{id}`) and
   fails unless every id maps to the correct catalog slot:
   `billing_type` (one_time for lifetime, renewal for AI), the billing
   period window (≈30 / ≈365 days), `metadata.plan_key` when the plan
   carries it, and the `WHOP_ACCOUNT_ID` account. `--emit-env` prints
   the ready-to-paste `.env` block; `--set lifetime_starter=plan_...`
   overrides one slot at a time. Exit code 0 is the pre-boot gate.

   This mapping is the server's plan catalog (`app/whop_plans.py`) and
   it is the ONLY authority for what a purchase grants: webhook events
   are matched by the plan id they carry, and the tier / device limit /
   premium level come from the catalog — never from client metadata.
   If your product's plan list differs, adjust the catalog file (it is
   data, not logic) and the corresponding env vars.
5. **Webhook**: Dashboard → Developer → Webhooks → Create webhook.
   - URL: `https://<your-service>/v1/webhooks/whop` (HTTPS; for local
     development expose it via ngrok or a Cloudflare Tunnel)
   - Leave the API version on the latest date (the service pins its own
     `Api-Version-Date` on REST calls)
   - Select exactly these events:
     - `membership.activated`
     - `membership.updated`
     - `membership.deactivated`
     - `payment.succeeded`   ← fulfills lifetime one-time purchases
     - `payment.failed`
     - `payment.requires_action`
     - `refund.created`      ← revokes on `succeeded`, restores on
       `failed`/`canceled` after authoritative payment confirmation
     - `refund.updated`
     - `dispute.created`     ← open states revoke (fail closed), `won`
       restores, `lost` revokes permanently
     - `dispute.updated`
   - Copy the secret from the webhook's **Secret** column and set it
     **exactly as shown, `ws_` prefix included** as
     `WHOP_WEBHOOK_SECRET`. Do not strip the prefix and do not
     base64-decode it — the HMAC uses the literal UTF-8 bytes of the
     whole string.
6. **Test event**: the dashboard's webhook page has a **Send Test
   Event** action; confirm the service answers 2xx (the delivery log
   shows each attempt's response code and body).

## 3. Environment variables

    # PrepFlow core (existing)
    PREPFLOW_ENVIRONMENT=production
    PREPFLOW_DATABASE_URL=postgresql+asyncpg://user:pass@host/prepflow
    PREPFLOW_SIGNING_SEED_HEX=<64-hex-char Ed25519 seed, from a secret store>
    PREPFLOW_ADMIN_TOKEN=<random, >=16 chars>
    PREPFLOW_CORS_ORIGINS=https://app.prepflow.example

    # Whop (billing)
    WHOP_ENV=production                 # sandbox | production — selects the API base
    WHOP_API_KEY=<server-side key>
    WHOP_WEBHOOK_SECRET=<ws_... verbatim, prefix included>
    WHOP_ACCOUNT_ID=<biz_...>
    # the ten plan ids (see the catalog table above / .env.example):
    WHOP_PLAN_LIFETIME_STARTER/PLUS/PRO/ULTIMATE=<plan_...>
    WHOP_PLAN_AI_STARTER_MONTHLY/_YEARLY=<plan_...>
    WHOP_PLAN_AI_PRO_MONTHLY/_YEARLY=<plan_...>
    WHOP_PLAN_AI_UNLIMITED_MONTHLY/_YEARLY=<plan_...>
    WHOP_API_VERSION_DATE=2026-12-23    # pinned; bump deliberately

Optional: `PREPFLOW_WHOP_WEBHOOK_TOLERANCE_SECONDS` (default 300 — the
five-minute window), `PREPFLOW_WHOP_API_BASE_OVERRIDE` (tests only).

Production **fails fast at startup** if any of these are missing, if
`WHOP_ENV` is not `production`, if the webhook secret lacks the `ws_`
prefix, or if any mock-billing path (demo codes / demo endpoints) is
enabled. Development credentials must never appear in a production
deployment.

## 4. Checkout flows (what happens)

**AI Premium (recurring — entitlement-authenticated).**

1. The client (browser companion license page, or the desktop app's
   License page) calls `POST /v1/subscriptions/checkout` with
   `{"account_ref", "plan": "ai_<level>_<interval>"}`; the caller's
   token must own the account. (`GET /v1/plans` lists the catalog —
   keys and names only, never the provider plan ids.)
2. The service — server-side only — creates a Whop checkout
   configuration with the license id and plan key in `metadata`, the
   catalog plan id as the variant, the pinned API version and a
   deterministic idempotency key, and returns the hosted
   `purchase_url`.
3. The buyer pays on Whop's hosted page.
4. Whop delivers `membership.activated` (metadata flows from checkout
   to membership); the verified webhook matches the event's plan id
   against the catalog, records the premium level + interval, and
   creates the subscription with its paid-through period. **The
   redirect alone grants nothing** — only membership events grant.

**Lifetime (one-time — unauthenticated, new buyers hold no token).**

1. The client calls `POST /v1/checkout/lifetime` with
   `{"plan": "lifetime_starter".."lifetime_ultimate"}` (lightly
   rate-limited).
2. The service provisions a PENDING license (`paid=false` — inert) and
   creates the Whop checkout with that license id in `metadata`. The
   response returns the `purchase_url` AND the license code.
3. Redeeming the code before payment is confirmed returns
   `402 payment_pending` — the code is inert.
4. Whop's one-time flow fulfills with **`payment.succeeded`** — the
   money-moving event for one-time products. The verified webhook
   reads the purchased plan id (`variant_id`) from the payment object
   itself, matches it against the server catalog, resolves the license
   (payment metadata, the membership association, or an authoritative
   retrieval), confirms the payment status does not contradict
   success, and only then flips the license to `paid=true` with the
   tier and device limit taken from the CATALOG entry for that plan id
   (1/2/3/5). Membership events for lifetime plans only record the
   membership↔license association — they never fulfill. The buyer
   redeems the code and the existing Ed25519 entitlement flow issues
   the token (device seats enforced as always).
5. Refunds (`refund.created`/`refund.updated` with status
   `succeeded`) and lost disputes flip `paid` back to false — no
   further seats redeem; a failed/canceled refund or a won dispute
   restores it only after the authoritative payment confirms it is not
   refunded.

## 5. Migrating from the Stripe integration

Nothing manual: on first boot against an existing database, the service
converts the schema in one transaction — subscription entitlements are
preserved, full Stripe rows are archived read-only to
`billing_legacy_stripe`, Stripe columns/tables are dropped, the
webhook-events ledger is kept. The conversion is idempotent (safe on
every restart). Stripe-era subscribers keep their paid access until it
naturally expires; they resubscribe through the Whop checkout.

## 6. Production promotion checklist

1. Repeat §2 on `whop.com` (new account, key, product, variants,
   webhook — sandbox assets do not carry over).
2. Set all `WHOP_*` production values (new secrets, not sandbox ones)
   and `WHOP_ENV=production`.
3. Point the webhook at the production service URL (HTTPS) and confirm
   the dashboard test event returns 2xx.
4. Watch the first real checkout end-to-end: purchase_url opens, the
   `membership.activated` delivery appears in the webhook's delivery
   log, and the license's `GET /v1/subscriptions/{ref}` flips to
   `active`.
5. Keep `/docs` disabled or authenticated at the edge if your policy
   requires it.

## 7. What is NOT verified here

The webhook/checkout code is tested against real Whop payload shapes,
signatures and a mock REST provider (106 pytest cases + a live
end-to-end flow against a mock-backed service), but **no live Whop
account was available in this environment** — a real
sandbox checkout-to-webhook run (§2 step 6 and §6 step 4) is the one
remaining manual verification. See `docs/VERIFICATION.md`.
