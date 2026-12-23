"""Licensing API behavior suite — mirrors the PRD's error matrix (§6.10.3)."""

from __future__ import annotations

import base64

import pytest
from httpx import AsyncClient

from app.entitlements import (
    LIFETIME_ENTITLEMENTS,
    SUBSCRIPTION_ENTITLEMENTS,
    canonical_bytes,
    signing_key_of,
)
from tests.conftest import bearer

pytestmark = pytest.mark.asyncio


async def redeem(client: AsyncClient, code: str, device_id: str = "dev-1", device_name: str = "Laptop"):
    return await client.post(
        "/v1/licenses/redeem",
        json={"code": code, "device_id": device_id, "device_name": device_name},
    )


# ------------------------------ health & key ---------------------------


async def test_healthz(client: AsyncClient):
    r = await client.get("/healthz")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


async def test_public_key_endpoint_matches_seed(client: AsyncClient):
    r = await client.get("/v1/licenses/public-key")
    assert r.status_code == 200
    pub = bytes(signing_key_of(bytes.fromhex("07" * 32)).verify_key)
    assert r.json()["public_key"] == base64.urlsafe_b64encode(pub).rstrip(b"=").decode()


# ------------------------------ redemption -----------------------------


async def test_redeem_issues_prd_schema_token(client: AsyncClient):
    r = await redeem(client, "SUMO-T2")
    assert r.status_code == 201
    token = r.json()["token"]
    assert token["product"] == "prepflow"
    assert token["tier"] == 2
    assert token["device_limit"] == 2
    assert token["lifetime_entitlements"] == LIFETIME_ENTITLEMENTS
    assert token["subscription_entitlements"] == SUBSCRIPTION_ENTITLEMENTS
    assert token["license_id"].startswith("pf-")
    assert token["issued_at"].endswith("Z")
    assert len(token["signature"]) > 80


@pytest.mark.parametrize("code", ["sumo-t3", "  SUMO-T3  "])
async def test_redeem_is_case_and_whitespace_insensitive(client: AsyncClient, code: str):
    r = await redeem(client, code)
    assert r.status_code == 201
    assert r.json()["token"]["tier"] == 3


async def test_redeem_invalid_code(client: AsyncClient):
    r = await redeem(client, "NOT-A-CODE")
    assert r.status_code == 400
    body = r.json()
    assert body["error"] == "invalid_code"


async def test_redeem_unknown_but_wellformed_code(client: AsyncClient):
    # a syntactically fine code that was never provisioned
    r = await redeem(client, "PF-DEADBEEF00")
    assert r.status_code == 400
    assert r.json()["error"] == "invalid_code"


async def test_redeem_same_device_is_idempotent(client: AsyncClient):
    first = await redeem(client, "SUMO-T1", device_id="dev-a")
    assert first.status_code == 201
    second = await redeem(client, "SUMO-T1", device_id="dev-a")
    assert second.status_code == 201
    assert first.json()["token"]["license_id"] == second.json()["token"]["license_id"]


async def test_device_limit_reached(client: AsyncClient):
    # T1 allows exactly one device
    assert (await redeem(client, "SUMO-T1", device_id="dev-a")).status_code == 201
    r = await redeem(client, "SUMO-T1", device_id="dev-b")
    assert r.status_code == 409
    body = r.json()
    assert body["error"] == "device_limit_reached"
    assert "Deactivate a device" in body["message"]


