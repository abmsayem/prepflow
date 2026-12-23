"""Whop billing integration — REST client, webhook verification, event
parsing.

Grounded in the official sources (checked 2026-12-23):

- REST API: ``https://api.whop.com/api/v1`` (production) and
  ``https://sandbox-api.whop.com/api/v1`` (sandbox) — fully separate
  deployments. ``Authorization: Bearer <API key>``, version pinned per
  request with the ``Api-Version-Date`` header, idempotent writes via
  ``Idempotency-Key`` (all documented in the Whop API getting-started
  guide and the API's OpenAPI spec).
- Checkout: ``POST /checkout_configurations`` with ``account_id``,
  ``variant_id``, ``metadata`` and ``redirect_url``; the response
  carries the hosted ``purchase_url``. Whop copies checkout
  ``metadata`` onto the resulting membership (and payments), which is
  how webhook events resolve the PrepFlow license id.
- Webhooks: Whop signs deliveries with the Standard Webhooks scheme —
  headers ``webhook-id`` / ``webhook-timestamp`` / ``webhook-
  signature``, HMAC-SHA256 over ``"{webhook-id}.{webhook-timestamp}.
  {raw body}"``, base64 signature, ``v1,``-tagged (possibly multiple)
  entries. The signing secret is the literal UTF-8 bytes of the
  complete ``ws_...`` string shown in the dashboard — prefix included,
  never base64-decoded (confirmed by the official ``whop-sdk``
  2.8.1 ``whop_sdk.lib.verify_webhook``, which exists precisely to
  undo the standard library's base64-decoding of the secret).
- Events: ``membership.activated`` / ``membership.updated`` /
  ``membership.deactivated`` carry the authoritative membership state;
  ``payment.succeeded`` / ``payment.failed`` /
  ``payment.requires_action`` carry payment records. Membership
  statuses: trialing, active, past_due, completed, canceled, expired,
  canceling, scheduled, drafted, unresolved (Whop OpenAPI Membership
  schema; ``active``/``trialing`` grant access, ``past_due`` is the
  grace period after a failed payment, ``canceled``/``expired`` do not
  grant access).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone

import httpx

WHOP_SECRET_PREFIX = "ws_"

# Whop membership status → PrepFlow service status.
#
# The service vocabulary stays {active, cancelled, expired} — the exact
# contract the Rust desktop client and browser companion parse; unknown
# statuses are ignored by the clients, so nothing outside this set may
# ever be emitted.
#
#   trialing  → active     (eligible for access — task policy)
#   active    → active     (eligible)
#   completed → active     (one-time purchases keep access per Whop's
#                           status docs; the paid-through date still
#                           gates it)
#   past_due  → cancelled  (dunning: access continues only through the
#                           CONFIRMED paid-through period — never
#                           extended without a confirmed renewal)
#   canceling → cancelled  (scheduled to stop; access through period
#                           end)
#   canceled  → cancelled  (access through the confirmed paid-through
#                           period — task policy)
#   expired   → expired    (deny)
#   scheduled → expired    (period not started — no access yet)
#   drafted   → expired    (not live)
#   unresolved → expired   (payment state unresolved — fail closed)
#
# Any OTHER status is unknown: the event is acknowledged and ledgered
# but changes nothing (a future/typo status must never become free
# access by guessing).
MEMBERSHIP_STATUS_MAP = {
    "trialing": "active",
    "active": "active",
    "completed": "active",
    "past_due": "cancelled",
    "canceling": "cancelled",
    "canceled": "cancelled",
    "expired": "expired",
    "scheduled": "expired",
    "drafted": "expired",
    "unresolved": "expired",
}

# Events this service subscribes to (the deployment's webhook must
# select exactly these; unknown-but-valid Whop events are still handled
# gracefully as record-only, never an error).
MEMBERSHIP_EVENTS = {"membership.activated", "membership.updated", "membership.deactivated"}
PAYMENT_EVENTS = {"payment.succeeded", "payment.failed", "payment.requires_action"}
# Refund lifecycle (rf_ objects): statuses pending / requires_action /
# succeeded / failed / canceled. A SUCCEEDED refund revokes; a failed
# or canceled one may restore what a refund revoked.
REFUND_EVENTS = {"refund.created", "refund.updated"}
# Dispute/chargeback lifecycle (dspt_ objects): open states
# (needs_response / warning_* / under_review / generating_response)
# revoke fail-closed; won / prevented / warning_closed resolve in the
# account's favor; lost is a permanent loss.
DISPUTE_EVENTS = {"dispute.created", "dispute.updated"}
SUBSCRIBED_EVENTS = MEMBERSHIP_EVENTS | PAYMENT_EVENTS | REFUND_EVENTS | DISPUTE_EVENTS

# Known Whop events this service deliberately does not act on beyond
# acknowledgment + ledger (informational or handled through the above).
KNOWN_RECORD_ONLY_EVENTS = {
    "membership.trial_ending_soon",
    "membership.cancel_at_period_end_changed",
    "payment.created",
    "payment.pending",
    "payment.authorized",
    "payment.canceled",
    "dispute_alert.created",
}


class WhopEventError(ValueError):
    """The delivery is not a verifiable/well-formed Whop webhook.

    The message is safe to return to the caller (never contains the
    secret).
    """

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class WhopApiError(RuntimeError):
    """The Whop REST API failed or returned something malformed.

    Sanitized: never includes the API key or request Authorization
    header.
    """


class UnmappedLicenseError(ValueError):
    """The event's membership cannot be mapped to a PrepFlow license."""


