"""The authoritative server-side Whop plan catalog.

Ten plans: four LIFETIME one-time plans and six AI Premium recurring
plans. A purchase is identified by the Whop plan id (``plan_...``) the
event itself carries — catalog membership decides what a plan grants;
client-provided metadata NEVER grants or upgrades anything (it only
associates a checkout with the license provisioned at checkout time).

Each plan's Whop id comes from the environment (the ids are
deployment-specific values created in the Whop dashboard):

    WHOP_PLAN_LIFETIME_STARTER  (tier 1, 1 device)
    WHOP_PLAN_LIFETIME_PLUS     (tier 2, 2 devices)
    WHOP_PLAN_LIFETIME_PRO      (tier 3, 3 devices)
    WHOP_PLAN_LIFETIME_ULTIMATE (tier 4, 5 devices)
    WHOP_PLAN_AI_STARTER_MONTHLY  / _YEARLY
    WHOP_PLAN_AI_PRO_MONTHLY      / _YEARLY
    WHOP_PLAN_AI_UNLIMITED_MONTHLY / _YEARLY

The four lifetime tiers reuse the existing AppSumo tier architecture
(``entitlements.TIERS``): same tiers, same device limits, same
Ed25519-entitlement redemption — only the payment rail changes. The
six AI Premium plans are three service levels (starter / pro /
unlimited) at two intervals; the level is stored on the subscription
and surfaced to clients (this codebase grants one AI entitlement set,
so levels are pricing tiers — feature differentiation is a product
decision layered on later without schema changes).

Fulfillment split (production correctness): LIFETIME one-time
purchases are fulfilled by verified ``payment.succeeded`` events —
the money-moving event for one-time products — never by checkout
redirects, unverified metadata, or membership events. AI Premium
access remains controlled by membership events.

The catalog is DATA: keys, names and structure live here in one place;
plan ids live in the environment. Production fail-fast
(``config.validate_production``) requires every id to be set.
"""

from __future__ import annotations

from dataclasses import dataclass

from .entitlements import TIERS

LIFETIME_KIND = "lifetime"
AI_PREMIUM_KIND = "ai_premium"

# premium levels, cheapest first
AI_PREMIUM_LEVELS = ("starter", "pro", "unlimited")
AI_PREMIUM_INTERVALS = ("monthly", "yearly")

_PLAN_ENV = {
    "lifetime_starter": "WHOP_PLAN_LIFETIME_STARTER",
    "lifetime_plus": "WHOP_PLAN_LIFETIME_PLUS",
    "lifetime_pro": "WHOP_PLAN_LIFETIME_PRO",
    "lifetime_ultimate": "WHOP_PLAN_LIFETIME_ULTIMATE",
    "ai_starter_monthly": "WHOP_PLAN_AI_STARTER_MONTHLY",
    "ai_starter_yearly": "WHOP_PLAN_AI_STARTER_YEARLY",
    "ai_pro_monthly": "WHOP_PLAN_AI_PRO_MONTHLY",
    "ai_pro_yearly": "WHOP_PLAN_AI_PRO_YEARLY",
    "ai_unlimited_monthly": "WHOP_PLAN_AI_UNLIMITED_MONTHLY",
    "ai_unlimited_yearly": "WHOP_PLAN_AI_UNLIMITED_YEARLY",
}


@dataclass(frozen=True)
class WhopPlan:
    key: str  # catalog key, e.g. "lifetime_starter" — stable, client-facing
    env_var: str  # where the Whop plan id comes from
    kind: str  # "lifetime" | "ai_premium"
    name: str  # human label for pricing UIs
    # lifetime plans: existing tier + device limit from TIERS
    tier: int | None = None
    device_limit: int | None = None
    # ai premium plans
    premium_level: str | None = None
    interval: str | None = None


# tier code (SUMO-Tx) → catalog key for the lifetime plans
_LIFETIME_KEY_BY_TIER = {
    1: "lifetime_starter",
    2: "lifetime_plus",
    3: "lifetime_pro",
    4: "lifetime_ultimate",
}


def _build_catalog() -> dict[str, WhopPlan]:
    catalog: dict[str, WhopPlan] = {}
    for code, info in TIERS.items():
        key = _LIFETIME_KEY_BY_TIER[info["tier"]]
        catalog[key] = WhopPlan(
            key=key,
            env_var=_PLAN_ENV[key],
            kind=LIFETIME_KIND,
            name=f"PrepFlow Lifetime {key.split('_')[1].title()} ({info['device_limit']} device"
            + ("s" if info['device_limit'] > 1 else "") + ")",
            tier=info["tier"],
            device_limit=info["device_limit"],
        )
    for level in AI_PREMIUM_LEVELS:
        for interval in AI_PREMIUM_INTERVALS:
            key = f"ai_{level}_{interval}"
            catalog[key] = WhopPlan(
                key=key,
                env_var=_PLAN_ENV[key],
                kind=AI_PREMIUM_KIND,
                name=f"PrepFlow AI Premium {level.title()} ({interval})",
                premium_level=level,
                interval=interval,
            )
    return catalog


CATALOG: dict[str, WhopPlan] = _build_catalog()

# All environment variables the catalog reads (for fail-fast + docs).
PLAN_ENV_VARS: list[str] = [p.env_var for p in CATALOG.values()]


def plan_by_key(key: str) -> WhopPlan | None:
    return CATALOG.get(key)


def plans_for_kind(kind: str) -> list[WhopPlan]:
    return [p for p in CATALOG.values() if p.kind == kind]


def plan_for_env(plan_id: str) -> WhopPlan | None:
    """Catalog plan whose environment id equals ``plan_id`` (lookup is
    by the server-side configured id — never by anything a client sent
    other than the id itself)."""
    import os

    for plan in CATALOG.values():
        value = os.environ.get(plan.env_var, "").strip()
        if value and value == plan_id.strip():
            return plan
    return None
