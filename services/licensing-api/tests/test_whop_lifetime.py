"""Whop ten-plan catalog + one-time payment fulfillment tests.

P0 corrections covered here:

- Lifetime purchases are fulfilled ONLY by verified ``payment.succeeded``
  events (Whop's one-time flow) — the payment object's variant id is
  matched against the server catalog, the license is the pending one
  provisioned at checkout, the payment status must not contradict
  success, and a plan/license mismatch never activates. A membership
  event for a lifetime plan does NOT fulfill anything.
- Refunds (``refund.created``/``refund.updated``): succeeded revokes
  (lifetime + AI); failed/canceled restores ONLY on authoritative
  payment retrieval; pending records only.
- Disputes (``dispute.created``/``dispute.updated``): open states
  revoke; won restores (after payment confirmation); lost revokes
  permanently; unknown statuses record only.
- The account guard: events for another biz_ account change nothing.
- Catalog: the ten standardized plan keys, env resolution, catalog
  device limits 1/2/3/5, checkout + redemption flows, AI premium
  levels, payment records, duplicate delivery, lifetime/AI separation.
"""

from __future__ import annotations

import json

import httpx
import pytest

from tests.test_whop_webhooks import (
    WHOP_SECRET,
    _MockWhopAPI,
    bearer,
    db_session,
    iso_in,
    membership_obj,
    payment_obj,
    post_whop,
    redeem_token,
    whop_event,
)


# The lifetime-checkout endpoint throttles in-process; the suite buys
# dozens of licenses, so reset the limiter between tests.
@pytest.fixture(autouse=True)
def _reset_lifetime_rate():
    import app.main as main_mod

    main_mod._LIFETIME_RATE = {"window_start": 0.0, "counts": {}}
    yield


# ---------------------------------------------------------------- catalog


def test_catalog_has_ten_standardized_plans():
    from app.whop_plans import CATALOG

    assert len(CATALOG) == 10
    assert sorted(CATALOG) == [
        "ai_pro_monthly", "ai_pro_yearly", "ai_starter_monthly",
        "ai_starter_yearly", "ai_unlimited_monthly", "ai_unlimited_yearly",
        "lifetime_plus", "lifetime_pro", "lifetime_starter", "lifetime_ultimate",
    ]


def test_catalog_lifetime_limits_match_tiers():
    from app.whop_plans import CATALOG

    limits = {p.key: p.device_limit for p in CATALOG.values() if p.kind == "lifetime"}
    assert limits == {
        "lifetime_starter": 1, "lifetime_plus": 2,
        "lifetime_pro": 3, "lifetime_ultimate": 5,
    }


def test_plan_for_env_resolves_configured_ids_only():
    from app.whop_plans import plan_for_env

    assert plan_for_env("plan_test_lt4").key == "lifetime_ultimate"
    assert plan_for_env("plan_test_max_monthly").key == "ai_unlimited_monthly"
    assert plan_for_env("plan_artisanal_monthly") is None
    assert plan_for_env("") is None


# ------------------------------------------------------- lifetime checkout


class MockWhopCheckoutAPI:
    def __init__(self, response: httpx.Response):
        self.response = response
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self.response


def _wire_checkout(monkeypatch, api):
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


def _ok_checkout() -> httpx.Response:
    return httpx.Response(200, json={"id": "ch_lt_1", "purchase_url": "https://sandbox.whop.com/checkout/ch_lt_1"})


# a realistic Whop payment object for a one-time purchase
def lifetime_payment(payment_id, license_id, variant_id, membership_id, status="paid", **extra):
    obj = payment_obj(
        payment_id=payment_id, membership_id=membership_id,
        status=status, license_id=license_id,
    )
    obj["variant_id"] = variant_id
    obj["billing_reason"] = "a one-time purchase"
    obj["account_id"] = "biz_testacct"
    obj.update(extra)
    return obj


