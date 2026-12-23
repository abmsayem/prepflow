"""Stripe → Whop database migration, plus Whop v1 → v2 (plan catalog)
upgrades.

A deployment upgrading from the Stripe integration brings a database
whose `subscriptions` table still carries the Stripe bookkeeping
columns (`stripe_*`) and possibly the `stripe_customers` mapping table.
`migrate_database` converts that schema in place, safely:

1. If `subscriptions` has no Stripe columns nothing structural happens
   — the routine is idempotent and runs on every startup.
2. Every existing subscription row is preserved in the NEW
   `subscriptions` table (account_ref, status, dates — the entitlement
   data: subscribers keep whatever access they had paid for).
3. The full old row, including its Stripe bookkeeping, is archived
   read-only into `billing_legacy_stripe` for auditability.
4. The Stripe columns and the `stripe_customers` mapping table are
   removed from the live schema.
5. The `webhook_events` idempotency ledger is KEPT (ids never collide:
   Stripe `evt_...` vs Whop `msg_...`) and gains a `provider` column.

Databases from the first Whop integration (before the ten-plan catalog)
gain the new columns additively: `licenses.paid/source/plan_key`,
`subscriptions.premium_level/interval/whop_user_id`. Additive ALTERs are
safe on every SQLite version and preserve all rows.

Everything runs inside the caller's transaction (SQLite DDL is
transactional): a failure rolls back and leaves the old schema intact.
"""

from __future__ import annotations

import logging

from sqlalchemy import inspect, text
from sqlalchemy.ext.asyncio import AsyncConnection

logger = logging.getLogger("prepflow.migrations")

# Marker for the old schema: the Stripe bookkeeping column.
STRIPE_COLUMN = "stripe_customer_id"

# DDL for the post-migration `subscriptions` table — mirrors
# models.Subscription exactly (kept in sync by test_migration.py, which
# compares it against the fresh create_all schema).
SUBSCRIPTIONS_DDL = """
CREATE TABLE subscriptions (
    account_ref VARCHAR(256) NOT NULL,
    status VARCHAR(16) NOT NULL,
    started_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    cancelled_at DATETIME,
    last_verified_at DATETIME NOT NULL,
    whop_membership_id VARCHAR(256),
    whop_status VARCHAR(32),
    whop_variant_id VARCHAR(256),
    whop_last_event_created INTEGER NOT NULL,
    whop_membership_updated_at DATETIME,
    last_payment_status VARCHAR(32),
    last_payment_event_at DATETIME,
    payment_action_required BOOLEAN NOT NULL,
    premium_level VARCHAR(16),
    interval VARCHAR(16),
    whop_user_id VARCHAR(256),
    PRIMARY KEY (account_ref)
)
"""

# Additive columns for the plan-catalog upgrade (Whop v1 → v2).
_ADDITIVE_COLUMNS = {
    "licenses": [
        # admin/AppSumo licenses are paid by construction; Whop lifetime
        # purchases flip to 1 only via the verified webhook
        ("paid", "BOOLEAN NOT NULL DEFAULT 1"),
        ("source", "VARCHAR(16) DEFAULT 'admin'"),
        ("plan_key", "VARCHAR(32)"),
    ],
    "subscriptions": [
        ("premium_level", "VARCHAR(16)"),
        ("interval", "VARCHAR(16)"),
        ("whop_user_id", "VARCHAR(256)"),
    ],
    "whop_memberships": [
        ("whop_user_id", "VARCHAR(256)"),
    ],
    "whop_payments": [
        ("variant_id", "VARCHAR(256)"),
    ],
}


def _columns(sync_conn, table: str) -> list[str]:
    return [c["name"] for c in inspect(sync_conn).get_columns(table)]


def _add_missing_columns(sync_conn, table: str, wanted: list[tuple[str, str]]) -> None:
    existing = set(_columns(sync_conn, table))
    for name, ddl in wanted:
        if name not in existing:
            sync_conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}"))
            logger.info("%s: added column %s", table, name)


async def migrate_database(conn: AsyncConnection) -> bool:
    """Runs inside the caller's transaction; returns True when a Stripe
    schema was converted. Safe to call on every startup."""

    def _sync(sync_conn) -> bool:
        inspector = inspect(sync_conn)
        if not inspector.has_table("subscriptions"):
            return False  # fresh database — create_all builds the new schema

        cols = _columns(sync_conn, "subscriptions")

        # additive plan-catalog columns, whatever the lineage
        if inspector.has_table("licenses"):
            _add_missing_columns(
                sync_conn, "licenses", _ADDITIVE_COLUMNS["licenses"]
            )
        _add_missing_columns(sync_conn, "subscriptions", _ADDITIVE_COLUMNS["subscriptions"])

        if inspector.has_table("webhook_events"):
            ledger_cols = _columns(sync_conn, "webhook_events")
            if "provider" not in ledger_cols:
                sync_conn.execute(
                    text(
                        "ALTER TABLE webhook_events "
                        "ADD COLUMN provider VARCHAR(16) DEFAULT 'whop' NOT NULL"
                    )
                )
                logger.info("webhook_events: added provider column")

        if STRIPE_COLUMN not in cols:
            return False  # already on the Whop schema (v1 or v2)

        logger.info("detected Stripe-era subscriptions schema — migrating to Whop")

        # 1) archive the full old rows, Stripe bookkeeping included
        sync_conn.execute(
            text(
                "INSERT INTO billing_legacy_stripe "
                "(account_ref, status, started_at, expires_at, cancelled_at, "
                " last_verified_at, stripe_customer_id, stripe_subscription_id, "
                " stripe_status, stripe_last_event_created, archived_at) "
                "SELECT account_ref, status, started_at, expires_at, cancelled_at, "
                " last_verified_at, stripe_customer_id, stripe_subscription_id, "
                " stripe_status, COALESCE(stripe_last_event_created, 0), "
                " strftime('%Y-%m-%d %H:%M:%f', 'now') "
                "FROM subscriptions"
            )
        )

        # 2) swap the table: entitlement columns are carried over
        sync_conn.execute(text("ALTER TABLE subscriptions RENAME TO subscriptions_stripe_old"))
        sync_conn.execute(text(SUBSCRIPTIONS_DDL))
        sync_conn.execute(
            text(
                "INSERT INTO subscriptions "
                "(account_ref, status, started_at, expires_at, cancelled_at, "
                " last_verified_at, whop_last_event_created, payment_action_required) "
                "SELECT account_ref, status, started_at, expires_at, cancelled_at, "
                " last_verified_at, 0, 0 FROM subscriptions_stripe_old"
            )
        )
        sync_conn.execute(text("DROP TABLE subscriptions_stripe_old"))

        # 3) drop the Stripe mapping table (ids are meaningless to Whop;
        #    the subscriptions archive keeps them per license)
        if inspector.has_table("stripe_customers"):
            sync_conn.execute(text("DROP TABLE stripe_customers"))
            logger.info("dropped stripe_customers (archived per-license in billing_legacy_stripe)")

        return True

    return await conn.run_sync(_sync)