@dataclass
class ParsedWhopEvent:
    event_id: str  # webhook-id header — the idempotency key
    whop_type: str
    # "apply" changes subscription state; "record_only" is acknowledged
    # without state changes (payments, informational, unknown types)
    action: str
    # webhook-timestamp (unix seconds) — the ordering key
    created: int
    license_id: str | None = None  # from membership metadata
    membership_id: str | None = None
    variant_id: str | None = None
    # service-level status the event implies (membership events only)
    status: str | None = None
    expires_at: datetime | None = None
    raw_status: str | None = None
    # membership.updated_at — the authoritative object version
    membership_updated_at: datetime | None = None
    # payment fields (record-only events)
    payment_id: str | None = None
    payment_status: str | None = None
    payment_amount: str | None = None  # decimal string, major units
    payment_currency: str | None = None
    refunded: bool = False
    requires_action: bool = False
    # Whop member/user reference (user_...) when the event carries one
    whop_user_id: str | None = None
    # account reference (biz_...) when the event object carries one —
    # validated against the deployment's WHOP_ACCOUNT_ID
    account_id: str | None = None
    # refund fields (rf_ objects from refund.created/updated)
    refund_id: str | None = None
    refund_status: str | None = None
    # dispute fields (dspt_ objects from dispute.created/updated)
    dispute_id: str | None = None
    dispute_status: str | None = None
    dispute_reason: str | None = None
    reason: str | None = field(default=None)


# --------------------------------------------------------------------------
# Webhook verification (Standard Webhooks, exactly as Whop signs)
# --------------------------------------------------------------------------


def _parse_signature_header(header: str) -> list[str]:
    """Standard Webhooks format: ``v1,<base64>`` entries — the COMMA
    separates the version tag from the digest inside an entry, and
    multiple entries are SPACE-separated (``v1,sig1 v1,sig2``). Anything
    without the ``v1`` tag is ignored."""
    signatures: list[str] = []
    for entry in header.split():
        if entry.startswith("v1,"):
            candidate = entry[3:].strip()
            if candidate:
                signatures.append(candidate)
    return signatures


