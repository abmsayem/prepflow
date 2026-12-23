"""Test fixtures: isolated SQLite database per test, fixed dev signing seed."""

from __future__ import annotations

import asyncio
import base64
import json
import os

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

# Fixed dev settings BEFORE importing the app module.
os.environ["PREPFLOW_DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"
os.environ["PREPFLOW_SIGNING_SEED_HEX"] = "07" * 32
os.environ["PREPFLOW_ADMIN_TOKEN"] = "test-admin-token"
os.environ["PREPFLOW_SEED_DEMO_CODES"] = "true"
os.environ["PREPFLOW_ENABLE_DEMO_ENDPOINTS"] = "true"

# Whop test credentials — the webhook secret must exist BEFORE the app
# is imported (Settings reads env at construction). Tests that need a
# different value monkeypatch the settings object or sign with other keys.
os.environ.setdefault("WHOP_ENV", "sandbox")
os.environ.setdefault("WHOP_WEBHOOK_SECRET", "ws_test_secret_0123456789")
os.environ.setdefault("WHOP_API_KEY", "whop_test_api_key")
os.environ.setdefault("WHOP_ACCOUNT_ID", "biz_testacct")

# the ten catalog plan ids (test values — plan_for_env reads the
# environment, so these must exist before the app is imported). The
# webhook fixtures' default variant is the starter-monthly plan.
os.environ.setdefault("WHOP_PLAN_LIFETIME_STARTER", "plan_test_lt1")
os.environ.setdefault("WHOP_PLAN_LIFETIME_PLUS", "plan_test_lt2")
os.environ.setdefault("WHOP_PLAN_LIFETIME_PRO", "plan_test_lt3")
os.environ.setdefault("WHOP_PLAN_LIFETIME_ULTIMATE", "plan_test_lt4")
os.environ.setdefault("WHOP_PLAN_AI_STARTER_MONTHLY", "plan_test_monthly")
os.environ.setdefault("WHOP_PLAN_AI_STARTER_YEARLY", "plan_test_yearly")
os.environ.setdefault("WHOP_PLAN_AI_PRO_MONTHLY", "plan_test_pro_monthly")
os.environ.setdefault("WHOP_PLAN_AI_PRO_YEARLY", "plan_test_pro_yearly")
os.environ.setdefault("WHOP_PLAN_AI_UNLIMITED_MONTHLY", "plan_test_max_monthly")
os.environ.setdefault("WHOP_PLAN_AI_UNLIMITED_YEARLY", "plan_test_max_yearly")

from app.config import get_settings  # noqa: E402
from app.main import app, db  # noqa: E402


@pytest_asyncio.fixture
async def client():
    """Fresh schema + demo codes for every test (complete isolation)."""
    await db.create_all()
    async with db.session() as session:
        from app.models import License
        from sqlalchemy import select
        from app.entitlements import TIERS
        for code, info in TIERS.items():
            if not await session.scalar(select(License).where(License.code == code)):
                session.add(License(code=code, tier=info["tier"], device_limit=info["device_limit"]))
        await session.commit()
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c
    # wipe all tables between tests
    async with db.engine.begin() as conn:
        from app.models import Base
        await conn.run_sync(Base.metadata.drop_all)


@pytest_asyncio.fixture
async def file_client(tmp_path):
    """A client backed by a FILE-backed SQLite database.

    The in-memory test DB multiplexes every session over ONE shared
    connection, so genuinely concurrent requests never contend on real
    database locks. This fixture swaps in a file database (NullPool: a
    real connection per session), which is what makes the concurrency
    regression tests meaningful: concurrent redeemers block on SQLite's
    write lock, concurrent webhook deliveries race on the ledger's
    primary key.
    """
    import app.main as main_mod
    from app.db import Database

    url = f"sqlite+aiosqlite:///{tmp_path.as_posix()}/concurrency.db"
    real_db = main_mod.db
    file_db = Database(url)
    await file_db.create_all()
    async with file_db.session() as session:
        from app.models import License
        from app.entitlements import TIERS
        for code, info in TIERS.items():
            session.add(License(code=code, tier=info["tier"], device_limit=info["device_limit"]))
        # the Whop webhook fixtures' default license id (see
        # test_whop_webhooks.py::membership_obj)
        session.add(License(id="pf-lwh-1", code="WHOP-TEST-1", tier=1, device_limit=2))
        await session.commit()
    main_mod.db = file_db  # endpoints resolve the module global per call
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as c:
            yield c
    finally:
        main_mod.db = real_db
        await file_db.dispose()


def bearer(token: dict) -> str:
    """Authorization header proving possession of an entitlement token."""
    payload = json.dumps(token, separators=(",", ":")).encode("utf-8")
    return "Bearer " + base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


async def redeem_token(client: AsyncClient, code: str = "SUMO-T2", device_id: str = "dev-test-1") -> dict:
    """Redeems a demo code and returns the issued entitlement token."""
    r = await client.post(
        "/v1/licenses/redeem", json={"code": code, "device_id": device_id, "device_name": "pytest"}
    )
    assert r.status_code == 201, r.text
    return r.json()["token"]


@pytest.fixture(scope="session")
def event_loop():
    loop = asyncio.new_event_loop()
    yield loop
    loop.close()
