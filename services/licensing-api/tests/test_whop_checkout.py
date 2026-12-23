"""Whop checkout endpoint tests.

The Whop REST API is replaced by an httpx MockTransport that records
requests and replays configurable responses — real request shapes
(Bearer auth, Api-Version-Date, Idempotency-Key, JSON body with
metadata.license_id), and the full error matrix (malformed responses,
provider errors, missing purchase_url). Ownership and entitlement
authentication are enforced exactly like every subscription route.
"""

from __future__ import annotations

import json

import httpx
import pytest

from tests.test_whop_webhooks import bearer, redeem_token


class MockWhopCheckoutAPI:
    """Records checkout requests; serves a canned response."""

    def __init__(self, response: httpx.Response):
        self.response = response
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self.response


def _wire(monkeypatch, api: MockWhopCheckoutAPI):
    import app.main as main_mod
    from app.whop import WhopClient

    monkeypatch.setattr(
        main_mod,
        "_whop_client",
        lambda: WhopClient(
            api_key="whop_test_api_key",
            api_base="https://sandbox-api.whop.com/api/v1",
            api_version_date="2026-12-23",
            transport=httpx.MockTransport(api.handler),
        ),
    )


def _ok_response() -> httpx.Response:
    return httpx.Response(
        200,
        json={
            "id": "ch_test_1",
            "object": "checkout_configuration",
            "purchase_url": "https://sandbox.whop.com/checkout/ch_test_1",
            "metadata": {"license_id": "PLACEHOLDER"},
            "status": "complete",
        },
    )