@pytest.mark.asyncio
async def test_lifetime_checkout_creates_pending_license(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_pro"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["plan"] == "lifetime_pro"
    license_id, license_code = body["license_id"], body["license_code"]
    sent = json.loads(api.requests[0].content)
    assert sent["variant_id"] == "plan_test_lt3"
    assert sent["metadata"] == {"license_id": license_id, "plan_key": "lifetime_pro", "kind": "lifetime"}
    async with db_session() as session:
        from app.models import License

        lic = await session.get(License, license_id)
        assert lic is not None
        assert lic.paid is False and lic.source == "whop"
        assert lic.plan_key == "lifetime_pro" and lic.code == license_code


@pytest.mark.asyncio
async def test_unpaid_license_redemption_is_rejected(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_starter"})
    code = r.json()["license_code"]
    rr = await client.post(
        "/v1/licenses/redeem", json={"code": code, "device_id": "d-lt", "device_name": "t"}
    )
    assert rr.status_code == 402
    assert rr.json()["error"] == "payment_pending"


@pytest.mark.asyncio
async def test_lifetime_checkout_rejects_ai_plans(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "ai_pro_monthly"})
    assert r.status_code == 400 and r.json()["error"] == "invalid_plan"
    assert api.requests == []


@pytest.mark.asyncio
async def test_lifetime_checkout_rate_limited(client, monkeypatch):
    import app.main as main_mod

    monkeypatch.setattr(main_mod, "_lifetime_rate_ok", lambda ip: False)
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_starter"})
    assert r.status_code == 429
    assert api.requests == []


# ------------------------------------- one-time payment fulfillment (P0)


async def _purchase(client, monkeypatch, plan_key, variant_id):
    """Checkout + the verified payment.succeeded that fulfills it."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": plan_key})
    license_id, license_code = r.json()["license_id"], r.json()["license_code"]
    obj = lifetime_payment(
        f"pay_{plan_key}", license_id, variant_id, membership_id=f"mem_lt_{plan_key}"
    )
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    return license_id, license_code, ev


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "plan_key,variant_id,tier,device_limit",
    [
        ("lifetime_starter", "plan_test_lt1", 1, 1),
        ("lifetime_plus", "plan_test_lt2", 2, 2),
        ("lifetime_pro", "plan_test_lt3", 3, 3),
        ("lifetime_ultimate", "plan_test_lt4", 4, 5),
    ],
)
async def test_payment_succeeded_fulfills_lifetime_purchase(
    client, monkeypatch, plan_key, variant_id, tier, device_limit
):
    license_id, license_code, ev = await _purchase(client, monkeypatch, plan_key, variant_id)
    assert ev.status_code == 200 and ev.json()["applied"] is True

    async with db_session() as session:
        from app.models import License, WhopPayment

        lic = await session.get(License, license_id)
        assert lic.paid is True
        assert lic.tier == tier and lic.device_limit == device_limit
        assert lic.plan_key == plan_key
        row = await session.get(WhopPayment, f"pay_{plan_key}")
        assert row is not None and row.license_id == license_id

    rr = await client.post(
        "/v1/licenses/redeem",
        json={"code": license_code, "device_id": "d-lt-1", "device_name": "t"},
    )
    assert rr.status_code == 201, rr.text
    token = rr.json()["token"]
    assert token["tier"] == tier and token["device_limit"] == device_limit


@pytest.mark.asyncio
async def test_membership_event_does_not_fulfill_lifetime(client, monkeypatch):
    """Whop's one-time flow: membership events are NOT the fulfillment
    signal. A membership.activated for a lifetime plan records the
    association only — the license stays unpaid until payment.succeeded."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_plus"})
    license_id = r.json()["license_id"]
    ev = await post_whop(
        client,
        whop_event(
            "membership.activated",
            membership_obj(
                status="completed", membership_id="mem_lt_assoc",
                license_id=license_id, variant_id="plan_test_lt2",
            ),
        ),
    )
    assert ev.json()["applied"] is False  # association only
    async with db_session() as session:
        from app.models import License, WhopMembership

        lic = await session.get(License, license_id)
        assert lic.paid is False  # NOT fulfilled by the membership event
        mapping = (
            await session.execute(
                __import__("sqlalchemy").select(WhopMembership).where(
                    WhopMembership.membership_id == "mem_lt_assoc"
                )
            )
        ).scalar_one_or_none()
        assert mapping is not None and mapping.license_id == license_id

    # the payment event (with NO license metadata — resolved through the
    # association the membership event recorded) now fulfills it
    obj = lifetime_payment("pay_assoc", None, "plan_test_lt2", "mem_lt_assoc")
    ev2 = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev2.json()["applied"] is True
    async with db_session() as session:
        from app.models import License

        assert (await session.get(License, license_id)).paid is True


