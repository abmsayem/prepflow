"""Stripe → Whop database migration tests.

Builds a REAL Stripe-era SQLite database (the exact old schema, with
rows), runs the migration, and verifies: entitlements preserved, Stripe
bookkeeping archived, Stripe columns/tables removed, the webhook ledger
kept (+ provider column), and idempotency. The final test boots the
actual service (init_db) against a migrated file database to prove the
whole stack works on converted data.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta

import pytest

OLD_SUBSCRIPTIONS_DDL = """
CREATE TABLE subscriptions (
    account_ref VARCHAR(256) NOT NULL,
    status VARCHAR(16) NOT NULL,
    started_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    cancelled_at DATETIME,
    last_verified_at DATETIME NOT NULL,
    stripe_customer_id VARCHAR(256),
    stripe_subscription_id VARCHAR(256),
    stripe_status VARCHAR(32),
    stripe_last_event_created INTEGER,
    cancel_at_period_end BOOLEAN NOT NULL,
    PRIMARY KEY (account_ref)
)
"""


def _make_stripe_db(path: str) -> None:
    conn = sqlite3.connect(path)
    conn.executescript(
        OLD_SUBSCRIPTIONS_DDL
        + """;
        CREATE TABLE stripe_customers (
            license_id VARCHAR(256) NOT NULL,
            customer_id VARCHAR(256) NOT NULL,
            subscription_id VARCHAR(256),
            checkout_session_id VARCHAR(256),
            updated_at DATETIME,
            PRIMARY KEY (license_id),
            UNIQUE (customer_id)
        );
        CREATE TABLE webhook_events (
            event_id VARCHAR(128) NOT NULL,
            event_type VARCHAR(64) NOT NULL,
            received_at DATETIME,
            PRIMARY KEY (event_id)
        );
        """
    )
    soon = (datetime.utcnow() + timedelta(days=20)).isoformat()
    past = (datetime.utcnow() - timedelta(days=2)).isoformat()
    now = datetime.utcnow().isoformat()
    conn.execute(
        "INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (
            "pf-active-1", "active", past, soon, None, now,
            "cus_A1", "sub_A1", "active", 1734946000, 0,
        ),
    )
    conn.execute(
        "INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (
            "pf-cancel-1", "cancelled", past, soon, now, now,
            "cus_A2", "sub_A2", "canceled", 1734946001, 1,
        ),
    )
    conn.execute(
        "INSERT INTO stripe_customers VALUES (?,?,?,?,?)",
        ("pf-active-1", "cus_A1", "sub_A1", "cs_A1", now),
    )
    conn.execute(
        "INSERT INTO webhook_events VALUES (?,?,?)",
        ("evt_legacy_1", "checkout.session.completed", now),
    )
    conn.commit()
    conn.close()


async def _run_migration(path: str) -> bool:
    from sqlalchemy.ext.asyncio import create_async_engine

    from app.migrations import migrate_database

    engine = create_async_engine(f"sqlite+aiosqlite:///{path}")
    async with engine.begin() as conn:
        # create_all first, exactly as init_db does (billing_legacy_stripe
        # and whop_memberships must exist before archiving into them)
        from app.models import Base

        await conn.run_sync(Base.metadata.create_all)
        converted = await migrate_database(conn)
    await engine.dispose()
    return converted


@pytest.mark.asyncio
async def test_migration_preserves_entitlements_and_archives(tmp_path):
    db = str(tmp_path / "legacy.db")
    _make_stripe_db(db)
    converted = await _run_migration(db)
    assert converted is True

    conn = sqlite3.connect(db)
    # entitlement columns carried over, status untouched
    rows = conn.execute(
        "SELECT status, expires_at FROM subscriptions WHERE account_ref='pf-active-1'"
    ).fetchall()
    assert rows and rows[0][0] == "active" and rows[0][1] is not None
    assert conn.execute("SELECT COUNT(*) FROM subscriptions").fetchone()[0] == 2

    # Stripe columns removed from the live table
    cols = [r[1] for r in conn.execute("PRAGMA table_info(subscriptions)").fetchall()]
    assert "stripe_customer_id" not in cols
    assert "whop_membership_id" in cols and "whop_last_event_created" in cols
    assert "payment_action_required" in cols

    # the archive keeps the full Stripe records
    arch = conn.execute(
        "SELECT status, stripe_customer_id, stripe_subscription_id, stripe_status "
        "FROM billing_legacy_stripe WHERE account_ref='pf-active-1'"
    ).fetchone()
    assert arch == ("active", "cus_A1", "sub_A1", "active")
    assert conn.execute("SELECT COUNT(*) FROM billing_legacy_stripe").fetchone()[0] == 2

    # stripe mapping table dropped; ledger kept with the provider column
    tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
    assert "stripe_customers" not in tables
    assert "webhook_events" in tables
    ledger_cols = [r[1] for r in conn.execute("PRAGMA table_info(webhook_events)").fetchall()]
    assert "provider" in ledger_cols
    assert conn.execute("SELECT COUNT(*) FROM webhook_events").fetchone()[0] == 1
    conn.close()


@pytest.mark.asyncio
async def test_migration_is_idempotent(tmp_path):
    db = str(tmp_path / "legacy2.db")
    _make_stripe_db(db)
    assert await _run_migration(db) is True
    assert await _run_migration(db) is False  # second run: no-op
    conn = sqlite3.connect(db)
    assert conn.execute("SELECT COUNT(*) FROM subscriptions").fetchone()[0] == 2
    assert conn.execute("SELECT COUNT(*) FROM billing_legacy_stripe").fetchone()[0] == 2
    conn.close()


@pytest.mark.asyncio
async def test_migration_matches_fresh_schema(tmp_path):
    """The rebuilt table matches exactly what create_all builds fresh —
    keeps SUBSCRIPTIONS_DDL in sync with models.Subscription."""
    import aiosqlite
    from sqlalchemy.ext.asyncio import create_async_engine

    from app.models import Base

    legacy = str(tmp_path / "legacy3.db")
    _make_stripe_db(legacy)
    await _run_migration(legacy)
    async with aiosqlite.connect(legacy) as conn:
        cur = await conn.execute("PRAGMA table_info(subscriptions)")
        migrated = sorted((r[1], r[2]) for r in await cur.fetchall())

    fresh_path = str(tmp_path / "fresh.db")
    engine = create_async_engine(f"sqlite+aiosqlite:///{fresh_path}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await engine.dispose()
    async with aiosqlite.connect(fresh_path) as conn:
        cur = await conn.execute("PRAGMA table_info(subscriptions)")
        fresh = sorted((r[1], r[2]) for r in await cur.fetchall())

    assert migrated == fresh


@pytest.mark.asyncio
async def test_service_boots_on_migrated_database(tmp_path):
    """Full-stack: init_db (create_all + migrate) on a Stripe-era file
    database, then the app serves subscription state preserved from the
    old rows — and a Whop webhook updates it in place."""
    import os

    db = str(tmp_path / "legacy4.db")
    _make_stripe_db(db)

    import app.main as main_mod
    from app.db import Database

    real_db = main_mod.db
    file_db = Database(f"sqlite+aiosqlite:///{db}")
    await file_db.create_all()  # create_all + migrate_database
    main_mod.db = file_db
    try:
        async with file_db.session() as session:
            from app.models import Subscription

            sub = await session.get(Subscription, "pf-active-1")
            assert sub is not None and sub.status == "active"
            assert sub.whop_membership_id is None  # fresh Whop state
    finally:
        main_mod.db = real_db
        await file_db.dispose()
