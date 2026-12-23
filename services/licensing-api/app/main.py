"""PrepFlow licensing API (PRD §6.10, §17.6).

FastAPI service that redemptions AppSumo-style codes, manages device
seats, issues Ed25519-signed entitlement tokens in the exact PRD schema,
and tracks a separate AI-writing subscription. The desktop client
verifies tokens locally with the embedded public key; this service is
the only signer.

Run (development):
    uvicorn app.main:app --reload
"""

from __future__ import annotations

import json
import logging
import secrets
from contextlib import asynccontextmanager
from datetime import timedelta

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import select, text

from .config import get_settings, validate_production
from .db import Database
from .entitlements import (
    TIERS,
    b64url_decode,
    issue_token,
    signing_key_of,
    verify_token,
)
from .models import Device, License, Subscription, iso, utcnow
from .schemas import (
    CheckoutOut,
    CheckoutRequest,
    LifetimeCheckoutOut,
    LifetimeCheckoutRequest,
    PlanOut,
    AdminCodeOut,
    AdminCodeRequest,
    ApiError,
    DeactivateRequest,
    DeviceListOut,
    DeviceOut,
    RedeemRequest,
    SubscriptionActivateRequest,
    SubscriptionCancelRequest,
    SubscriptionOut,
    SubscriptionVerifyOut,
    VerifyOut,
    VerifyRequest,
    WebhookResultOut,
)
from .security import require_admin
from .whop import (
    WhopApiError,
    WhopClient,
    WhopEventError,
    UnmappedLicenseError,
    parse_whop_event,
    verify_webhook,
)
from .webhooks import apply_whop_event
from .whop_plans import (
    AI_PREMIUM_KIND,
    CATALOG,
    LIFETIME_KIND,
    WhopPlan,
    plan_by_key,
)

log = logging.getLogger("prepflow.licensing")

db = Database()
_settings = get_settings()
_verifying_key = bytes(signing_key_of(_settings.signing_seed).verify_key)


async def _seed_demo_codes(session) -> None:
    """Seeds SUMO-T1..T4 when DEV seed_demo_codes is enabled."""
    for code, info in TIERS.items():
        existing = await session.scalar(select(License).where(License.code == code))
        if not existing:
            session.add(
                License(code=code, tier=info["tier"], device_limit=info["device_limit"])
            )
    await session.commit()


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Fail fast: a production deployment with dev-default secrets, wildcard
    # CORS or demo paths enabled must refuse to start (config.ConfigError).
    validate_production(_settings)
    await db.create_all()
    if _settings.seed_demo_codes:
        async with db.session() as session:
            await _seed_demo_codes(session)
        log.warning("DEV MODE: demo codes SUMO-T1..T4 seeded — never enable in production")
    if not _settings.whop_webhook_secret:
        log.warning(
            "whop_webhook_secret not set — POST /v1/webhooks/whop will refuse "
            "deliveries (set WHOP_WEBHOOK_SECRET)"
        )
    log.info("licensing API up; public key %s", _settings.public_key_b64)
    yield
    await db.dispose()


app = FastAPI(
    title="PrepFlow Licensing API",
    version="1.0.0",
    description="Redemption, device seats, signed entitlements and AI-subscription state for PrepFlow.",
    lifespan=lifespan,
)

# Browser clients (the companion) redeem from a different origin; the
# endpoints are public REST routes, so CORS is required for them to work.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in _settings.cors_origins.split(",") if o.strip()],
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Device-Id", "X-Admin-Token"],
)


def _err(status_code: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content=ApiError(error=code, message=message).model_dump())


def _bearer_token_payload(authorization: str) -> dict:
    """Decodes 'Bearer <base64url(token-json)>' and verifies the signature.

    Possession of a valid entitlement token is the proof of license.
    """
    if not authorization.startswith("Bearer "):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "missing bearer token")
    try:
        token = json.loads(b64url_decode(authorization[7:]).decode("utf-8"))
    except Exception:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "malformed bearer token")
    try:
        verify_token(token, _verifying_key)
    except ValueError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, f"invalid bearer token: {exc}")
    return token


@app.get("/healthz")
async def healthz():
    return {"status": "ok"}


@app.get("/v1/licenses/public-key")
async def public_key():
    """The public key clients embed for local token verification."""
    return {"public_key": _settings.public_key_b64, "algorithm": "ed25519"}