def verify_webhook(
    raw_body: bytes,
    webhook_id: str | None,
    webhook_timestamp: str | None,
    webhook_signature: str | None,
    secret: str,
    tolerance_seconds: int = 300,
    now: float | None = None,
) -> dict:
    """Verifies a Whop webhook delivery and returns the parsed body.

    Exactly the documented scheme:

    - HMAC-SHA256 over ``{webhook-id}.{webhook-timestamp}.{raw body}``;
    - the key is the complete ``ws_...`` secret as UTF-8 bytes — the
      prefix is key material, never stripped, never base64-decoded;
    - the expected signature is base64(HMAC) and must match a
      ``v1,``-tagged entry of the ``webhook-signature`` header
      (constant-time comparison, multiple entries allowed);
    - the timestamp must be within ``tolerance_seconds`` of now, in
      BOTH directions (future timestamps are attacks, not clock skew);
    - the id must be a non-empty string, the timestamp a base-10
      integer.

    Raises WhopEventError (code + safe message) on any failure.
    """
    if not secret:
        raise WhopEventError("whop_not_configured", "Webhook secret is not configured on this deployment")
    if not isinstance(webhook_id, str) or not webhook_id.strip():
        raise WhopEventError("invalid_signature", "webhook-id header is required")
    if not isinstance(webhook_timestamp, str) or not webhook_timestamp.strip():
        raise WhopEventError("invalid_signature", "webhook-timestamp header is required")
    try:
        ts = int(webhook_timestamp.strip())
    except ValueError:
        raise WhopEventError("invalid_signature", "webhook-timestamp must be a unix-seconds integer") from None
    if not isinstance(webhook_signature, str) or not webhook_signature.strip():
        raise WhopEventError("invalid_signature", "webhook-signature header is required")

    now = time.time() if now is None else now
    if abs(now - ts) > tolerance_seconds:
        raise WhopEventError(
            "stale_timestamp",
            f"webhook-timestamp is outside the {int(tolerance_seconds)}-second tolerance window",
        )

    signatures = _parse_signature_header(webhook_signature)
    if not signatures:
        raise WhopEventError("invalid_signature", "webhook-signature must carry a v1-tagged signature")

    # Standard Webhooks: the signed payload is the exact bytes
    # "{webhook-id}.{webhook-timestamp}.{body}". The raw body is used
    # verbatim — re-serialized JSON does not verify.
    signed = webhook_id.encode("utf-8") + b"." + str(ts).encode("ascii") + b"." + raw_body
    digest = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    expected = base64.b64encode(digest).decode("ascii")

    if not any(hmac.compare_digest(expected, candidate) for candidate in signatures):
        raise WhopEventError("invalid_signature", "webhook signature does not match this delivery")

    try:
        event = json.loads(raw_body)
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise WhopEventError("malformed_event", "webhook body is not valid JSON") from None
    if not isinstance(event, dict):
        raise WhopEventError("malformed_event", "webhook body must be a JSON object")
    return event


# --------------------------------------------------------------------------
# Event parsing
# --------------------------------------------------------------------------


def _require_dict(obj, what: str) -> dict:
    if not isinstance(obj, dict):
        raise WhopEventError("malformed_event", f"{what} must be a JSON object")
    return obj


