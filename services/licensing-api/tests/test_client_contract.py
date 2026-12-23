"""End-to-end client contract: exactly the flow the browser companion and
the desktop client perform, against a live in-process service — including
the pinned-key verification the clients do locally (the browser via
WebCrypto, the Rust client via ed25519-dalek).

Any change here that breaks these tests means shipping clients stop
working — that is what this suite protects.
"""

from __future__ import annotations

import base64
import json

import nacl.signing
import pytest
from httpx import ASGITransport, AsyncClient
from tests.conftest import bearer, redeem_token

# The verify key compiled into the shipped clients (browser companion
# PF.Licensing.PUBLIC_KEY_B64 and Rust licensing.rs EMBEDDED_PUBLIC_KEY_B64).
PINNED_CLIENT_KEY_B64 = "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw"


def b64url_decode(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def verify_like_client(token: dict, key_b64: str = PINNED_CLIENT_KEY_B64) -> bool:
    """Reimplementation of the clients' local check: canonical bytes +
    pinned key. Must accept the service's tokens and reject anyone else's."""
    from app.entitlements import canonical_bytes

    if token.get("product") != "prepflow":
        return False
    payload = {k: token[k] for k in token if k != "signature"}
    key = nacl.signing.VerifyKey(b64url_decode(key_b64))
    try:
        key.verify(canonical_bytes(payload), b64url_decode(token["signature"]))
        return True
    except nacl.exceptions.BadSignatureError:
        return False


def bearer(token: dict) -> str:
    raw = json.dumps(token).encode()
    return "Bearer " + base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


@pytest.mark.asyncio
async def test_browser_companion_flow_end_to_end(client: AsyncClient):
    # CORS preflight: the companion is served from a different origin
    pre = await client.options(
        "/v1/licenses/redeem",
        headers={
            "Origin": "http://localhost:8921",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert pre.status_code == 200
    assert "access-control-allow-origin" in {k.lower() for k in pre.headers}

    # 1. redeem on this device
    r = await client.post(
        "/v1/licenses/redeem",
        json={"code": "sumo-t2", "device_id": "dev-browser-1", "device_name": "Browser on Linux"},
    )
    assert r.status_code == 201, r.text
    token = r.json()["token"]

    # 2. the client verifies the token locally against the pinned key
    assert verify_like_client(token), "service token must verify against the pinned client key"

    # 3. a second device joins the same license
    r2 = await client.post(
        "/v1/licenses/redeem",
        json={"code": "SUMO-T2", "device_id": "dev-browser-2", "device_name": "Browser on Windows"},
    )
    assert r2.status_code == 201
    assert verify_like_client(r2.json()["token"])

    # 4. the tier limit (2) rejects a third device with an actionable error
    r3 = await client.post(
        "/v1/licenses/redeem",
        json={"code": "SUMO-T2", "device_id": "dev-browser-3", "device_name": "Third"},
    )
    assert r3.status_code == 409
    assert r3.json()["error"] == "device_limit_reached"

    # 5. device list flags the current device
    lst = await client.get(
        "/v1/licenses/devices",
        headers={"Authorization": bearer(token), "X-Device-Id": "dev-browser-2"},
    )
    assert lst.status_code == 200
    devices = lst.json()["devices"]
    assert {d["device_id"] for d in devices} == {"dev-browser-1", "dev-browser-2"}
    assert next(d for d in devices if d["device_id"] == "dev-browser-2")["current"] is True

    # 6. seat transfer: deactivate, then the third device can join
    off = await client.post(
        "/v1/licenses/devices/deactivate",
        headers={"Authorization": bearer(token)},
        json={"device_id": "dev-browser-1"},
    )
    assert off.status_code == 200
    r4 = await client.post(
        "/v1/licenses/redeem",
        json={"code": "SUMO-T2", "device_id": "dev-browser-3", "device_name": "Third"},
    )
    assert r4.status_code == 201

    # 7. subscription lifecycle via the demo endpoint (flag enabled in CI),
    #    authenticated by the owning entitlement token like production
    sub = await client.post(
        "/v1/subscriptions",
        json={"account_ref": token["license_id"]},
        headers={"Authorization": bearer(token)},
    )
    assert sub.status_code == 201 and sub.json()["status"] == "active"

    state = await client.get(
        f"/v1/subscriptions/{token['license_id']}", headers={"Authorization": bearer(token)}
    )
    assert state.json()["status"] == "active" and state.json()["allowed"] is True

    cancelled = await client.post(
        "/v1/subscriptions/cancel",
        json={"account_ref": token["license_id"]},
        headers={"Authorization": bearer(token)},
    )
    assert cancelled.json()["status"] == "cancelled"

    # cancelled-but-paid → still allowed until the period ends
    state2 = await client.get(
        f"/v1/subscriptions/{token['license_id']}", headers={"Authorization": bearer(token)}
    )
    assert state2.json()["status"] == "cancelled" and state2.json()["allowed"] is True


@pytest.mark.asyncio
async def test_foreign_signed_tokens_fail_the_pinned_check(client: AsyncClient):
    """A service with a different key (compromised mirror, misdeployment)
    produces tokens the shipped clients must refuse."""
    from app.entitlements import issue_token

    foreign = issue_token(
        license_id="pf-evil", tier=4, device_limit=5,
        issued_at="2026-12-22T00:00:00Z",
        seed=bytes.fromhex("ab" * 32),
    )
    assert not verify_like_client(foreign), "foreign-key token must not verify"


@pytest.mark.asyncio
async def test_tampered_token_fails_the_pinned_check(client: AsyncClient):
    from app.entitlements import issue_token

    token = issue_token(
        license_id="pf-t", tier=1, device_limit=1,
        issued_at="2026-12-22T00:00:00Z",
        seed=bytes.fromhex("07" * 32),
    )
    token["tier"] = 4  # escalation attempt
    assert not verify_like_client(token)


@pytest.mark.asyncio
async def test_demo_endpoints_disabled_in_production(client, monkeypatch):
    """With the flag off (the shipped default), direct activation AND
    cancellation are refused — the billing provider is the only writer
    of subscription state, so an unauthenticated client can neither start
    nor grief-cancel a subscription."""
    from app.main import _settings

    monkeypatch.setattr(_settings, "enable_demo_endpoints", False)

    token = await redeem_token(client, code="SUMO-T1", device_id="dev-prod")
    auth = bearer(token)
    r = await client.post(
        "/v1/subscriptions", json={"account_ref": token["license_id"]}, headers={"Authorization": auth}
    )
    assert r.status_code == 403
    assert r.json()["error"] == "demo_endpoints_disabled"

    r2 = await client.post(
        "/v1/subscriptions/cancel", json={"account_ref": token["license_id"]}, headers={"Authorization": auth}
    )
    assert r2.status_code == 403
    assert r2.json()["error"] == "demo_endpoints_disabled"

    # read-only state verification stays available in every deployment —
    # but only for the account's own entitlement token
    r3 = await client.get(
        f"/v1/subscriptions/{token['license_id']}", headers={"Authorization": auth}
    )
    assert r3.status_code == 200
    assert r3.json()["allowed"] is False
    r4 = await client.get(f"/v1/subscriptions/{token['license_id']}")
    assert r4.status_code == 401