@pytest.mark.asyncio
async def test_payment_with_contradictory_status_never_fulfills(client, monkeypatch):
    """Event says succeeded, object status says the money did not land —
    the contradiction is never an activation."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_ultimate"})
    license_id = r.json()["license_id"]
    obj = lifetime_payment(
        "pay_contra", license_id, "plan_test_lt4", "mem_lt_contra", status="open"
    )
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import License

        assert (await session.get(License, license_id)).paid is False


@pytest.mark.asyncio
async def test_plan_license_mismatch_never_fulfills(client, monkeypatch):
    """The pending license was provisioned for lifetime_starter, but the
    payment purchased lifetime_ultimate: the association and the
    purchase disagree — never activate (never guess an entitlement)."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_starter"})
    license_id = r.json()["license_id"]
    obj = lifetime_payment("pay_mismatch", license_id, "plan_test_lt4", "mem_lt_mis")
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import License

        lic = await session.get(License, license_id)
        assert lic.paid is False and lic.plan_key == "lifetime_starter"


@pytest.mark.asyncio
async def test_foreign_plan_payment_never_fulfills(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_plus"})
    license_id = r.json()["license_id"]
    obj = lifetime_payment("pay_foreign", license_id, "plan_somebody_elses", "mem_lt_f")
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import License

        assert (await session.get(License, license_id)).paid is False


@pytest.mark.asyncio
async def test_spoofed_metadata_cannot_choose_the_tier(client, monkeypatch):
    """The buyer's metadata claims the ultimate plan; the PURCHASE (the
    variant the payment carries) is the starter plan: the catalog wins."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_starter"})
    license_id = r.json()["license_id"]
    obj = lifetime_payment("pay_spoof", license_id, "plan_test_lt1", "mem_lt_spoof")
    obj["metadata"]["plan_key"] = "lifetime_ultimate"  # client-controlled lie
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json()["applied"] is True
    async with db_session() as session:
        from app.models import License

        lic = await session.get(License, license_id)
        assert lic.tier == 1 and lic.device_limit == 1 and lic.plan_key == "lifetime_starter"


@pytest.mark.asyncio
async def test_lifetime_device_limit_enforced_after_activation(client, monkeypatch):
    license_id, license_code, _ = await _purchase(
        client, monkeypatch, "lifetime_starter", "plan_test_lt1"
    )
    first = await client.post(
        "/v1/licenses/redeem", json={"code": license_code, "device_id": "dA", "device_name": "A"}
    )
    assert first.status_code == 201
    second = await client.post(
        "/v1/licenses/redeem", json={"code": license_code, "device_id": "dB", "device_name": "B"}
    )
    assert second.status_code == 409
    assert second.json()["error"] == "device_limit_reached"


@pytest.mark.asyncio
async def test_account_guard_blocks_foreign_account_events(client, monkeypatch):
    """A payment event whose account_id is not this deployment's
    biz_ account is ledgered with zero state change."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_plus"})
    license_id = r.json()["license_id"]
    obj = lifetime_payment("pay_acct", license_id, "plan_test_lt2", "mem_lt_acct")
    obj["account_id"] = "biz_someone_else"
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json().get("foreign_account") is True and ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import License

        assert (await session.get(License, license_id)).paid is False


# --------------------------------------------------------- refund lifecycle


async def _buy_and_fulfill(client, monkeypatch, plan_key="lifetime_pro", variant="plan_test_lt3"):
    license_id, license_code, _ = await _purchase(client, monkeypatch, plan_key, variant)
    return license_id, license_code


def refund_event(refund_id, payment_id, status, amount="79.00"):
    return whop_event(
        "refund.created",
        {
            "id": refund_id,
            "payment_id": payment_id,
            "status": status,
            "account_id": "biz_testacct",
            "amount": {"amount": amount, "currency": "usd"},
            "reason": "requested_by_customer",
        },
    )


@pytest.mark.asyncio
async def test_succeeded_refund_revokes_lifetime(client, monkeypatch):
    license_id, license_code = await _buy_and_fulfill(client, monkeypatch)
    ev = await post_whop(
        client, refund_event("rf_rev_1", "pay_lifetime_pro", "succeeded")
    )
    assert ev.json()["applied"] is True
    async with db_session() as session:
        from app.models import License, WhopPayment, WhopRefund

        assert (await session.get(License, license_id)).paid is False
        assert (await session.get(WhopPayment, "pay_lifetime_pro")).refunded is True
        row = await session.get(WhopRefund, "rf_rev_1")
        assert row is not None and row.status == "succeeded" and row.license_id == license_id
    red = await client.post(
        "/v1/licenses/redeem", json={"code": license_code, "device_id": "dX", "device_name": "t"}
    )
    assert red.status_code == 402


