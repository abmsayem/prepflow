"""Pydantic request/response schemas (PRD §6.10)."""

from __future__ import annotations

from typing import List, Optional

from typing import Literal

from pydantic import BaseModel, Field


class RedeemRequest(BaseModel):
    code: str = Field(min_length=1, max_length=64)
    device_id: str = Field(min_length=1, max_length=128)
    device_name: str = Field(default="", max_length=256)


class EntitlementTokenOut(BaseModel):
    product: str
    license_id: str
    tier: int
    device_limit: int
    lifetime_entitlements: List[str]
    subscription_entitlements: List[str]
    issued_at: str
    signature: str


class DeviceOut(BaseModel):
    device_id: str
    device_name: str
    activated_at: str
    last_seen_at: str
    current: bool = False


class DeviceListOut(BaseModel):
    license_id: str
    device_limit: int
    devices: List[DeviceOut]


class DeactivateRequest(BaseModel):
    device_id: str


class VerifyRequest(BaseModel):
    token: EntitlementTokenOut


class VerifyOut(BaseModel):
    valid: bool
    reason: Optional[str] = None


class ApiError(BaseModel):
    error: str
    message: str


class AdminCodeRequest(BaseModel):
    tier: int = Field(ge=1, le=4)


class AdminCodeOut(BaseModel):
    code: str
    tier: int
    price_usd: int
    device_limit: int


class SubscriptionActivateRequest(BaseModel):
    account_ref: str = Field(min_length=1, max_length=256)


class SubscriptionCancelRequest(BaseModel):
    account_ref: str = Field(min_length=1, max_length=256)


class SubscriptionOut(BaseModel):
    account_ref: str
    status: str
    started_at: Optional[str]
    expires_at: Optional[str]
    cancelled_at: Optional[str]


class SubscriptionVerifyOut(BaseModel):
    # plan details are additive (desktop/companion tolerate unknown
    # fields — the Rust parser reads only status/expires_at/account_ref)
    account_ref: str
    status: str
    allowed: bool
    expires_at: Optional[str]
    message: str
    # plan/renewal detail (additive; see comment above)
    premium_level: Optional[str] = None
    interval: Optional[str] = None
    plan_key: Optional[str] = None


class CheckoutRequest(BaseModel):
    """Hosted Whop checkout creation request for an AI Premium plan.
    The license id is embedded in the checkout metadata server-side; the
    redirect alone grants nothing (membership webhooks are the sole
    access source)."""
    account_ref: str
    # catalog plan key (ai_starter_monthly, ai_pro_yearly, ...);
    # the legacy aliases "monthly"/"yearly" map to ai_starter_*
    plan: str
    redirect_url: str | None = None


class CheckoutOut(BaseModel):
    account_ref: str
    plan: str
    purchase_url: str
    checkout_id: str | None = None


class LifetimeCheckoutRequest(BaseModel):
    """Hosted Whop checkout for a LIFETIME one-time plan. New buyers
    have no entitlement token yet, so this endpoint is unauthenticated:
    the service provisions a PENDING license (unpaid — inert) and
    embeds its id in the checkout metadata. Only the verified webhook
    flips it to paid with the catalog tier/device limit."""
    plan: str  # catalog key: lifetime_starter/plus/pro/ultimate
    redirect_url: str | None = None


class LifetimeCheckoutOut(BaseModel):
    plan: str
    purchase_url: str
    checkout_id: str | None = None
    license_id: str
    license_code: str


class PlanOut(BaseModel):
    key: str
    name: str
    kind: str  # "lifetime" | "ai_premium"
    tier: int | None = None
    device_limit: int | None = None
    premium_level: str | None = None
    interval: str | None = None


class WebhookResultOut(BaseModel):
    received: bool
    duplicate: bool = False
    applied: bool = True
    out_of_order: bool = False
    foreign_account: bool = False  # event for another Whop account: ledgered, no state
    type: str