@pytest.mark.asyncio
async def test_checkout_monthly_returns_purchase_url(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-1")
    ref = token["license_id"]
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": ref, "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["purchase_url"].startswith("https://")
    assert body["plan"] == "ai_starter_monthly" and body["checkout_id"] == "ch_test_1"
    # the request the service actually sent to Whop
    req = api.requests[0]
    assert req.url.path.endswith("/checkout_configurations")
    sent = json.loads(req.content)
    assert sent["variant_id"] == "plan_test_monthly"
    assert sent["account_id"] == "biz_testacct"
    assert sent["metadata"] == {"license_id": ref, "plan_key": "ai_starter_monthly"}
    # server-side auth + pinned version, never echoed to the client
    assert req.headers["authorization"] == "Bearer whop_test_api_key"
    assert req.headers["api-version-date"] == "2026-12-23"
    assert "whop_test_api_key" not in r.text


@pytest.mark.asyncio
async def test_checkout_yearly_uses_yearly_variant(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-2")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "ai_starter_yearly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 201
    sent = json.loads(api.requests[0].content)
    assert sent["variant_id"] == "plan_test_yearly"


@pytest.mark.asyncio
async def test_checkout_idempotency_key_sent(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-3")
    await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    key = api.requests[0].headers.get("idempotency-key", "")
    assert key.startswith(f"pfco-{token['license_id']}-ai_starter_monthly")


@pytest.mark.asyncio
async def test_checkout_invalid_variant_rejected(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-4")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "ai_nonexistent_weekly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 400 and r.json()["error"] == "invalid_plan"
    assert api.requests == []  # never called the provider


@pytest.mark.asyncio
async def test_checkout_rejects_lifetime_plan(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-lt")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "lifetime_plus"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 400 and r.json()["error"] == "invalid_plan"
    assert api.requests == []


@pytest.mark.asyncio
@pytest.mark.parametrize("plan_key,variant_id", [
    ("ai_pro_monthly", "plan_test_pro_monthly"),
    ("ai_pro_yearly", "plan_test_pro_yearly"),
    ("ai_unlimited_monthly", "plan_test_max_monthly"),
    ("ai_unlimited_yearly", "plan_test_max_yearly"),
    ("ai_starter_yearly", "plan_test_yearly"),
])
async def test_checkout_all_six_ai_plans(client, monkeypatch, plan_key, variant_id):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id=f"co-{plan_key}")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": plan_key},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 201, r.text
    sent = json.loads(api.requests[0].content)
    assert sent["variant_id"] == variant_id
    assert sent["metadata"]["plan_key"] == plan_key


@pytest.mark.asyncio
async def test_checkout_legacy_variant_aliases(client, monkeypatch):
    """monthly/yearly keep working as essential aliases (rollout safety)."""
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-alias")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "monthly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 201
    assert json.loads(api.requests[0].content)["variant_id"] == "plan_test_monthly"


@pytest.mark.asyncio
async def test_plans_endpoint_lists_catalog_without_ids(client):
    r = await client.get("/v1/plans")
    assert r.status_code == 200
    plans = r.json()
    assert len(plans) == 10
    kinds = [p["kind"] for p in plans]
    assert kinds.count("lifetime") == 4 and kinds.count("ai_premium") == 6
    # server-side Whop plan ids must never be exposed
    assert all("plan_test" not in json.dumps(p) for p in plans)
    lt = next(p for p in plans if p["key"] == "lifetime_ultimate")
    assert lt["device_limit"] == 5 and lt["tier"] == 4


@pytest.mark.asyncio
async def test_checkout_requires_ownership(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-5")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": "pf-someone-elses", "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 403
    assert api.requests == []


@pytest.mark.asyncio
async def test_checkout_requires_entitlement_auth(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": "pf-any", "plan": "ai_starter_monthly"},
    )
    assert r.status_code == 401


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "provider_response",
    [
        httpx.Response(500, json={"error": "boom"}),
        httpx.Response(402, json={"error": {"code": "variant_inactive"}}),
        httpx.Response(200, json={"id": "ch_x", "purchase_url": "not-a-url"}),
        httpx.Response(200, json={"id": "ch_x"}),  # missing purchase_url
        httpx.Response(200, content=b"<html>oops</html>"),  # non-JSON
        httpx.Response(200, json=["not", "an", "object"]),
        httpx.Response(200, json={"id": 123, "purchase_url": "https://x"}),
    ],
)
async def test_checkout_malformed_or_failed_provider_responses(client, monkeypatch, provider_response):
    api = MockWhopCheckoutAPI(provider_response)
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-6")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 502, (provider_response.status_code, r.text)
    assert r.json()["error"] == "whop_api_error"
    assert "whop_test_api_key" not in r.text  # sanitized


@pytest.mark.asyncio
async def test_checkout_unreachable_provider(client, monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route to host")

    import app.main as main_mod
    from app.whop import WhopClient

    monkeypatch.setattr(
        main_mod,
        "_whop_client",
        lambda: WhopClient(
            api_key="whop_test_api_key",
            api_base="https://sandbox-api.whop.com/api/v1",
            api_version_date="2026-12-23",
            transport=httpx.MockTransport(handler),
        ),
    )
    token = await redeem_token(client, code="SUMO-T1", device_id="co-7")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 502 and r.json()["error"] == "whop_api_error"


@pytest.mark.asyncio
async def test_checkout_not_configured(client, monkeypatch):
    import app.main as main_mod

    monkeypatch.setattr(main_mod._settings, "whop_api_key", "")
    token = await redeem_token(client, code="SUMO-T1", device_id="co-8")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": token["license_id"], "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 503 and r.json()["error"] == "whop_not_configured"


@pytest.mark.asyncio
async def test_checkout_with_redirect_url_forwarded(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-9")
    r = await client.post(
        "/v1/subscriptions/checkout",
        json={
            "account_ref": token["license_id"],
            "plan": "ai_starter_monthly",
            "redirect_url": "https://prepflow.app/welcome",
        },
        headers={"Authorization": bearer(token)},
    )
    assert r.status_code == 201
    sent = json.loads(api.requests[0].content)
    assert sent["redirect_url"] == "https://prepflow.app/welcome"


@pytest.mark.asyncio
async def test_checkout_never_grants_access_by_itself(client, monkeypatch):
    """The checkout redirect alone changes NO entitlement state — access
    starts only with the membership webhook."""
    api = MockWhopCheckoutAPI(_ok_response())
    _wire(monkeypatch, api)
    token = await redeem_token(client, code="SUMO-T1", device_id="co-10")
    ref = token["license_id"]
    await client.post(
        "/v1/subscriptions/checkout",
        json={"account_ref": ref, "plan": "ai_starter_monthly"},
        headers={"Authorization": bearer(token)},
    )
    state = await client.get(f"/v1/subscriptions/{ref}", headers={"Authorization": bearer(token)})
    assert state.json()["status"] == "none" and state.json()["allowed"] is False
