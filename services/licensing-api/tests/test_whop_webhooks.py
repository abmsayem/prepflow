"""Whop webhook integration tests — the full production-readiness
matrix.

Every event is a real Whop payload shape (envelope {"id": "msg_...",
"type": ..., "data": {...}}), signed exactly as Whop signs deliveries:
HMAC-SHA256 over "{webhook-id}.{webhook-timestamp}.{raw body}" with the
complete ws_... secret as UTF-8 bytes, base64 signature, v1,-tagged.

Covers: signature verification (valid/invalid/altered/stale/missing
headers/non-object bodies), malformed payloads, the membership status
map and lifecycle (trial, renewal, cancellation, expiry, dunning,
resubscription, refund/dispute revocation), payment events never
granting access, license metadata validation, transactional idempotency
(sequential + genuinely concurrent on a file-backed database),
out-of-order events, and authoritative retrieval on uncertain ordering.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

import httpx
import pytest

WHOP_SECRET = "ws_test_secret_0123456789"
NOW = int(time.time())
PERIOD_END_ISO = (
    datetime.now(timezone.utc) + timedelta(days=30)
).strftime("%Y-%m-%dT%H:%M:%S.000Z")
OLD_PERIOD_END_ISO = (
    datetime.now(timezone.utc) + timedelta(days=1)
).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def iso_in(days: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).strftime(
        "%Y-%m-%dT%H:%M:%S.000Z"
    )


def membership_obj(
    status="active",
    membership_id="mem_T1",
    license_id="pf-lwh-1",
    period_end=PERIOD_END_ISO,
    updated_at=None,
    variant_id="plan_test_monthly",
    extra=None,
) -> dict:
    obj = {
        "id": membership_id,
        "status": status,
        "current_period_start": iso_in(-30),
        "current_period_end": period_end,
        "cancel_at_period_end": False,
        "metadata": {"license_id": license_id} if license_id is not None else None,
        "variant_id": variant_id,
        "product_id": "prod_T1",
        "user_id": "user_T1",
        "created_at": iso_in(-30),
        "updated_at": updated_at or iso_in(0),
    }
    if extra:
        obj.update(extra)
    return obj


def payment_obj(
    payment_id="pay_T1",
    membership_id="mem_T1",
    status="paid",
    license_id="pf-lwh-1",
    refunded_at=None,
    auto_refunded=False,
    refunded_amount=None,
    extra=None,
) -> dict:
    obj = {
        "id": payment_id,
        "status": status,
        "membership_id": membership_id,
        "metadata": {"license_id": license_id} if license_id is not None else None,
        "variant_id": "plan_test_monthly",
        "paid_at": iso_in(0) if status == "paid" else None,
        "refunded_at": refunded_at,
        "auto_refunded": auto_refunded,
        "dispute_created_at": None,
    }
    if refunded_amount is not None:
        obj["refunded_amount"] = {"amount": refunded_amount, "currency": "usd"}
    if extra:
        obj.update(extra)
    return obj


_EVENT_SEQ = iter(range(1, 100000))


def whop_event(etype: str, data_object: dict, event_id=None) -> dict:
    if event_id is None:
        event_id = f"msg_autoid_{next(_EVENT_SEQ)}"
    return {"id": event_id, "type": etype, "data": data_object}


def sign_delivery(
    body: bytes,
    secret: str = WHOP_SECRET,
    ts: int | None = None,
    event_id: str = "msg_T1",
    scheme: str = "v1",
) -> dict:
    ts = NOW if ts is None else ts
    signed = event_id.encode() + b"." + str(ts).encode() + b"." + body
    digest = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    sig = base64.b64encode(digest).decode("ascii")
    return {
        "webhook-id": event_id,
        "webhook-timestamp": str(ts),
        "webhook-signature": f"{scheme},{sig}",
    }


async def post_whop(client, event: dict, headers: dict | None = None, raw: bytes | None = None):
    body = raw if raw is not None else json.dumps(event, separators=(",", ":")).encode()
    if headers is None:
        headers = sign_delivery(body, event_id=event.get("id", "msg_T1"))
    return await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )


async def redeem_token(client, code="SUMO-T1", device_id="dev-whop-1") -> dict:
    r = await client.post(
        "/v1/licenses/redeem", json={"code": code, "device_id": device_id, "device_name": "t"}
    )
    assert r.status_code == 201, r.text
    return r.json()["token"]


def bearer(token: dict) -> str:
    raw = json.dumps(token).encode()
    return "Bearer " + base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@asynccontextmanager
async def db_session():
    from app.main import db

    async with db.session() as session:
        yield session


@pytest.fixture(autouse=True)
async def _default_license(client):
    """The default fixture events use license id pf-lwh-1; make it a REAL
    license (foreign/metadata validation rejects ids that don't exist —
    exactly what the foreign-metadata tests verify)."""
    async with db_session() as session:
        from app.models import License
        from sqlalchemy import select

        existing = await session.scalar(select(License).where(License.id == "pf-lwh-1"))
        if existing is None:
            session.add(License(id="pf-lwh-1", code="WHOP-TEST-1", tier=1, device_limit=2))
            await session.commit()


# --------------------------------------------------------------------------
# signature verification
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_valid_signature_accepted(client):
    ev = whop_event("membership.activated", membership_obj())
    r = await post_whop(client, ev)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["received"] is True and body["applied"] is True


@pytest.mark.asyncio
async def test_wrong_secret_rejected(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    r = await post_whop(client, ev, headers=sign_delivery(body, secret="ws_OTHER_secret"))
    assert r.status_code == 400 and r.json()["error"] == "invalid_signature"


@pytest.mark.asyncio
async def test_altered_payload_rejected(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body)
    # attacker modifies the body after signing
    tampered = body.replace(b'"active"', b'"trialing"')
    r = await post_whop(client, ev, headers=headers, raw=tampered)
    assert r.status_code == 400 and r.json()["error"] == "invalid_signature"


@pytest.mark.asyncio
async def test_stale_timestamp_rejected(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    r = await post_whop(client, ev, headers=sign_delivery(body, ts=int(time.time()) - 301))
    assert r.status_code == 400 and r.json()["error"] == "stale_timestamp"


@pytest.mark.asyncio
async def test_future_timestamp_rejected(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    # fresh timestamps: module-level NOW drifts as the suite runs
    r = await post_whop(client, ev, headers=sign_delivery(body, ts=int(time.time()) + 301))
    assert r.status_code == 400 and r.json()["error"] == "stale_timestamp"


@pytest.mark.asyncio
async def test_timestamp_within_tolerance_accepted(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    r = await post_whop(client, ev, headers=sign_delivery(body, ts=NOW - 295))
    assert r.status_code == 200


@pytest.mark.asyncio
async def test_missing_headers_rejected(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    full = sign_delivery(body)
    for drop in ("webhook-id", "webhook-timestamp", "webhook-signature"):
        headers = {k: v for k, v in full.items() if k != drop}
        r = await client.post("/v1/webhooks/whop", content=body, headers=headers)
        assert r.status_code == 400, (drop, r.text)


@pytest.mark.asyncio
async def test_non_json_body_rejected_with_valid_signature(client):
    body = b"not json at all"
    r = await post_whop(client, {}, headers=sign_delivery(body), raw=body)
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_json_array_body_rejected_with_valid_signature(client):
    body = b'[{"id":"msg_T1"}]'
    r = await post_whop(client, {}, headers=sign_delivery(body), raw=body)
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_signature_without_v1_tag_rejected(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    r = await post_whop(client, ev, headers=sign_delivery(body, scheme="v2"))
    assert r.status_code == 400 and r.json()["error"] == "invalid_signature"


@pytest.mark.asyncio
async def test_multiple_signatures_one_valid_accepted(client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    good = sign_delivery(body)
    valid_sig = good["webhook-signature"]
    decoy = "v1," + base64.b64encode(b"\x00" * 32).decode()
    headers = dict(good)
    headers["webhook-signature"] = f"{decoy} {valid_sig} v1,AAAA"
    r = await client.post("/v1/webhooks/whop", content=body, headers=headers)
    assert r.status_code == 200


@pytest.mark.asyncio
async def test_secret_used_verbatim_not_base64_decoded(client):
    """The complete ws_ secret signs as its literal UTF-8 bytes. The
    standardwebhooks library base64-DECODES whatever key it is handed
    (the trap the official whop-sdk has to pre-encode against): a
    signature computed with any OTHER derivation of the secret — here
    the SDK-style pre-encoded ASCII — must FAIL."""
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    ts = NOW
    event_id = ev["id"]
    signed = event_id.encode() + b"." + str(ts).encode() + b"." + body

    def _sig(key_bytes: bytes) -> str:
        digest = hmac.new(key_bytes, signed, hashlib.sha256).digest()
        return "v1," + base64.b64encode(digest).decode()

    # WRONG derivation: the secret pre-encoded as base64 ASCII (what the
    # standardwebhooks trap would effectively sign with)
    pre_encoded = base64.b64encode(WHOP_SECRET.encode("utf-8"))
    r = await client.post(
        "/v1/webhooks/whop",
        content=body,
        headers={
            "webhook-id": event_id,
            "webhook-timestamp": str(ts),
            "webhook-signature": _sig(pre_encoded),
        },
    )
    assert r.status_code == 400 and r.json()["error"] == "invalid_signature"
    # CORRECT derivation: the literal UTF-8 bytes of the complete secret
    r = await client.post(
        "/v1/webhooks/whop",
        content=body,
        headers={
            "webhook-id": event_id,
            "webhook-timestamp": str(ts),
            "webhook-signature": _sig(WHOP_SECRET.encode("utf-8")),
        },
    )
    assert r.status_code == 200


# --------------------------------------------------------------------------
# malformed payloads
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_malformed_membership_id_rejected(client):
    ev = whop_event("membership.activated", membership_obj(membership_id="not_mem"))
    r = await post_whop(client, ev)
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_missing_status_rejected(client):
    obj = membership_obj()
    del obj["status"]
    r = await post_whop(client, whop_event("membership.updated", obj))
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_malformed_period_rejected(client):
    obj = membership_obj()
    obj["current_period_end"] = "next tuesday"
    r = await post_whop(client, whop_event("membership.updated", obj))
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_non_integer_period_rejected(client):
    obj = membership_obj()
    obj["current_period_end"] = 1800000000  # Stripe-style unix int, NOT Whop ISO
    r = await post_whop(client, whop_event("membership.updated", obj))
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_malformed_metadata_rejected(client):
    obj = membership_obj()
    obj["metadata"] = "pf-lwh-1"
    r = await post_whop(client, whop_event("membership.activated", obj))
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_malformed_payment_id_rejected(client):
    ev = whop_event("payment.succeeded", payment_obj(payment_id="not_pay"))
    r = await post_whop(client, ev)
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_malformed_payment_membership_rejected(client):
    ev = whop_event("payment.succeeded", payment_obj(membership_id=99))
    r = await post_whop(client, ev)
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


@pytest.mark.asyncio
async def test_malformed_refunded_amount_rejected(client):
    ev = whop_event("payment.succeeded", payment_obj(refunded_amount={"amount": 12.5}))
    r = await post_whop(client, ev)
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"


# --------------------------------------------------------------------------
# membership lifecycle (authoritative access)
# --------------------------------------------------------------------------


async def _get_state(client, token, ref):
    return await client.get(f"/v1/subscriptions/{ref}", headers={"Authorization": bearer(token)})


@pytest.mark.asyncio
async def test_membership_activated_grants_access(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d1")
    ref = token["license_id"]
    ev = whop_event("membership.activated", membership_obj(license_id=ref))
    r = await post_whop(client, ev)
    assert r.status_code == 200 and r.json()["applied"] is True
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "active" and state.json()["allowed"] is True
    assert state.json()["expires_at"] is not None


@pytest.mark.asyncio
async def test_trialing_is_eligible(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d2")
    ref = token["license_id"]
    ev = whop_event("membership.activated", membership_obj(status="trialing", license_id=ref))
    await post_whop(client, ev)
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "active" and state.json()["allowed"] is True


@pytest.mark.asyncio
async def test_canceled_keeps_paid_through_period(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d3")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="canceled", license_id=ref, period_end=iso_in(10)),
        ),
    )
    assert r.json()["applied"] is True
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "cancelled" and state.json()["allowed"] is True
    assert state.json()["expires_at"] is not None  # paid-through reported


@pytest.mark.asyncio
async def test_past_due_dunning_never_extends(client):
    """past_due: access continues ONLY through the confirmed paid-through
    date — no extension while payment is failing."""
    token = await redeem_token(client, code="SUMO-T1", device_id="d4")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    # payment fails → membership goes past_due, Whop does NOT move the
    # paid-through date forward
    r = await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="past_due", license_id=ref, period_end=iso_in(3)),
        ),
    )
    assert r.json()["applied"] is True
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "cancelled"  # dunning semantics
    assert state.json()["allowed"] is True  # through the paid-through date
    # paid-through passes without confirmed renewal → expired by date
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        sub.expires_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=1)
        await session.commit()
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False


@pytest.mark.asyncio
async def test_expired_status_with_future_period_denies(client):
    """expired verdict with a still-future paid-until date: deny (the
    date is bookkeeping, not access)."""
    token = await redeem_token(client, code="SUMO-T1", device_id="d5")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="expired", license_id=ref, period_end=iso_in(20)),
        ),
    )
    assert r.json()["applied"] is True
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False
    assert state.json()["expires_at"] is not None


@pytest.mark.asyncio
async def test_deactivated_revokes_immediately(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d6")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event(
            "membership.deactivated",
            membership_obj(status="expired", license_id=ref, period_end=iso_in(20)),
        ),
    )
    assert r.json()["applied"] is True
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False


@pytest.mark.asyncio
async def test_non_granting_statuses_fail_closed(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d7")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    for status in ("scheduled", "drafted", "unresolved", "canceling"):
        r = await post_whop(
            client,
            whop_event(
                "membership.updated",
                membership_obj(status=status, license_id=ref, period_end=iso_in(20)),
                event_id=f"msg_ng_{status}",
            ),
        )
        assert r.status_code == 200, (status, r.text)
        # scheduled/drafted/unresolved deny; canceling keeps access
        # through the period (cancelled semantics)
        state = await _get_state(client, token, ref)
        if status == "canceling":
            assert state.json()["status"] == "cancelled" and state.json()["allowed"] is True
        else:
            assert state.json()["status"] == "expired" and state.json()["allowed"] is False


@pytest.mark.asyncio
async def test_unknown_status_changes_nothing(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d8")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="quantum", license_id=ref),
        ),
    )
    assert r.status_code == 200 and r.json()["applied"] is False
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "active"  # unchanged — never guessed


@pytest.mark.asyncio
async def test_renewal_extends_period(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d9")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(license_id=ref, period_end=iso_in(60)),
            event_id="msg_renew_1",
        ),
    )
    assert r.json()["applied"] is True
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.expires_at - datetime.now(timezone.utc).replace(tzinfo=None) > timedelta(days=59)


@pytest.mark.asyncio
async def test_resubscription_with_new_membership_id(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d10")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="expired", license_id=ref, membership_id="mem_T1"),
            event_id="msg_exp_1",
        ),
    )
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "expired"
    # resubscription: a NEW membership id starts a new lifecycle
    r = await post_whop(
        client,
        whop_event(
            "membership.activated",
            membership_obj(license_id=ref, membership_id="mem_T2", period_end=iso_in(30)),
            event_id="msg_resub_1",
        ),
    )
    assert r.json()["applied"] is True and not r.json().get("out_of_order")
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.status == "active" and sub.whop_membership_id == "mem_T2"


@pytest.mark.asyncio
async def test_activated_without_period_uses_conservative_window(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d11")
    ref = token["license_id"]
    obj = membership_obj(license_id=ref, period_end=None)
    r = await post_whop(client, whop_event("membership.activated", obj))
    assert r.json()["applied"] is True
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        # fail closed: short window, not unbounded access
        assert sub.expires_at - datetime.now(timezone.utc).replace(tzinfo=None) <= timedelta(days=32)


# --------------------------------------------------------------------------
# payment events: records only, never access
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_payment_succeeded_never_grants_access(client):
    # no membership ever existed: a payment event alone must create nothing
    token = await redeem_token(client, code="SUMO-T1", device_id="d12")
    ref = token["license_id"]
    r = await post_whop(
        client, whop_event("payment.succeeded", payment_obj(license_id=ref))
    )
    assert r.status_code == 200 and r.json()["applied"] is False
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "none" and state.json()["allowed"] is False


@pytest.mark.asyncio
async def test_payment_failed_updates_notification_state_only(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d13")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event("payment.failed", payment_obj(license_id=ref, status="unresolved")),
    )
    assert r.status_code == 200 and r.json()["applied"] is False
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.status == "active"  # access unchanged through paid-through
        assert sub.last_payment_status == "unresolved"
        assert sub.last_payment_event_at is not None
        assert sub.payment_action_required is False


@pytest.mark.asyncio
async def test_payment_requires_action_flag(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d14")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event("payment.requires_action", payment_obj(license_id=ref, status="processing")),
    )
    assert r.status_code == 200
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.payment_action_required is True
        assert sub.status == "active"  # still no access change


@pytest.mark.asyncio
async def test_refund_revokes_access_fail_closed(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d15")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event(
            "payment.succeeded",
            payment_obj(license_id=ref, refunded_at=iso_in(0)),
        ),
    )
    assert r.json()["applied"] is True  # the revocation was applied
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False


@pytest.mark.asyncio
async def test_auto_refund_and_partial_refund_revoke(client):
    for i, kw in enumerate(
        ({"auto_refunded": True}, {"refunded_amount": "9.99"}), start=16
    ):
        token = await redeem_token(client, code=f"SUMO-T{i-14}", device_id=f"d{i}")
        ref = token["license_id"]
        await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
        r = await post_whop(
            client, whop_event("payment.succeeded", payment_obj(license_id=ref, **kw))
        )
        assert r.json()["applied"] is True, kw
        state = await _get_state(client, token, ref)
        assert state.json()["status"] == "expired", kw


@pytest.mark.asyncio
async def test_zero_refunded_amount_does_not_revoke(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d18")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    r = await post_whop(
        client,
        whop_event("payment.succeeded", payment_obj(license_id=ref, refunded_amount="0.00")),
    )
    assert r.json()["applied"] is False
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "active"


@pytest.mark.asyncio
async def test_payment_without_license_ledgered_silently(client):
    # payments are not state-critical: unmapped ones are acknowledged
    ev = whop_event("payment.succeeded", payment_obj(license_id=None, membership_id="mem_XXX"))
    r = await post_whop(client, ev)
    assert r.status_code == 200 and r.json()["applied"] is False
    async with db_session() as session:
        from app.models import WebhookEvent

        assert await session.get(WebhookEvent, ev["id"]) is not None


@pytest.mark.asyncio
async def test_payment_resolves_license_via_membership_mapping(client):
    # payment without metadata but with a known membership id resolves
    token = await redeem_token(client, code="SUMO-T1", device_id="d19")
    ref = token["license_id"]
    await post_whop(
        client, whop_event("membership.activated", membership_obj(license_id=ref))
    )
    r = await post_whop(
        client,
        whop_event(
            "payment.failed",
            payment_obj(license_id=None, membership_id="mem_T1", status="unresolved"),
        ),
    )
    assert r.status_code == 200
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.last_payment_status == "unresolved"


# --------------------------------------------------------------------------
# license metadata / mapping validation
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_unmapped_membership_event_rejected_then_applies(client):
    """No metadata and no stored mapping → 400 (Whop retries, id not
    consumed). After a mapped event lands, the retry succeeds."""
    obj = membership_obj(license_id=None)
    r = await post_whop(client, whop_event("membership.activated", obj))
    assert r.status_code == 400 and r.json()["error"] == "unmapped_license"
    async with db_session() as session:
        from app.models import WebhookEvent

        assert await session.get(WebhookEvent, "msg_T1") is None  # not consumed
    # a mapped event for a REAL license records the membership mapping
    token = await redeem_token(client, code="SUMO-T1", device_id="d20")
    ref = token["license_id"]
    await post_whop(
        client,
        whop_event("membership.activated", membership_obj(license_id=ref), event_id="msg_map_1"),
    )
    # now the original (retry) resolves via the stored mapping and applies
    # (its first delivery was rolled back with the 400, so the id was
    # never consumed)
    r = await post_whop(client, whop_event("membership.activated", obj))
    assert r.status_code == 200 and r.json()["applied"] is True


@pytest.mark.asyncio
async def test_foreign_membership_metadata_rejected(client):
    """metadata.license_id pointing at a nonexistent license: never
    applied, rejected for retry (deployment misconfiguration, loudly)."""
    obj = membership_obj(license_id="pf-does-not-exist")
    r = await post_whop(client, whop_event("membership.activated", obj))
    # no license, no sub: the event cannot resolve → unmapped
    assert r.status_code == 400 and r.json()["error"] == "unmapped_license"


# --------------------------------------------------------------------------
# idempotency: sequential + concurrent
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_duplicate_delivery_idempotent(client):
    ev = whop_event("membership.activated", membership_obj())
    r1 = await post_whop(client, ev)
    r2 = await post_whop(client, ev)  # redelivery, same webhook-id
    assert r1.json()["applied"] is True
    assert r2.json()["duplicate"] is True and r2.json()["applied"] is False


@pytest.mark.asyncio
async def test_concurrent_duplicate_delivery_safe(file_client):
    ev = whop_event("membership.activated", membership_obj())
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body)
    results = await asyncio.gather(
        *[
            file_client.post(
                "/v1/webhooks/whop",
                content=body,
                headers={"Content-Type": "application/json", **headers},
            )
            for _ in range(4)
        ]
    )
    codes = [r.status_code for r in results]
    applied = [r.json().get("applied") for r in results]
    assert all(c == 200 for c in codes), codes
    assert sum(1 for a in applied if a) == 1  # exactly one application


# --------------------------------------------------------------------------
# event ordering
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stale_renewal_cannot_revert_newer_state(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d21")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    # renewal: newer event, later period
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(license_id=ref, period_end=iso_in(60)),
            event_id="msg_new_1",
        ),
    )
    # stale event arrives LAST (older webhook-timestamp) — rejected
    ev = whop_event(
        "membership.updated", membership_obj(license_id=ref, period_end=iso_in(2))
    )
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW - 100, event_id="msg_old_1")
    r = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r.status_code == 200
    assert r.json()["out_of_order"] is True and r.json()["applied"] is False
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.expires_at - datetime.now(timezone.utc).replace(tzinfo=None) > timedelta(days=59)  # newer kept


@pytest.mark.asyncio
async def test_stale_active_cannot_resurrect_expired(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d22")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="expired", license_id=ref),
            event_id="msg_exp_2",
        ),
    )
    ev = whop_event("membership.updated", membership_obj(license_id=ref))
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW - 50, event_id="msg_stale_act")
    r = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r.json().get("out_of_order") is True
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False


@pytest.mark.asyncio
async def test_same_second_tie_cannot_resurrect_but_can_downgrade(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d23")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="canceled", license_id=ref),
            event_id="msg_cancel_tie",
        ),
    )
    # same webhook-timestamp active — blocked (would resurrect)
    ev = whop_event("membership.updated", membership_obj(license_id=ref))
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW, event_id="msg_tie_act")
    r = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r.json().get("out_of_order") is True
    async with db_session() as session:
        from app.models import Subscription

        assert (await session.get(Subscription, ref)).status == "cancelled"


@pytest.mark.asyncio
async def test_out_of_order_event_ledgered_and_idempotent(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d24")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    ev = whop_event("membership.updated", membership_obj(license_id=ref))
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW - 200, event_id="msg_oo_1")
    r1 = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r1.status_code == 200 and r1.json()["out_of_order"] is True
    r2 = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r2.json()["duplicate"] is True
    async with db_session() as session:
        from app.models import WebhookEvent

        row = await session.get(WebhookEvent, "msg_oo_1")
        assert row is not None and row.provider == "whop"


# --------------------------------------------------------------------------
# authoritative retrieval on uncertain ordering
# --------------------------------------------------------------------------


class _MockWhopAPI:
    """httpx mock transport standing in for the Whop REST API. Records
    requests; serves a configurable membership object."""

    def __init__(self, membership: dict | None):
        self.membership = membership
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.url.path.endswith("/memberships/mem_T1"):
            if self.membership is None:
                return httpx.Response(500)
            return httpx.Response(200, json=self.membership)
        return httpx.Response(404)


@pytest.mark.asyncio
async def test_uncertain_order_resolved_by_authoritative_retrieval(client, monkeypatch):
    """A same-second tie that would be blocked locally is resolved by
    fetching the authoritative membership: if Whop's copy is NEWER, it
    applies."""
    token = await redeem_token(client, code="SUMO-T1", device_id="d25")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="canceled", license_id=ref),
            event_id="msg_cancel_2",
        ),
    )
    # Whop's authoritative copy says ACTIVE and was updated LATER
    api = _MockWhopAPI(membership_obj(status="active", updated_at=iso_in(0.01)))
    import app.main as main_mod
    from app.whop import WhopClient

    monkeypatch.setattr(
        main_mod, "_whop_client",
        lambda: WhopClient(
            api_key="k", api_base="https://api.whop.com/api/v1",
            api_version_date="2026-12-23", transport=httpx.MockTransport(api.handler),
        ),
    )
    ev = whop_event("membership.updated", membership_obj(license_id=ref))
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW, event_id="msg_tie_retr")
    r = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r.status_code == 200
    assert r.json()["applied"] is True  # authoritative state won
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "active"
    assert any(req.url.path.endswith("/memberships/mem_T1") for req in api.requests)


@pytest.mark.asyncio
async def test_retrieval_older_than_local_keeps_local_verdict(client, monkeypatch):
    token = await redeem_token(client, code="SUMO-T1", device_id="d26")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="canceled", license_id=ref, updated_at=iso_in(0.02)),
            event_id="msg_cancel_3",
        ),
    )
    # Whop's copy is the SAME version as already applied → no change
    api = _MockWhopAPI(membership_obj(status="canceled", updated_at=iso_in(0.02)))
    import app.main as main_mod
    from app.whop import WhopClient

    monkeypatch.setattr(
        main_mod, "_whop_client",
        lambda: WhopClient(
            api_key="k", api_base="https://api.whop.com/api/v1",
            api_version_date="2026-12-23", transport=httpx.MockTransport(api.handler),
        ),
    )
    ev = whop_event("membership.updated", membership_obj(license_id=ref))
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW, event_id="msg_tie_old")
    r = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "cancelled"  # local verdict kept, never resurrected


@pytest.mark.asyncio
async def test_retrieval_failure_keeps_local_verdict(client, monkeypatch):
    token = await redeem_token(client, code="SUMO-T1", device_id="d27")
    ref = token["license_id"]
    await post_whop(client, whop_event("membership.activated", membership_obj(license_id=ref)))
    await post_whop(
        client,
        whop_event(
            "membership.updated",
            membership_obj(status="canceled", license_id=ref),
            event_id="msg_cancel_4",
        ),
    )
    api = _MockWhopAPI(membership=None)  # provider 500
    import app.main as main_mod
    from app.whop import WhopClient

    monkeypatch.setattr(
        main_mod, "_whop_client",
        lambda: WhopClient(
            api_key="k", api_base="https://api.whop.com/api/v1",
            api_version_date="2026-12-23", transport=httpx.MockTransport(api.handler),
        ),
    )
    ev = whop_event("membership.updated", membership_obj(license_id=ref))
    body = json.dumps(ev, separators=(",", ":")).encode()
    headers = sign_delivery(body, ts=NOW, event_id="msg_tie_fail")
    r = await client.post(
        "/v1/webhooks/whop", content=body, headers={"Content-Type": "application/json", **headers}
    )
    assert r.status_code == 200
    assert r.json().get("out_of_order") is True  # fail closed, acknowledged
    state = await _get_state(client, token, ref)
    assert state.json()["status"] == "cancelled"


# --------------------------------------------------------------------------
# unknown event types (forward compatibility)
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_unknown_event_type_acknowledged_without_state(client):
    r = await post_whop(client, whop_event("invoice.created", {"id": "in_X", "object": "invoice"}))
    assert r.status_code == 200 and r.json()["applied"] is False


@pytest.mark.asyncio
async def test_non_object_payload_rejected(client):
    r = await post_whop(client, {"id": "msg_T1", "type": "membership.activated", "data": "nope"})
    assert r.status_code == 400 and r.json()["error"] == "malformed_event"