@app.post(
    "/v1/licenses/redeem",
    status_code=status.HTTP_201_CREATED,
    response_model=None,
    responses={400: {"model": ApiError}, 409: {"model": ApiError}},
)
async def redeem(req: RedeemRequest):
    """Redeems an AppSumo code and activates this device (PRD §6.10.1).

    Seat enforcement is atomic: every redeemer first takes the license
    row's WRITE lock (a row lock on Postgres, the RESERVED write lock on
    SQLite — the portable pessimistic lock), so the device count and the
    insert are serialized against concurrent redemptions of the same
    code. Two concurrent activations of the last free seat yield exactly
    one winner; the loser gets 409, never an over-limit row.
    """
    code = req.code.strip().upper()
    async with db.session() as session:
        license_row = await session.scalar(select(License).where(License.code == code))
        if license_row is None:
            return _err(400, "invalid_code", "This code is not valid.")
        if not license_row.paid:
            # Whop lifetime purchase whose payment has not been confirmed
            # by the verified webhook (or was refunded): the code is
            # inert. Clients show this as "payment pending".
            return _err(
                402, "payment_pending",
                "Payment for this license has not been confirmed yet. "
                "Finish the checkout and try again in a moment.",
            )

        # take the license-row write lock BEFORE reading the device count:
        # concurrent redeemers serialize here on both supported backends
        await session.execute(
            text("UPDATE licenses SET redeemed_at = redeemed_at WHERE id = :lid"),
            {"lid": license_row.id},
        )

        devices = (
            (await session.scalars(select(Device).where(Device.license_id == license_row.id)))
            .all()
        )
        same_device = next((d for d in devices if d.device_id == req.device_id), None)
        if same_device is None and len(devices) >= license_row.device_limit:
            return _err(
                409,
                "device_limit_reached",
                f"Tier {license_row.tier} allows {license_row.device_limit} devices. "
                "Deactivate a device to transfer this seat.",
            )
        if same_device is None:
            session.add(
                Device(license_id=license_row.id, device_id=req.device_id, device_name=req.device_name)
            )
        elif same_device.device_name != req.device_name:
            same_device.device_name = req.device_name
        await session.commit()
        token = issue_token(
            license_id=license_row.id,
            tier=license_row.tier,
            device_limit=license_row.device_limit,
            issued_at=iso(utcnow()),
            seed=_settings.signing_seed,
        )
        return {"token": token}


@app.post(
    "/v1/licenses/verify",
    response_model=VerifyOut,
    responses={400: {"model": ApiError}},
)
async def verify(req: VerifyRequest):
    """Stateless local-style verification of a token's signature."""
    try:
        verify_token(req.token.model_dump(), _verifying_key)
    except ValueError as exc:
        return VerifyOut(valid=False, reason=str(exc))
    return VerifyOut(valid=True)


@app.get("/v1/licenses/devices", response_model=DeviceListOut)
async def list_devices(authorization: str = Header(default=""), x_device_id: str = Header(default="")):
    """Lists the devices activated on the presented license. Send the
    client's own device id in X-Device-Id to flag it as `current`."""
    token = _bearer_token_payload(authorization)
    async with db.session() as session:
        devices = (
            await session.scalars(select(Device).where(Device.license_id == token["license_id"]))
        ).all()
        license_row = await session.get(License, token["license_id"])
        limit = license_row.device_limit if license_row else token["device_limit"]
        return DeviceListOut(
            license_id=token["license_id"],
            device_limit=limit,
            devices=[
                DeviceOut(
                    device_id=d.device_id,
                    device_name=d.device_name,
                    activated_at=iso(d.activated_at),
                    last_seen_at=iso(d.last_seen_at),
                    current=bool(x_device_id) and d.device_id == x_device_id,
                )
                for d in devices
            ],
        )


@app.post("/v1/licenses/devices/deactivate")
async def deactivate_device(req: DeactivateRequest, authorization: str = Header(default="")):
    """Frees a device seat for transfer (PRD §6.10.2)."""
    token = _bearer_token_payload(authorization)
    async with db.session() as session:
        row = (
            await session.scalars(
                select(Device).where(
                    Device.license_id == token["license_id"], Device.device_id == req.device_id
                )
            )
        ).first()
        if row is None:
            return _err(404, "unknown_device", "That device is not activated on this license.")
        await session.delete(row)
        await session.commit()
    return {"deactivated": req.device_id}


