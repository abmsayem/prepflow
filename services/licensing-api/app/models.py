"""SQLAlchemy models — licenses, devices, subscriptions, Whop mapping (PRD §17.6).

Subscription state is owned by Whop's webhooks: membership events are
the authoritative source for access; payment events only maintain
notification/recovery state. The `whop_*` columns keep the provider
bookkeeping; `billing_legacy_stripe` preserves pre-migration Stripe
records (read-only archive, populated by `migrations.py`, never read by
request handlers).
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Integer, String, UniqueConstraint
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")


class Base(DeclarativeBase):
    pass


class License(Base):
    __tablename__ = "licenses"

    id: Mapped[str] = mapped_column(String(32), primary_key=True, default=lambda: f"pf-{uuid.uuid4().hex[:10]}")
    code: Mapped[str] = mapped_column(
        String(64), unique=True, index=True,
        # admin provisioning passes its own code; Whop lifetime checkouts
        # provision a license server-side and let the default mint it
        default=lambda: f"PF-{uuid.uuid4().hex[:10].upper()}",
    )
    tier: Mapped[int] = mapped_column(Integer)
    device_limit: Mapped[int] = mapped_column(Integer)
    redeemed_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    # ---- Whop lifetime purchases ----
    # Admin/AppSumo code licenses are paid by construction; licenses
    # provisioned for a Whop lifetime checkout start UNPAID and only
    # flip when the verified webhook confirms payment (tier and device
    # limit are set from the catalog plan, never from client data).
    paid: Mapped[bool] = mapped_column(Boolean, default=True)
    # "admin" (back-office / AppSumo sync) | "whop" (checkout purchase)
    source: Mapped[str] = mapped_column(String(16), default="admin")
    # catalog key of the purchased lifetime plan
    # (lifetime_starter/plus/pro/ultimate);
    # None for admin-issued licenses
    plan_key: Mapped[str | None] = mapped_column(String(32), nullable=True)


class Device(Base):
    __tablename__ = "devices"
    __table_args__ = (UniqueConstraint("license_id", "device_id", name="uq_device_per_license"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    license_id: Mapped[str] = mapped_column(String(32), index=True)
    device_id: Mapped[str] = mapped_column(String(128))
    device_name: Mapped[str] = mapped_column(String(256), default="")
    activated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Subscription(Base):
    __tablename__ = "subscriptions"

    account_ref: Mapped[str] = mapped_column(String(256), primary_key=True)
    status: Mapped[str] = mapped_column(String(16), default="active")  # active | cancelled | expired
    started_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime)
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_verified_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    # Whop bookkeeping (raw values from the billing provider, kept for
    # support/debugging and membership mapping updates)
    whop_membership_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    whop_status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    whop_variant_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    # webhook-timestamp (unix seconds) of the newest APPLIED Whop event —
    # the ordering guard rejects strictly older (out-of-order) events and
    # fails closed on same-second ties
    whop_last_event_created: Mapped[int] = mapped_column(Integer, default=0)
    # membership.updated_at as reported by Whop — the authoritative
    # object version used when event ordering is uncertain
    whop_membership_updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    # payment notification state (payment events NEVER grant access)
    last_payment_status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    last_payment_event_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    payment_action_required: Mapped[bool] = mapped_column(Boolean, default=False)
    # AI Premium plan details (catalog-driven; level/interval come from
    # the plan the webhook's variant id resolves to)
    premium_level: Mapped[str | None] = mapped_column(String(16), nullable=True)
    interval: Mapped[str | None] = mapped_column(String(16), nullable=True)
    # Whop member/user reference (user_...) when known
    whop_user_id: Mapped[str | None] = mapped_column(String(256), nullable=True)


class WebhookEvent(Base):
    """Billing-provider event ids that have already been processed —
    the webhook's idempotency ledger. For Whop deliveries the id is the
    `webhook-id` header (Standard Webhooks). The INSERT into this table
    is the transaction serialization point: a concurrent duplicate
    delivery loses the race on the primary key and is never applied
    twice."""

    __tablename__ = "webhook_events"

    event_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    event_type: Mapped[str] = mapped_column(String(64))
    provider: Mapped[str] = mapped_column(String(16), default="whop")
    received_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class WhopMembership(Base):
    """license_id ↔ Whop membership mapping — how payment events and
    metadata-less membership events resolve to an account_ref. Learned
    from events that carry membership.metadata.license_id (checkout
    configurations are created server-side with the license id in
    metadata, and Whop copies checkout metadata onto the membership),
    and recorded before any state is applied."""

    __tablename__ = "whop_memberships"

    license_id: Mapped[str] = mapped_column(String(256), primary_key=True)
    membership_id: Mapped[str] = mapped_column(String(256), unique=True, index=True)
    variant_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    # Whop member/user reference (user_...) — the customer record
    whop_user_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class WhopPayment(Base):
    """Payment records from Whop payment events — one row per pay_ id
    (idempotent upsert). Related to the license/membership it paid for
    via license_id / membership_id; never an access decision on its own."""

    __tablename__ = "whop_payments"

    payment_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    membership_id: Mapped[str | None] = mapped_column(String(256), index=True, nullable=True)
    license_id: Mapped[str | None] = mapped_column(String(256), index=True, nullable=True)
    # the plan the payment charged — scopes refunds/disputes to the
    # purchase they actually reverse
    variant_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    amount: Mapped[str | None] = mapped_column(String(32), nullable=True)  # decimal string, major units
    currency: Mapped[str | None] = mapped_column(String(8), nullable=True)
    refunded: Mapped[bool] = mapped_column(Boolean, default=False)
    last_event_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class WhopRefund(Base):
    """Refund records (rf_...) from refund.created/updated events —
    one row per refund id (idempotent upsert). Related to the payment
    and license it affects. Drives revoke/restore decisions."""

    __tablename__ = "whop_refunds"

    refund_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    payment_id: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    license_id: Mapped[str | None] = mapped_column(String(256), index=True, nullable=True)
    status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    amount: Mapped[str | None] = mapped_column(String(32), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class WhopDispute(Base):
    """Dispute/chargeback records (dspt_...) from dispute.created/
    updated events — one row per dispute id. Related to the payment
    and license it affects. Open disputes revoke (fail closed);
    merchant-favor resolutions restore (after authoritative payment
    confirmation); lost disputes revoke permanently."""

    __tablename__ = "whop_disputes"

    dispute_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    payment_id: Mapped[str | None] = mapped_column(String(128), index=True, nullable=True)
    license_id: Mapped[str | None] = mapped_column(String(256), index=True, nullable=True)
    status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class BillingLegacyStripe(Base):
    """Read-only archive of pre-migration Stripe subscription records.

    Populated once by `migrations.migrate_database` when it detects the
    old schema; request handlers never read it. It exists so the
    migration is auditable and reversible, and so support can still
    answer "what did this account's Stripe subscription look like?"
    after the switch to Whop.
    """

    __tablename__ = "billing_legacy_stripe"

    account_ref: Mapped[str] = mapped_column(String(256), primary_key=True)
    status: Mapped[str | None] = mapped_column(String(16), nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    cancelled_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_verified_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    stripe_customer_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    stripe_subscription_id: Mapped[str | None] = mapped_column(String(256), nullable=True)
    stripe_status: Mapped[str | None] = mapped_column(String(32), nullable=True)
    stripe_last_event_created: Mapped[int] = mapped_column(Integer, default=0)
    archived_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