async def test_device_transfer_after_deactivation(client: AsyncClient):
    assert (await redeem(client, "SUMO-T1", device_id="dev-a")).status_code == 201
    token = (await redeem(client, "SUMO-T1", device_id="dev-a")).json()["token"]
    r = await client.post(
        "/v1/licenses/devices/deactivate",
        json={"device_id": "dev-a"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 200
    # seat freed — a different device can now activate
    r = await redeem(client, "SUMO-T1", device_id="dev-b")
    assert r.status_code == 201


async def test_device_listing_requires_valid_bearer(client: AsyncClient):
    assert (await client.get("/v1/licenses/devices")).status_code == 401
    assert (await client.get("/v1/licenses/devices", headers={"Authorization": "Bearer garbage"})).status_code == 401


async def test_device_listing_shows_current(client: AsyncClient):
    assert (await redeem(client, "SUMO-T2", device_id="dev-a", device_name="MacBook")).status_code == 201
    token = (await redeem(client, "SUMO-T2", device_id="dev-a", device_name="MacBook")).json()["token"]
    r = await client.get("/v1/licenses/devices", headers={"Authorization": bearer(token), "X-Device-Id": "dev-a"})
    assert r.status_code == 200
    body = r.json()
    assert body["device_limit"] == 2
    assert len(body["devices"]) == 1
    assert body["devices"][0]["device_name"] == "MacBook"
    assert body["devices"][0]["current"] is True


async def test_tampered_bearer_is_rejected(client: AsyncClient):
    token = (await redeem(client, "SUMO-T2")).json()["token"]
    token["tier"] = 4  # escalate
    r = await client.get("/v1/licenses/devices", headers={"Authorization": bearer(token), "X-Device-Id": "dev-a"})
    assert r.status_code == 401


# ------------------------------ verification --------------------------


async def test_verify_valid_token(client: AsyncClient):
    token = (await redeem(client, "SUMO-T4")).json()["token"]
    r = await client.post("/v1/licenses/verify", json={"token": token})
    assert r.status_code == 200
    assert r.json()["valid"] is True


async def test_verify_tampered_token(client: AsyncClient):
    token = (await redeem(client, "SUMO-T2")).json()["token"]
    token["tier"] = 4
    r = await client.post("/v1/licenses/verify", json={"token": token})
    assert r.status_code == 200
    body = r.json()
    assert body["valid"] is False
    assert "signature" in body["reason"]


async def test_verify_rejects_foreign_product(client: AsyncClient):
    token = (await redeem(client, "SUMO-T2")).json()["token"]
    token["product"] = "not-prepflow"
    r = await client.post("/v1/licenses/verify", json={"token": token})
    assert r.json()["valid"] is False


# ------------------------------ subscriptions -------------------------


async def _redeemed(client: AsyncClient, code: str = "SUMO-T2") -> tuple[str, str]:
    """(account_ref, Authorization header) for a freshly redeemed license."""
    from tests.conftest import bearer, redeem_token

    token = await redeem_token(client, code=code)
    return token["license_id"], bearer(token)


async def test_subscription_lifecycle(client: AsyncClient):
    # subscriptions now live under license ids, authenticated by the
    # owning entitlement token (the route requires BOTH)
    account, auth = await _redeemed(client)
    r = await client.post("/v1/subscriptions", json={"account_ref": account}, headers={"Authorization": auth})
    assert r.status_code == 201
    assert r.json()["status"] == "active"
    assert r.json()["expires_at"]

    r = await client.get(f"/v1/subscriptions/{account}", headers={"Authorization": auth})
    assert r.json()["allowed"] is True

    r = await client.post(
        "/v1/subscriptions/cancel", json={"account_ref": account}, headers={"Authorization": auth}
    )
    assert r.json()["status"] == "cancelled"

    # cancelled still allows until the period ends
    r = await client.get(f"/v1/subscriptions/{account}", headers={"Authorization": auth})
    assert r.json()["allowed"] is True
    assert r.json()["status"] == "cancelled"


async def test_unknown_subscription_state(client: AsyncClient):
    # a valid token may READ its own (absent) subscription: "none"
    account, auth = await _redeemed(client, code="SUMO-T1")
    r = await client.get(f"/v1/subscriptions/{account}", headers={"Authorization": auth})
    assert r.status_code == 200
    assert r.json()["status"] == "none"
    assert r.json()["allowed"] is False
    # without a token the state is not readable at all
    r = await client.get(f"/v1/subscriptions/{account}")
    assert r.status_code == 401


async def test_resubscribe_after_cancel(client: AsyncClient):
    account, auth = await _redeemed(client)
    await client.post("/v1/subscriptions", json={"account_ref": account}, headers={"Authorization": auth})
    await client.post(
        "/v1/subscriptions/cancel", json={"account_ref": account}, headers={"Authorization": auth}
    )
    r = await client.post("/v1/subscriptions", json={"account_ref": account}, headers={"Authorization": auth})
    assert r.status_code == 201
    assert r.json()["status"] == "active"
    assert r.json()["cancelled_at"] is None


# ------------------------------ admin ---------------------------------


async def test_admin_requires_token(client: AsyncClient):
    r = await client.post("/v1/admin/codes", json={"tier": 1})
    assert r.status_code == 401


async def test_admin_creates_and_redeems_fresh_code(client: AsyncClient):
    r = await client.post(
        "/v1/admin/codes", json={"tier": 2}, headers={"X-Admin-Token": "test-admin-token"}
    )
    assert r.status_code == 201
    code = r.json()["code"]
    assert code.startswith("PF-")

    r = await redeem(client, code, device_id="dev-new")
    assert r.status_code == 201
    assert r.json()["token"]["tier"] == 2


# ------------------------------ golden vector -------------------------


async def test_golden_vector_matches_rust_client():
    """The same vector pinned by the Rust crate's
    `golden_vector_from_python_service` test: seed [7u8;32], license
    pf-golden, tier 2. The canonical bytes and the signature must be
    identical across both implementations."""
    payload = {
        "product": "prepflow",
        "license_id": "pf-golden",
        "tier": 2,
        "device_limit": 2,
        "lifetime_entitlements": LIFETIME_ENTITLEMENTS,
        "subscription_entitlements": SUBSCRIPTION_ENTITLEMENTS,
        "issued_at": "2026-12-22T00:00:00Z",
    }
    expected_canonical = (
        '{"product":"prepflow","license_id":"pf-golden","tier":2,"device_limit":2,'
        '"lifetime_entitlements":["offline_transcription","system_wide_dictation","basic_cleanup",'
        '"custom_vocabulary","transcription_history","model_management"],'
        '"subscription_entitlements":["ai_grammar","ai_rewriting","professional_tone",'
        '"advanced_conciseness","custom_ai_instructions","advanced_formatting"],'
        '"issued_at":"2026-12-22T00:00:00Z"}'
    )
    assert canonical_bytes(payload).decode() == expected_canonical

    sig = bytes(signing_key_of(bytes([7] * 32)).sign(canonical_bytes(payload)).signature)
    sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode()
    assert sig_b64 == "n3t_m7uV6pTK-YjRcTcNOeX1LAJvPNwcRetZu0gos3uKailvPSe6lUfiUZ_b1vzRnGzOKJros4MvWmtBmZTwDw"