# ------------------------- subscriptions -------------------------------


def _owned_account(authorization: str, account_ref: str) -> dict:
    """Entitlement-based authentication + ownership validation for every
    /v1/subscriptions* route: the bearer token must carry a valid
    signature AND its license must be the account being accessed — a
    valid token for someone else's license is 403, not their data."""
    token = _bearer_token_payload(authorization)
    if token.get("license_id") != account_ref:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            "This entitlement does not own that subscription.",
        )
    return token


def _subscription_out(sub: Subscription) -> SubscriptionOut:
    return SubscriptionOut(
        account_ref=sub.account_ref,
        status=sub.status,
        started_at=iso(sub.started_at),
        expires_at=iso(sub.expires_at),
        cancelled_at=iso(sub.cancelled_at),
    )


@app.post("/v1/subscriptions", status_code=201, response_model=SubscriptionOut)
async def activate_subscription(req: SubscriptionActivateRequest, authorization: str = Header(default="")):
    """Starts/renews a subscription directly (demo path).

    Demo-only (403 unless PREPFLOW_ENABLE_DEMO_ENDPOINTS), and like every
    subscription route it requires a valid entitlement token that OWNS
    the account_ref. In production subscriptions are created by Whop
    webhooks exclusively.
    """
    if not _settings.enable_demo_endpoints:
        return _err(
            403,
            "demo_endpoints_disabled",
            "Direct subscription activation is disabled on this deployment. Subscriptions are managed by the billing provider.",
        )
    _owned_account(authorization, req.account_ref)
    async with db.session() as session:
        sub = await session.get(Subscription, req.account_ref)
        now = utcnow()
        if sub is None:
            sub = Subscription(
                account_ref=req.account_ref,
                status="active",
                started_at=now,
                expires_at=now + timedelta(days=_settings.demo_subscription_days),
            )
            session.add(sub)
        elif sub.status in ("cancelled", "expired"):
            # resubscribing (from a cancelled or provider-expired state)
            # re-extends from now — a paid renewal always restores access
            sub.status = "active"
            sub.cancelled_at = None
            sub.started_at = now
            sub.expires_at = now + timedelta(days=_settings.demo_subscription_days)
        sub.last_verified_at = now
        await session.commit()
        return _subscription_out(sub)


@app.post("/v1/subscriptions/cancel", response_model=SubscriptionOut)
async def cancel_subscription(req: SubscriptionCancelRequest, authorization: str = Header(default="")):
    """Cancels at period end — access continues until expires_at.

    Demo path only (403 in production): Whop's webhook is the sole
    writer there. Ownership is enforced like every subscription route.
    """
    if not _settings.enable_demo_endpoints:
        return _err(
            403,
            "demo_endpoints_disabled",
            "Direct subscription cancellation is disabled on this deployment. Subscriptions are managed by the billing provider.",
        )
    _owned_account(authorization, req.account_ref)
    async with db.session() as session:
        sub = await session.get(Subscription, req.account_ref)
        if sub is None:
            return _err(404, "unknown_subscription", "No subscription for this account.")
        sub.status = "cancelled"
        sub.cancelled_at = utcnow()
        await session.commit()
        return _subscription_out(sub)