@pytest.mark.asyncio
async def test_pending_refund_records_only(client, monkeypatch):
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    ev = await post_whop(client, refund_event("rf_pend_1", "pay_lifetime_pro", "pending"))
    assert ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import License, WhopRefund

        assert (await session.get(License, license_id)).paid is True
        assert (await session.get(WhopRefund, "rf_pend_1")).status == "pending"


@pytest.mark.asyncio
async def test_failed_refund_restores_only_with_authoritative_retrieval(client, monkeypatch):
    """Refund failed → the entitlement MAY come back, but only when the
    authoritative payment confirms it is not refunded. With a mock
    provider answering 'not refunded', access is restored."""
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    await post_whop(client, refund_event("rf_rest_1", "pay_lifetime_pro", "succeeded"))
    assert (await _license_paid(license_id)) is False

    class RestoreAPI:
        def handler(self, request: httpx.Request) -> httpx.Response:
            assert request.method == "GET"
            assert request.url.path == "/api/v1/payments/pay_lifetime_pro"
            return httpx.Response(
                200,
                json={
                    "id": "pay_lifetime_pro", "status": "paid",
                    "refunded_at": None, "auto_refunded": False,
                    "refunded_amount": {"amount": "0.00", "currency": "usd"},
                },
            )

    _wire_checkout(monkeypatch, RestoreAPI())
    ev = await post_whop(
        client,
        whop_event(
            "refund.updated",
            {
                "id": "rf_rest_1", "payment_id": "pay_lifetime_pro",
                "status": "failed", "account_id": "biz_testacct",
                "failure_reason": "bank_declined",
            },
        ),
    )
    assert ev.json()["applied"] is True
    assert (await _license_paid(license_id)) is True


@pytest.mark.asyncio
async def test_failed_refund_without_retrieval_stays_revoked(client, monkeypatch):
    """No provider client that can answer → fail closed: the revoked
    state stands until an authoritative answer exists."""
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    await post_whop(client, refund_event("rf_nc_1", "pay_lifetime_pro", "succeeded"))

    import app.main as main_mod

    monkeypatch.setattr(main_mod, "_whop_client", lambda: None)
    ev = await post_whop(
        client,
        whop_event(
            "refund.updated",
            {"id": "rf_nc_1", "payment_id": "pay_lifetime_pro", "status": "canceled",
             "account_id": "biz_testacct"},
        ),
    )
    assert ev.json()["applied"] is False
    assert (await _license_paid(license_id)) is False


@pytest.mark.asyncio
async def test_failed_refund_does_not_restore_when_payment_still_refunded(client, monkeypatch):
    """A failed refund next to a SUCCEEDED refund on the same payment:
    the authoritative payment still shows refunded — no restore."""
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    await post_whop(client, refund_event("rf_a", "pay_lifetime_pro", "succeeded"))
    await post_whop(client, refund_event("rf_b", "pay_lifetime_pro", "succeeded"))

    class StillRefundedAPI:
        def handler(self, request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={
                    "id": "pay_lifetime_pro", "status": "paid",
                    "refunded_at": iso_in(0), "auto_refunded": False,
                },
            )

    _wire_checkout(monkeypatch, StillRefundedAPI())
    ev = await post_whop(
        client,
        whop_event(
            "refund.updated",
            {"id": "rf_a", "payment_id": "pay_lifetime_pro", "status": "failed",
             "account_id": "biz_testacct"},
        ),
    )
    assert ev.json()["applied"] is False
    assert (await _license_paid(license_id)) is False


async def _license_paid(license_id: str) -> bool:
    async with db_session() as session:
        from app.models import License

        return (await session.get(License, license_id)).paid


# -------------------------------------------------------- dispute lifecycle


def dispute_event(dispute_id, payment_id, status, reason="fraudulent"):
    return whop_event(
        "dispute.created",
        {
            "id": dispute_id,
            "status": status,
            "payment": {"id": payment_id},
            "account_id": "biz_testacct",
            "variant_id": "plan_test_lt3",
            "reason": reason,
        },
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["needs_response", "under_review", "generating_response"])
async def test_open_dispute_revokes_lifetime(client, monkeypatch, status):
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    ev = await post_whop(client, dispute_event("dspt_o_1", "pay_lifetime_pro", status))
    assert ev.json()["applied"] is True
    assert (await _license_paid(license_id)) is False
    async with db_session() as session:
        from app.models import WhopDispute

        row = await session.get(WhopDispute, "dspt_o_1")
        assert row.status == status and row.license_id == license_id