def _iso_to_datetime(value, what: str) -> datetime | None:
    """Whop timestamps are ISO 8601 strings (e.g. 2026-01-01T12:00:00.000Z).
    None passes through; anything else is rejected — never guessed."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise WhopEventError("malformed_event", f"{what} must be an ISO 8601 string")
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        raise WhopEventError("malformed_event", f"{what} is not a valid ISO 8601 timestamp") from None
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed


def _membership_paid_through(obj: dict) -> datetime | None:
    """The confirmed paid-through / access-end date.

    Renewing memberships carry ``current_period_end``; fixed-expiration
    memberships (trials, one-time terms) carry ``expires_at``. Whop
    documents both; either may be null. A malformed value is rejected.
    """
    period_end = _iso_to_datetime(obj.get("current_period_end"), "data.object.current_period_end")
    expires = _iso_to_datetime(obj.get("expires_at"), "data.object.expires_at")
    if period_end is not None and expires is not None:
        # access ends at whichever comes first (fail closed)
        return min(period_end, expires)
    return period_end or expires


def _resource_object(payload: dict) -> dict:
    """Whop's event envelope puts the resource object directly in ``data``
    ({"id": "msg_...", "type": ..., "data": {<resource>}}). A nested
    ``data.object`` dict is tolerated for robustness; anything else is
    the resource itself."""
    data = _require_dict(payload.get("data"), "data")
    nested = data.get("object")
    if isinstance(nested, dict):
        return nested
    return data


def _membership_license_id(obj: dict) -> str | None:
    metadata = obj.get("metadata")
    if metadata is None:
        return None
    if not isinstance(metadata, dict):
        raise WhopEventError("malformed_event", "data.object.metadata must be a JSON object")
    lid = metadata.get("license_id")
    if lid is None:
        return None
    if not isinstance(lid, str):
        raise WhopEventError("malformed_event", "data.object.metadata.license_id must be a string")
    return lid.strip() or None


def _membership_event(payload: dict, event_id: str, created: int) -> ParsedWhopEvent:
    event_type = payload["type"]
    obj = _resource_object(payload)
    if not isinstance(obj.get("id"), str) or not obj["id"].startswith("mem_"):
        raise WhopEventError("malformed_event", "data.object.id must be a Whop membership id (mem_...)")
    raw_status = obj.get("status")
    if not isinstance(raw_status, str) or not raw_status.strip():
        raise WhopEventError("malformed_event", "data.object.status is required")

    variant = obj.get("variant_id")
    if variant is not None and not isinstance(variant, str):
        raise WhopEventError("malformed_event", "data.object.variant_id must be a string (plan_...)")

    user_id = obj.get("user_id")
    if user_id is not None and not isinstance(user_id, str):
        raise WhopEventError("malformed_event", "data.object.user_id must be a string (user_...) or null")

    # the account object the membership belongs to (the biz_ seller) —
    # present on real Whop membership payloads; validated against the
    # deployment's WHOP_ACCOUNT_ID when available
    account_id = None
    account = obj.get("account")
    if isinstance(account, dict):
        account_id = account.get("id")
    if account_id is not None and not isinstance(account_id, str):
        raise WhopEventError("malformed_event", "data.object.account.id must be a string (biz_...) or null")

    base = dict(
        event_id=event_id,
        whop_type=event_type,
        created=created,
        license_id=_membership_license_id(obj),
        membership_id=obj["id"],
        variant_id=variant,
        membership_updated_at=_iso_to_datetime(obj.get("updated_at"), "data.object.updated_at"),
        whop_user_id=user_id,
        account_id=account_id,
    )

    if raw_status not in MEMBERSHIP_STATUS_MAP:
        # unknown status: acknowledge + ledger, change nothing (never
        # guess a mapping — a typo must not become free access)
        return ParsedWhopEvent(
            action="record_only",
            raw_status=raw_status,
            reason=f"unknown membership status {raw_status!r}",
            **base,
        )

    if event_type == "membership.deactivated":
        # access revoked (dunning exhausted, admin removal): immediate
        # cutoff — Whop sends no further state change for this lifecycle
        return ParsedWhopEvent(action="apply", status="expired", raw_status=raw_status, **base)

    if raw_status in ("active", "completed", "trialing") and base["license_id"] is None:
        # access-granting events must be resolvable to a license
        # (non-granting ones may legitimately arrive unmapped)
        pass  # resolution is the applier's job; it rejects unmapped

    return ParsedWhopEvent(
        action="apply",
        status=MEMBERSHIP_STATUS_MAP[raw_status],
        expires_at=_membership_paid_through(obj),
        raw_status=raw_status,
        **base,
    )


def _payment_event(payload: dict, event_id: str, created: int) -> ParsedWhopEvent:
    event_type = payload["type"]
    obj = _resource_object(payload)
    if not isinstance(obj.get("id"), str) or not obj["id"].startswith("pay_"):
        raise WhopEventError("malformed_event", "data.object.id must be a Whop payment id (pay_...)")

    membership_id = obj.get("membership_id")
    if membership_id is not None and not isinstance(membership_id, str):
        raise WhopEventError("malformed_event", "data.object.membership_id must be a string (mem_...) or null")

    # the purchased variant (plan_...) — THE identity of what was paid
    # for; lifetime fulfillment matches it against the server catalog
    variant_id = obj.get("variant_id")
    if variant_id is not None and not isinstance(variant_id, str):
        raise WhopEventError("malformed_event", "data.object.variant_id must be a string (plan_...) or null")

    account_id = obj.get("account_id")
    if account_id is not None and not isinstance(account_id, str):
        raise WhopEventError("malformed_event", "data.object.account_id must be a string (biz_...) or null")

    status = obj.get("status")
    if status is not None and not isinstance(status, str):
        raise WhopEventError("malformed_event", "data.object.status must be a string")

    # refund / dispute indicators on the payment object (payment
    # events never GRANT access; a refunded payment REVOKES it —
    # fail closed)
    refunded_at = _iso_to_datetime(obj.get("refunded_at"), "data.object.refunded_at")
    auto_refunded = obj.get("auto_refunded")
    if auto_refunded is not None and not isinstance(auto_refunded, bool):
        raise WhopEventError("malformed_event", "data.object.auto_refunded must be a boolean")
    refunded_amount = obj.get("refunded_amount")
    amount_refunded_flag = False
    if refunded_amount is not None:
        if not isinstance(refunded_amount, dict):
            raise WhopEventError("malformed_event", "data.object.refunded_amount must be a Money object")
        amount = refunded_amount.get("amount")
        if amount is not None:
            if not isinstance(amount, str):
                raise WhopEventError("malformed_event", "data.object.refunded_amount.amount must be a decimal string")
            try:
                amount_refunded_flag = float(amount) > 0
            except ValueError:
                raise WhopEventError(
                    "malformed_event", "data.object.refunded_amount.amount is not a decimal"
                ) from None

    refunded = bool(refunded_at is not None or auto_refunded or amount_refunded_flag)

    # amount is a Whop Money object {"amount": "12.00", "currency": "usd"}
    pay_amount: str | None = None
    pay_currency: str | None = None
    amount_obj = obj.get("amount")
    if amount_obj is not None:
        if not isinstance(amount_obj, dict):
            raise WhopEventError("malformed_event", "data.object.amount must be a Money object")
        amt = amount_obj.get("amount")
        cur = amount_obj.get("currency")
        if amt is not None and not isinstance(amt, str):
            raise WhopEventError("malformed_event", "data.object.amount.amount must be a decimal string")
        if cur is not None and not isinstance(cur, str):
            raise WhopEventError("malformed_event", "data.object.amount.currency must be a string")
        pay_amount, pay_currency = amt, cur

    return ParsedWhopEvent(
        event_id=event_id,
        whop_type=event_type,
        # payment.succeeded MAY fulfill a lifetime one-time purchase
        # (the applier checks the catalog plan + payment status);
        # failed / requires_action are notification state only
        action="apply" if event_type == "payment.succeeded" else "record_only",
        created=created,
        license_id=_membership_license_id(obj),
        membership_id=membership_id,
        variant_id=variant_id,
        account_id=account_id,
        payment_id=obj["id"],
        payment_status=status,
        payment_amount=pay_amount,
        payment_currency=pay_currency,
        refunded=refunded,
        requires_action=(event_type == "payment.requires_action"),
        reason=(
            "payment succeeded — may fulfill a catalog lifetime purchase"
            if event_type == "payment.succeeded"
            else "payment event — recorded without granting access"
        ),
    )


# refund statuses per the Whop Refund schema
REFUND_STATUSES = {"pending", "requires_action", "succeeded", "failed", "canceled"}


def _refund_event(payload: dict, event_id: str, created: int) -> ParsedWhopEvent:
    event_type = payload["type"]
    obj = _resource_object(payload)
    if not isinstance(obj.get("id"), str) or not obj["id"].startswith("rf_"):
        raise WhopEventError("malformed_event", "data.object.id must be a Whop refund id (rf_...)")

    payment_id = obj.get("payment_id")
    if payment_id is not None and not isinstance(payment_id, str):
        raise WhopEventError("malformed_event", "data.object.payment_id must be a string (pay_...) or null")

    status = obj.get("status")
    if not isinstance(status, str):
        raise WhopEventError("malformed_event", "data.object.status is required on refund events")

    account_id = obj.get("account_id")
    if account_id is not None and not isinstance(account_id, str):
        raise WhopEventError("malformed_event", "data.object.account_id must be a string (biz_...) or null")

    # the refunded amount as it settled (Money object)
    amount: str | None = None
    amount_obj = obj.get("amount")
    if amount_obj is not None:
        if not isinstance(amount_obj, dict):
            raise WhopEventError("malformed_event", "data.object.amount must be a Money object")
        amount = amount_obj.get("amount")
        if amount is not None and not isinstance(amount, str):
            raise WhopEventError("malformed_event", "data.object.amount.amount must be a decimal string")

    return ParsedWhopEvent(
        event_id=event_id,
        whop_type=event_type,
        # a KNOWN status drives revocation/restoration; an unknown one
        # never guesses (record-only)
        action="apply" if status in REFUND_STATUSES else "record_only",
        created=created,
        license_id=_membership_license_id(obj),
        payment_id=payment_id,
        refund_id=obj["id"],
        refund_status=status,
        account_id=account_id,
        payment_amount=amount,
        reason=(
            "refund event — revokes or restores per confirmed status"
            if status in REFUND_STATUSES
            else "refund event with unknown status — recorded without state change"
        ),
    )


# dispute statuses per the Whop Dispute schema
DISPUTE_STATUSES = {
    "needs_response", "warning_needs_response", "under_review",
    "warning_under_review", "generating_response",
    "won", "lost", "prevented", "warning_closed",
}


def _dispute_event(payload: dict, event_id: str, created: int) -> ParsedWhopEvent:
    event_type = payload["type"]
    obj = _resource_object(payload)
    if not isinstance(obj.get("id"), str) or not obj["id"].startswith("dspt_"):
        raise WhopEventError("malformed_event", "data.object.id must be a Whop dispute id (dspt_...)")

    status = obj.get("status")
    if not isinstance(status, str):
        raise WhopEventError("malformed_event", "data.object.status is required on dispute events")

    # the disputed payment: the schema nests it as data.object.payment.id
    payment_id = obj.get("payment_id")
    if payment_id is None:
        payment_obj = obj.get("payment")
        if isinstance(payment_obj, dict):
            payment_id = payment_obj.get("id")
    if payment_id is not None and not isinstance(payment_id, str):
        raise WhopEventError("malformed_event", "disputed payment reference must be a string (pay_...) or null")

    variant_id = obj.get("variant_id")
    if variant_id is not None and not isinstance(variant_id, str):
        raise WhopEventError("malformed_event", "data.object.variant_id must be a string (plan_...) or null")

    account_id = obj.get("account_id")
    if account_id is not None and not isinstance(account_id, str):
        raise WhopEventError("malformed_event", "data.object.account_id must be a string (biz_...) or null")

    reason = obj.get("reason")
    if reason is not None and not isinstance(reason, str):
        raise WhopEventError("malformed_event", "data.object.reason must be a string or null")

    return ParsedWhopEvent(
        event_id=event_id,
        whop_type=event_type,
        action="apply" if status in DISPUTE_STATUSES else "record_only",
        created=created,
        license_id=None,  # disputes carry no license metadata
        payment_id=payment_id,
        variant_id=variant_id,
        account_id=account_id,
        dispute_id=obj["id"],
        dispute_status=status,
        dispute_reason=reason,
        reason=(
            "dispute event — revokes or restores per resolution status"
            if status in DISPUTE_STATUSES
            else "dispute event with unknown status — recorded without state change"
        ),
    )


def parse_whop_event(payload: dict, event_id: str, created: int) -> ParsedWhopEvent:
    """Parses a verified Whop webhook body, or raises WhopEventError
    with a precise reason. Never guesses."""
    event_type = payload.get("type")
    if not isinstance(event_type, str) or not event_type.strip():
        raise WhopEventError("malformed_event", "event.type is required")
    if event_type in MEMBERSHIP_EVENTS:
        return _membership_event(payload, event_id, created)
    if event_type in PAYMENT_EVENTS:
        return _payment_event(payload, event_id, created)
    if event_type in REFUND_EVENTS:
        return _refund_event(payload, event_id, created)
    if event_type in DISPUTE_EVENTS:
        return _dispute_event(payload, event_id, created)
    # any other Whop event type: acknowledged + ledgered, no state change
    # (forward compatibility — unknown types must never 4xx the provider)
    return ParsedWhopEvent(
        event_id=event_id, whop_type=event_type, action="record_only", created=created,
        reason="not a subscribed event type",
    )


# --------------------------------------------------------------------------
# REST client (checkout creation, authoritative membership retrieval)
# --------------------------------------------------------------------------


class WhopClient:
    """Thin async REST client for the endpoints this service uses.

    The API key lives ONLY here (server side): it is sent as a Bearer
    token to Whop and never appears in responses, logs or client-facing
    errors. ``transport`` is injectable for tests.
    """

    def __init__(
        self,
        api_key: str,
        api_base: str,
        api_version_date: str,
        timeout: float = 15.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self.api_key = api_key
        self.api_base = api_base.rstrip("/")
        self.api_version_date = api_version_date
        self._transport = transport
        self._timeout = timeout

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.api_base,
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Api-Version-Date": self.api_version_date,
                "Accept": "application/json",
            },
            timeout=self._timeout,
            transport=self._transport,
        )

    async def create_checkout(
        self,
        *,
        variant_id: str,
        account_id: str,
        metadata: dict[str, str],
        redirect_url: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict:
        """Creates a hosted checkout configuration and returns
        ``{"id": "ch_...", "purchase_url": "https://..."}``.

        The metadata is copied by Whop onto the resulting membership —
        this is how webhook events resolve the license id. Never grants
        access by itself: only membership webhooks do.
        """
        body: dict = {
            "account_id": account_id,
            "variant_id": variant_id,
            "metadata": metadata,
        }
        if redirect_url:
            body["redirect_url"] = redirect_url
        headers = {"Idempotency-Key": idempotency_key} if idempotency_key else {}
        try:
            async with self._client() as client:
                resp = await client.post("/checkout_configurations", json=body, headers=headers)
        except httpx.HTTPError as exc:
            raise WhopApiError(f"billing provider unreachable: {type(exc).__name__}") from exc
        return self._validate_checkout_response(resp)

    @staticmethod
    def _validate_checkout_response(resp: httpx.Response) -> dict:
        if resp.status_code >= 500:
            raise WhopApiError(f"billing provider error (HTTP {resp.status_code})")
        if resp.status_code >= 400:
            # sanitized: pass only the provider's own error code through
            try:
                detail = (resp.json() or {}).get("error", {})
                code = detail.get("code") if isinstance(detail, dict) else None
            except Exception:
                code = None
            msg = f"checkout rejected by billing provider (HTTP {resp.status_code}"
            msg += f", {code})" if code else ")"
            raise WhopApiError(msg)
        try:
            data = resp.json()
        except Exception:
            raise WhopApiError("billing provider returned a non-JSON response") from None
        if not isinstance(data, dict):
            raise WhopApiError("billing provider returned a malformed checkout response")
        url = data.get("purchase_url")
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            raise WhopApiError("billing provider response is missing a usable purchase_url")
        checkout_id = data.get("id")
        if checkout_id is not None and not isinstance(checkout_id, str):
            raise WhopApiError("billing provider returned a malformed checkout id")
        return {"id": checkout_id, "purchase_url": url}

    async def retrieve_plan(self, plan_id: str) -> dict:
        """Fetches the authoritative plan/variant object (GET
        /plans/{id}) — used by the deployment plan-ID verifier to
        confirm each configured id is the right plan (kind, billing
        interval, account) before first boot."""
        try:
            async with self._client() as client:
                resp = await client.get(f"/plans/{plan_id}")
        except httpx.HTTPError as exc:
            raise WhopApiError(f"billing provider unreachable: {type(exc).__name__}") from exc
        if resp.status_code == 404:
            raise WhopApiError(f"plan {plan_id} not found at the billing provider")
        if resp.status_code >= 400:
            raise WhopApiError(f"plan retrieval failed (HTTP {resp.status_code})")
        try:
            data = resp.json()
        except Exception:
            raise WhopApiError("billing provider returned a non-JSON plan") from None
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            raise WhopApiError("billing provider returned a malformed plan object")
        return data

    async def retrieve_payment(self, payment_id: str) -> dict:
        """Fetches the authoritative payment object (GET /payments/{id})
        — used to resolve refunds/disputes to the purchase they affect
        and to confirm current refund state before restoring."""
        try:
            async with self._client() as client:
                resp = await client.get(f"/payments/{payment_id}")
        except httpx.HTTPError as exc:
            raise WhopApiError(f"billing provider unreachable: {type(exc).__name__}") from exc
        if resp.status_code == 404:
            raise WhopApiError("payment not found at the billing provider")
        if resp.status_code >= 400:
            raise WhopApiError(f"payment retrieval failed (HTTP {resp.status_code})")
        try:
            data = resp.json()
        except Exception:
            raise WhopApiError("billing provider returned a non-JSON payment") from None
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            raise WhopApiError("billing provider returned a malformed payment object")
        return data

    async def retrieve_refund(self, refund_id: str) -> dict:
        """Fetches the authoritative refund object (GET /refunds/{id})."""
        try:
            async with self._client() as client:
                resp = await client.get(f"/refunds/{refund_id}")
        except httpx.HTTPError as exc:
            raise WhopApiError(f"billing provider unreachable: {type(exc).__name__}") from exc
        if resp.status_code == 404:
            raise WhopApiError("refund not found at the billing provider")
        if resp.status_code >= 400:
            raise WhopApiError(f"refund retrieval failed (HTTP {resp.status_code})")
        try:
            data = resp.json()
        except Exception:
            raise WhopApiError("billing provider returned a non-JSON refund") from None
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            raise WhopApiError("billing provider returned a malformed refund object")
        return data

    async def retrieve_dispute(self, dispute_id: str) -> dict:
        """Fetches the authoritative dispute object (GET /disputes/{id})."""
        try:
            async with self._client() as client:
                resp = await client.get(f"/disputes/{dispute_id}")
        except httpx.HTTPError as exc:
            raise WhopApiError(f"billing provider unreachable: {type(exc).__name__}") from exc
        if resp.status_code == 404:
            raise WhopApiError("dispute not found at the billing provider")
        if resp.status_code >= 400:
            raise WhopApiError(f"dispute retrieval failed (HTTP {resp.status_code})")
        try:
            data = resp.json()
        except Exception:
            raise WhopApiError("billing provider returned a non-JSON dispute") from None
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            raise WhopApiError("billing provider returned a malformed dispute object")
        return data

    async def retrieve_membership(self, membership_id: str) -> dict:
        """Fetches the authoritative membership object — used when event
        ordering or state is uncertain. Returns the raw object; callers
        validate it through the same parsing rules as events."""
        try:
            async with self._client() as client:
                resp = await client.get(f"/memberships/{membership_id}")
        except httpx.HTTPError as exc:
            raise WhopApiError(f"billing provider unreachable: {type(exc).__name__}") from exc
        if resp.status_code == 404:
            raise WhopApiError("membership not found at the billing provider")
        if resp.status_code >= 400:
            raise WhopApiError(f"membership retrieval failed (HTTP {resp.status_code})")
        try:
            data = resp.json()
        except Exception:
            raise WhopApiError("billing provider returned a non-JSON membership") from None
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            raise WhopApiError("billing provider returned a malformed membership object")
        return data