@app.get("/v1/subscriptions/{account_ref}", response_model=SubscriptionVerifyOut)
async def subscription_state(account_ref: str, authorization: str = Header(default="")):
    """The client's periodic verification call; distinguishes expiry from
    network failure (the client treats failures as grace, not expiry).

    Entitlement-authenticated and ownership-checked: reading another
    account's subscription state requires that account's token.
    """
    _owned_account(authorization, account_ref)
    async with db.session() as session:
        sub = await session.get(Subscription, account_ref)
        if sub is None:
            return SubscriptionVerifyOut(
                account_ref=account_ref, status="none", allowed=False, expires_at=None,
                message="No AI writing subscription.",
            )
        plan_fields = {
            "premium_level": sub.premium_level,
            "interval": sub.interval,
            "plan_key": (
                f"ai_{sub.premium_level}_{sub.interval}"
                if sub.premium_level and sub.interval
                else None
            ),
        }
        now = utcnow()
        if sub.expires_at and sub.expires_at < now:
            if sub.status != "expired":
                sub.status = "expired"
                await session.commit()
            return SubscriptionVerifyOut(
                account_ref=account_ref, status="expired", allowed=False,
                expires_at=iso(sub.expires_at),
                message="AI subscription expired. Core dictation is unaffected.",
                **plan_fields,
            )
        if sub.status == "expired":
            # the billing provider set a definitive expired verdict (unpaid,
            # incomplete, deleted, paused) — a still-future expires_at is the
            # paid-until date, NOT continuing access. Never report active.
            return SubscriptionVerifyOut(
                account_ref=account_ref, status="expired", allowed=False,
                expires_at=iso(sub.expires_at),
                message="AI subscription expired. Core dictation is unaffected.",
                **plan_fields,
            )
        if sub.status == "cancelled":
            return SubscriptionVerifyOut(
                account_ref=account_ref, status="cancelled", allowed=True,
                expires_at=iso(sub.expires_at),
                message="Cancelled — access continues until the paid period ends.",
                **plan_fields,
            )
        sub.last_verified_at = now
        await session.commit()
        return SubscriptionVerifyOut(
            account_ref=account_ref, status="active", allowed=True,
            expires_at=iso(sub.expires_at),
            message="AI writing subscription active.",
            **plan_fields,
        )


# ------------------------- Whop billing --------------------------------


def _whop_client() -> WhopClient:
    """The server-side Whop REST client. The API key never leaves this
    process; tests replace this factory to inject a mock transport."""
    return WhopClient(
        api_key=_settings.whop_api_key,
        api_base=_settings.whop_api_base,
        api_version_date=_settings.whop_api_version_date,
    )


@app.get("/v1/plans", response_model=list[PlanOut])
async def list_plans():
    """The public plan catalog — keys, names, kinds and entitlement
    shapes for pricing UIs. Whop plan IDs are server-side configuration
    and are deliberately not exposed."""
    return [
        PlanOut(
            key=p.key, name=p.name, kind=p.kind, tier=p.tier,
            device_limit=p.device_limit, premium_level=p.premium_level,
            interval=p.interval,
        )
        for p in CATALOG.values()
    ]


def _resolve_plan_key(requested: str) -> WhopPlan | None:
    """Plan lookup with the legacy aliases: "monthly"/"yearly" (the
    first Whop integration's two variants) map to ai_starter_*."""
    key = (requested or "").strip().lower()
    if key in ("monthly", "yearly"):
        key = f"ai_starter_{key}"
    return plan_by_key(key)


@app.post(
    "/v1/subscriptions/checkout",
    status_code=201,
    response_model=CheckoutOut,
    responses={
        400: {"model": ApiError}, 401: {"model": ApiError}, 403: {"model": ApiError},
        502: {"model": ApiError}, 503: {"model": ApiError},
    },
)
async def create_whop_checkout(
    req: CheckoutRequest, authorization: str = Header(default="")
):
    """Creates a hosted Whop checkout for an AI Premium plan and
    returns its `purchase_url`.

    The caller must present a valid entitlement token that OWNS the
    account_ref; the license id is embedded in the checkout `metadata`
    (Whop copies it onto the membership, which is how webhooks resolve
    the account) along with the plan key — metadata only ASSOCIATES;
    the webhook grants based on the plan id it verifies against the
    server catalog. The Whop API key stays server-side — it is never
    returned, logged, or exposed to any client. The redirect alone
    grants NOTHING: access starts only when the membership webhook
    arrives.
    """
    _owned_account(authorization, req.account_ref)
    if not (_settings.whop_api_key and _settings.whop_account_id):
        return _err(
            503, "whop_not_configured",
            "Whop billing is not configured on this deployment "
            "(set WHOP_API_KEY and WHOP_ACCOUNT_ID).",
        )
    plan = _resolve_plan_key(req.plan)
    if plan is None or plan.kind != AI_PREMIUM_KIND:
        return _err(
            400, "invalid_plan",
            f"Unknown AI Premium plan {req.plan!r} — see GET /v1/plans.",
        )
    plan_id = _plan_id_for(plan)
    if not plan_id:
        return _err(
            503, "whop_not_configured",
            f"Plan {plan.key!r} is not configured on this deployment "
            f"(set {plan.env_var}).",
        )
    client = _whop_client()
    try:
        checkout = await client.create_checkout(
            variant_id=plan_id,
            account_id=_settings.whop_account_id,
            metadata={"license_id": req.account_ref, "plan_key": plan.key},
            redirect_url=req.redirect_url,
            idempotency_key=f"pfco-{req.account_ref}-{plan.key}",
        )
    except WhopApiError as exc:
        # sanitized upstream (never contains the API key)
        return _err(502, "whop_api_error", f"Checkout creation failed: {exc}")
    return CheckoutOut(
        account_ref=req.account_ref,
        plan=plan.key,
        purchase_url=checkout["purchase_url"],
        checkout_id=checkout.get("id"),
    )