@pytest.mark.asyncio
async def test_dispute_won_restores_with_authoritative_payment(client, monkeypatch):
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    await post_whop(client, dispute_event("dspt_w_1", "pay_lifetime_pro", "needs_response"))
    assert (await _license_paid(license_id)) is False

    class NotRefundedAPI:
        def handler(self, request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                json={"id": "pay_lifetime_pro", "status": "paid", "refunded_at": None},
            )

    _wire_checkout(monkeypatch, NotRefundedAPI())
    ev = await post_whop(
        client,
        whop_event(
            "dispute.updated",
            {"id": "dspt_w_1", "status": "won", "payment": {"id": "pay_lifetime_pro"},
             "account_id": "biz_testacct", "variant_id": "plan_test_lt3", "reason": "fraudulent"},
        ),
    )
    assert ev.json()["applied"] is True
    assert (await _license_paid(license_id)) is True


@pytest.mark.asyncio
async def test_dispute_lost_revokes_permanently(client, monkeypatch):
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    ev = await post_whop(client, dispute_event("dspt_l_1", "pay_lifetime_pro", "lost"))
    assert ev.json()["applied"] is True
    assert (await _license_paid(license_id)) is False
    async with db_session() as session:
        from app.models import WhopPayment

        assert (await session.get(WhopPayment, "pay_lifetime_pro")).refunded is True


@pytest.mark.asyncio
async def test_unknown_dispute_status_records_only(client, monkeypatch):
    license_id, _ = await _buy_and_fulfill(client, monkeypatch)
    ev = await post_whop(client, dispute_event("dspt_u_1", "pay_lifetime_pro", "teleported"))
    assert ev.status_code == 200 and ev.json()["applied"] is False
    assert (await _license_paid(license_id)) is True


@pytest.mark.asyncio
async def test_refund_and_dispute_handle_ai_subscriptions(client):
    """AI subscriptions get the same refund/dispute treatment: a
    succeeded refund revokes the subscription (lifetime core stays)."""
    token = await redeem_token(client, code="SUMO-T1", device_id="co-rd")
    ref = token["license_id"]
    await post_whop(
        client,
        whop_event(
            "membership.activated",
            membership_obj(license_id=ref, membership_id="mem_ai_rd"),
        ),
    )
    await post_whop(
        client,
        whop_event(
            "payment.succeeded",
            payment_obj(payment_id="pay_ai_rd", membership_id="mem_ai_rd", license_id=ref),
        ),
    )
    # a succeeded refund for the AI payment revokes the subscription
    ev = await post_whop(client, refund_event("rf_ai_1", "pay_ai_rd", "succeeded"))
    assert ev.json()["applied"] is True
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.status == "expired" and sub.cancelled_at is not None
    state = await client.get(f"/v1/subscriptions/{ref}", headers={"Authorization": bearer(token)})
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False


# ------------------------------------- out-of-order refund/dispute guards


@pytest.mark.asyncio
async def test_refund_before_payment_never_fulfills(client, monkeypatch):
    """Out-of-order delivery: the refund lands BEFORE payment.succeeded.
    The refund row is recorded; the later payment event must be blocked
    from fulfilling a purchase whose money is already returned."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_plus"})
    license_id = r.json()["license_id"]
    # refund for the not-yet-delivered payment (payment row absent,
    # license unresolved): the refund itself is recorded
    ev = await post_whop(
        client, refund_event("rf_ooo", "pay_ooo", "succeeded")
    )
    assert ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import WhopRefund

        row = await session.get(WhopRefund, "rf_ooo")
        assert row is not None and row.status == "succeeded" and row.payment_id == "pay_ooo"
    # the payment event now arrives with valid metadata — must NOT fulfill
    obj = lifetime_payment("pay_ooo", license_id, "plan_test_lt2", "mem_lt_ooo")
    ev2 = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev2.json()["applied"] is False
    assert (await _license_paid(license_id)) is False


@pytest.mark.asyncio
async def test_open_dispute_before_payment_never_fulfills(client, monkeypatch):
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_pro"})
    license_id = r.json()["license_id"]
    await post_whop(client, dispute_event("dspt_ooo", "pay_ooo2", "needs_response"))
    obj = lifetime_payment("pay_ooo2", license_id, "plan_test_lt3", "mem_lt_ooo2")
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json()["applied"] is False
    assert (await _license_paid(license_id)) is False


@pytest.mark.asyncio
async def test_pending_refund_does_not_block_fulfillment(client, monkeypatch):
    """A PENDING refund is not a verdict: the purchase still fulfills,
    and a later refund.updated decides it."""
    api = MockWhopCheckoutAPI(_ok_checkout())
    _wire_checkout(monkeypatch, api)
    r = await client.post("/v1/checkout/lifetime", json={"plan": "lifetime_starter"})
    license_id = r.json()["license_id"]
    await post_whop(client, refund_event("rf_pend2", "pay_pend2", "pending"))
    obj = lifetime_payment("pay_pend2", license_id, "plan_test_lt1", "mem_lt_pend2")
    ev = await post_whop(client, whop_event("payment.succeeded", obj))
    assert ev.json()["applied"] is True
    assert (await _license_paid(license_id)) is True


# ------------------------------------ restore consults THE right payment


@pytest.mark.asyncio
async def test_restore_targets_the_refunds_own_payment(client, monkeypatch):
    """A license with BOTH purchases: a lifetime payment (not refunded)
    and an AI payment (refunded). The AI refund fails → the restore
    decision must consult the AI payment (still refunded → no restore),
    never the lifetime payment row (whose clean state would wrongly
    green-light a restore)."""
    license_id, license_code, _ = await _purchase(
        client, monkeypatch, "lifetime_plus", "plan_test_lt2"
    )
    # the AI subscription rides on the SAME license (its account_ref):
    # the license now has two payment rows — the lifetime purchase
    # (pay_lifetime_plus) and the AI payment (pay_dual_ai)
    ref = license_id
    # the AI side: membership + payment + refund on the same license
    await post_whop(
        client,
        whop_event(
            "membership.activated",
            membership_obj(license_id=ref, membership_id="mem_dual_ai"),
        ),
    )
    await post_whop(
        client,
        whop_event(
            "payment.succeeded",
            payment_obj(payment_id="pay_dual_ai", membership_id="mem_dual_ai", license_id=ref),
        ),
    )
    await post_whop(client, refund_event("rf_dual_ai", "pay_dual_ai", "succeeded"))
    async with db_session() as session:
        from app.models import Subscription

        assert (await session.get(Subscription, ref)).status == "expired"
    # the authoritative provider reports THE AI payment still refunded
    class DualAPI:
        def handler(self, request: httpx.Request) -> httpx.Response:
            assert request.url.path == "/api/v1/payments/pay_dual_ai", request.url.path
            return httpx.Response(
                200,
                json={"id": "pay_dual_ai", "status": "paid", "refunded_at": iso_in(0)},
            )

    _wire_checkout(monkeypatch, DualAPI())
    ev = await post_whop(
        client,
        whop_event(
            "refund.updated",
            {"id": "rf_dual_ai", "payment_id": "pay_dual_ai", "status": "failed",
             "account_id": "biz_testacct"},
        ),
    )
    assert ev.json()["applied"] is False  # the AI payment is still refunded
    async with db_session() as session:
        from app.models import License, Subscription

        assert (await session.get(Subscription, ref)).status == "expired"
        # the lifetime purchase on the same license is untouched
        assert (await session.get(License, license_id)).paid is True


# ---------------------------------------- membership account guard (P1)


@pytest.mark.asyncio
async def test_membership_event_account_guard(client):
    """Membership objects carry their account object on real Whop
    payloads: an event for another account changes nothing."""
    token = await redeem_token(client, code="SUMO-T1", device_id="d-acct")
    ref = token["license_id"]
    obj = membership_obj(license_id=ref, membership_id="mem_acct")
    obj["account"] = {"id": "biz_someone_else"}
    ev = await post_whop(client, whop_event("membership.activated", obj))
    assert ev.json().get("foreign_account") is True and ev.json()["applied"] is False
    async with db_session() as session:
        from app.models import Subscription

        assert (await session.get(Subscription, ref)) is None
    # the same event for OUR account applies normally
    obj2 = membership_obj(license_id=ref, membership_id="mem_acct2")
    obj2["account"] = {"id": "biz_testacct"}
    ev2 = await post_whop(client, whop_event("membership.activated", obj2))
    assert ev2.json()["applied"] is True


# ------------------------------------------------------ AI premium records


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "plan_key,plan_env_id,level,interval",
    [
        ("ai_starter_monthly", "plan_test_monthly", "starter", "monthly"),
        ("ai_starter_yearly", "plan_test_yearly", "starter", "yearly"),
        ("ai_pro_monthly", "plan_test_pro_monthly", "pro", "monthly"),
        ("ai_pro_yearly", "plan_test_pro_yearly", "pro", "yearly"),
        ("ai_unlimited_monthly", "plan_test_max_monthly", "unlimited", "monthly"),
        ("ai_unlimited_yearly", "plan_test_max_yearly", "unlimited", "yearly"),
    ],
)
async def test_ai_plans_record_level_and_interval(
    client, plan_key, plan_env_id, level, interval
):
    token = await redeem_token(client, code="SUMO-T1", device_id=f"d-{plan_key}")
    ref = token["license_id"]
    obj = membership_obj(license_id=ref, membership_id=f"mem_{plan_key}", variant_id=plan_env_id)
    obj["user_id"] = "user_buyer_1"
    ev = await post_whop(client, whop_event("membership.activated", obj))
    assert ev.json()["applied"] is True
    async with db_session() as session:
        from app.models import Subscription

        sub = await session.get(Subscription, ref)
        assert sub.premium_level == level and sub.interval == interval
    state = await client.get(f"/v1/subscriptions/{ref}", headers={"Authorization": bearer(token)})
    body = state.json()
    assert body["premium_level"] == level and body["interval"] == interval
    assert body["plan_key"] == plan_key
    assert body["expires_at"] is not None  # the paid-through/renewal date


@pytest.mark.asyncio
async def test_payment_event_creates_payment_record(client):
    token = await redeem_token(client, code="SUMO-T1", device_id="d-payrow")
    ref = token["license_id"]
    await post_whop(
        client,
        whop_event(
            "membership.activated",
            membership_obj(license_id=ref, membership_id="mem_payrow"),
        ),
    )
    ev = whop_event(
        "payment.succeeded",
        payment_obj(license_id=ref, membership_id="mem_payrow", payment_id="pay_row1"),
    )
    ev["data"]["amount"] = {"amount": "12.00", "currency": "usd"}
    r = await post_whop(client, ev)
    assert r.status_code == 200
    async with db_session() as session:
        from app.models import WhopPayment

        row = await session.get(WhopPayment, "pay_row1")
        assert row is not None
        assert row.license_id == ref and row.membership_id == "mem_payrow"
        assert row.amount == "12.00" and row.currency == "usd"
        assert row.status == "paid" and row.refunded is False
    r2 = await post_whop(client, ev)
    assert r2.json()["duplicate"] is True
    async with db_session() as session:
        from sqlalchemy import func, select

        from app.models import WhopPayment

        count = await session.scalar(select(func.count()).select_from(WhopPayment))
        assert count == 1


@pytest.mark.asyncio
async def test_lifetime_independent_of_ai_subscription_state(client, monkeypatch):
    """Lifetime dictation access is untouched by the AI subscription's
    refund-driven expiry — the core separation the product promises."""
    # buy a lifetime license through the payment flow
    license_id, license_code, _ = await _purchase(
        client, monkeypatch, "lifetime_plus", "plan_test_lt2"
    )
    rr = await client.post(
        "/v1/licenses/redeem",
        json={"code": license_code, "device_id": "d-sep", "device_name": "t"},
    )
    token = rr.json()["token"]
    auth = {"Authorization": bearer(token)}
    # the AI subscription for this account expires via refund
    await post_whop(
        client,
        whop_event(
            "membership.activated",
            membership_obj(license_id=license_id, membership_id="mem_sep_ai"),
        ),
    )
    await post_whop(
        client,
        whop_event(
            "payment.succeeded",
            payment_obj(payment_id="pay_sep_ai", membership_id="mem_sep_ai", license_id=license_id),
        ),
    )
    await post_whop(client, refund_event("rf_sep", "pay_sep_ai", "succeeded"))
    state = await client.get(f"/v1/subscriptions/{license_id}", headers=auth)
    assert state.json()["status"] == "expired" and state.json()["allowed"] is False
    # the lifetime license itself is still paid and tier 2
    assert (await _license_paid(license_id)) is True