# --- lifetime checkout (unauthenticated: the buyer has no license yet) ---

# lightweight in-process per-IP throttle: the endpoint is open, and rows
# it creates are inert until a verified webhook flips them to paid
_LIFETIME_RATE = {"window_start": 0.0, "counts": {}}
_LIFETIME_RATE_LIMIT = 20  # checkouts per IP per 10 minutes
_LIFETIME_RATE_WINDOW = 600.0


def _lifetime_rate_ok(ip: str) -> bool:
    import time as _time

    now = _time.monotonic()
    if now - _LIFETIME_RATE["window_start"] > _LIFETIME_RATE_WINDOW:
        _LIFETIME_RATE["window_start"] = now
        _LIFETIME_RATE["counts"] = {}
    count = _LIFETIME_RATE["counts"].get(ip, 0)
    if count >= _LIFETIME_RATE_LIMIT:
        return False
    _LIFETIME_RATE["counts"][ip] = count + 1
    return True


@app.post(
    "/v1/checkout/lifetime",
    status_code=201,
    response_model=LifetimeCheckoutOut,
    responses={400: {"model": ApiError}, 429: {"model": ApiError}, 502: {"model": ApiError}, 503: {"model": ApiError}},
)
async def create_lifetime_checkout(
    req: LifetimeCheckoutRequest, request: Request
):
    """Creates a hosted Whop checkout for a LIFETIME one-time plan.

    New buyers hold no entitlement token, so this endpoint cannot be
    entitlement-authenticated. Instead it provisions a PENDING license
    — unpaid, therefore inert: redeeming its code before payment is
    verified returns "payment pending" — and embeds the license id in
    the checkout metadata. Only the verified membership webhook flips
    the license to paid, with the tier and device limit taken from the
    server-side catalog plan. Client input can never choose the tier.
    """
    plan = _resolve_plan_key(req.plan)
    if plan is None or plan.kind != LIFETIME_KIND:
        return _err(
            400, "invalid_plan",
            f"Unknown lifetime plan {req.plan!r} — see GET /v1/plans.",
        )
    if not (_settings.whop_api_key and _settings.whop_account_id):
        return _err(
            503, "whop_not_configured",
            "Whop billing is not configured on this deployment "
            "(set WHOP_API_KEY and WHOP_ACCOUNT_ID).",
        )
    plan_id = _plan_id_for(plan)
    if not plan_id:
        return _err(
            503, "whop_not_configured",
            f"Plan {plan.key!r} is not configured on this deployment "
            f"(set {plan.env_var}).",
        )
    client_ip = (request.client.host if request.client else "unknown") or "unknown"
    if not _lifetime_rate_ok(client_ip):
        return _err(429, "rate_limited", "Too many checkout requests — try again later.")
    # the pending license: unpaid, source=whop, catalog tier previewed
    # (final authority is the webhook's plan id)
    async with db.session() as session:
        license_row = License(
            tier=plan.tier, device_limit=plan.device_limit,
            paid=False, source="whop", plan_key=plan.key,
        )
        session.add(license_row)
        await session.commit()
        license_id = license_row.id
        license_code = license_row.code
    client = _whop_client()
    try:
        checkout = await client.create_checkout(
            variant_id=plan_id,
            account_id=_settings.whop_account_id,
            metadata={"license_id": license_id, "plan_key": plan.key, "kind": "lifetime"},
            redirect_url=req.redirect_url,
            idempotency_key=f"pfco-{license_id}-{plan.key}",
        )
    except WhopApiError as exc:
        return _err(502, "whop_api_error", f"Checkout creation failed: {exc}")
    return LifetimeCheckoutOut(
        plan=plan.key,
        purchase_url=checkout["purchase_url"],
        checkout_id=checkout.get("id"),
        license_id=license_id,
        license_code=license_code,
    )


def _plan_id_for(plan: WhopPlan) -> str:
    import os

    return os.environ.get(plan.env_var, "").strip()


@app.post(
    "/v1/webhooks/whop",
    response_model=WebhookResultOut,
    responses={400: {"model": ApiError}, 503: {"model": ApiError}},
)
async def whop_webhook(
    request: Request,
    webhook_id: str = Header(default="", alias="webhook-id"),
    webhook_timestamp: str = Header(default="", alias="webhook-timestamp"),
    webhook_signature: str = Header(default="", alias="webhook-signature"),
):
    """Whop's event sink — the ONLY writer of subscription state in
    production.

    Verification chain (Standard Webhooks, exactly as Whop signs):
    HMAC-SHA256 over `"{webhook-id}.{webhook-timestamp}.{raw body}"`
    with the complete `ws_...` secret as UTF-8 bytes (prefix kept, never
    base64-decoded), base64 signature compared constant-time against
    the `v1,`-tagged entries of `webhook-signature`, a five-minute
    timestamp tolerance in both directions, strict parsing of the
    event structure, and TRANSACTIONAL idempotency — the ledger insert
    (keyed on the `webhook-id`) is flushed first, so a concurrent or
    redelivered event is acknowledged (200, duplicate) and never
    applied twice. Membership events are authoritative for access;
    payment events only record payment state.
    """
    if not _settings.whop_webhook_secret:
        return _err(
            503, "whop_not_configured",
            "Whop webhook secret is not configured on this deployment (set WHOP_WEBHOOK_SECRET).",
        )
    # the RAW body, read before any parsing — the signature covers the
    # exact bytes Whop sent
    body = await request.body()
    try:
        payload = verify_webhook(
            body,
            webhook_id,
            webhook_timestamp,
            webhook_signature,
            _settings.whop_webhook_secret,
            _settings.whop_webhook_tolerance_seconds,
        )
    except WhopEventError as exc:
        return _err(400, exc.code, f"Webhook rejected: {exc}")
    try:
        event = parse_whop_event(payload, event_id=webhook_id, created=_header_ts(webhook_timestamp))
    except WhopEventError as exc:
        return _err(400, exc.code, f"Webhook rejected: {exc}")
    # the Whop REST client for authoritative membership retrieval on
    # uncertain ordering (None when the API key is not configured —
    # local ordering rules then decide)
    client = _whop_client() if _settings.whop_api_key else None
    try:
        async with db.session() as session:
            result = await apply_whop_event(
                session, event, client=client,
                expected_account_id=_settings.whop_account_id or None,
            )
    except UnmappedLicenseError as exc:
        # rejected (not acknowledged): Whop retries, and succeeds once
        # the event carries resolvable license metadata
        return _err(400, "unmapped_license", str(exc))
    return WebhookResultOut(
        received=result["received"],
        duplicate=result["duplicate"],
        applied=result.get("applied", True),
        out_of_order=result.get("out_of_order", False),
        foreign_account=result.get("foreign_account", False),
        type=result["type"],
    )


def _header_ts(webhook_timestamp: str) -> int:
    """The ordering key — the verified webhook-timestamp header."""
    try:
        return int(webhook_timestamp.strip())
    except ValueError:
        return 0


# ------------------------- admin ---------------------------------------


@app.post("/v1/admin/codes", status_code=201, response_model=AdminCodeOut)
async def create_code(req: AdminCodeRequest, _: None = Depends(require_admin)):
    """Provisions a redeemable code for a tier (back-office / AppSumo sync)."""
    info = TIERS[f"SUMO-T{req.tier}"]
    code = f"PF-{secrets.token_hex(5).upper()}"
    async with db.session() as session:
        session.add(License(code=code, tier=info["tier"], device_limit=info["device_limit"]))
        await session.commit()
    return AdminCodeOut(code=code, tier=info["tier"], price_usd=info["price_usd"], device_limit=info["device_limit"])
