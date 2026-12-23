"""PrepFlow licensing API — configuration (PRD §6.10, §17.6)."""

from __future__ import annotations

import base64
import os
from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

# Dev-default credentials: usable for local development only, explicitly
# rejected in production mode by `validate_production` below.
DEV_SIGNING_SEED_HEX = "07" * 32
DEV_ADMIN_TOKEN = "dev-admin-token"

# Known-weak secrets that must never appear in a production deployment.
BANNED_SEEDS = {
    DEV_SIGNING_SEED_HEX,
    "00" * 32,
    "ff" * 32,
    "deadbeef" * 8,
    ("0123456789abcdef" * 4),
}
BANNED_ADMIN_TOKENS = {
    DEV_ADMIN_TOKEN,
    "",
    "admin",
    "secret",
    "password",
    "changeme",
    "token",
}


class ConfigError(RuntimeError):
    """Raised at startup when a production deployment is misconfigured.

    Fail-fast beats fail-open: a service with forgeable tokens or a
    guessable admin token must refuse to start rather than quietly
    issue redeemable entitlements.
    """


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="PREPFLOW_", populate_by_name=True)
    """Environment-driven settings. Defaults are safe for local development
    only — production must always set explicit values."""

    # "production" enables strict startup validation (validate_production);
    # "dev"/"ci" keep the documented development defaults usable.
    environment: str = "dev"

    # Async SQLAlchemy URL. Development default is a local SQLite file;
    # production uses e.g. postgresql+asyncpg://user:pass@host/prepflow.
    database_url: str = "sqlite+aiosqlite:///./licensing.db"

    # 32-byte Ed25519 seed as 64 hex chars. In production, inject from a
    # secret store; never commit the production seed.
    signing_seed_hex: str = DEV_SIGNING_SEED_HEX

    # Admin token for code generation / listing endpoints.
    admin_token: str = DEV_ADMIN_TOKEN

    # When true, seeds the demo AppSumo codes (SUMO-T1..T4) at startup.
    # Useful for demos and the automated test-suite; false in production.
    seed_demo_codes: bool = False

    # Demo subscription duration (days) for the demo activate endpoint.
    demo_subscription_days: int = 14

    # Whether the direct client-facing subscription activation endpoint is
    # enabled. In production the subscription is created by the billing
    # provider's webhook, never by a client — keep this False there.
    # Dev/CI and the demo companion run with it True.
    enable_demo_endpoints: bool = False

    # CORS: origins allowed to call this API from a browser (the browser
    # companion needs this; the desktop app calls it natively). "*" for
    # development only — production must list explicit origins.
    cors_origins: str = "*"

    # ------------------------- Whop billing ------------------------------
    # Whop environment: "sandbox" or "production". The two are fully
    # separate deployments (separate keys, products, variants and
    # webhooks), and their API keys look identical — the label selects
    # the API base URL and drives production fail-fast checks.
    # Env var: WHOP_ENV (no PREPFLOW_ prefix, per the Whop integration
    # contract).
    whop_environment: str = Field(default="sandbox", validation_alias="WHOP_ENV")

    # Server-side only. NEVER sent to any client (checkout happens on
    # Whop's hosted page). Env: WHOP_API_KEY.
    whop_api_key: str = Field(default="", validation_alias="WHOP_API_KEY")

    # The webhook endpoint's signing secret, exactly as Whop's dashboard
    # shows it — a ws_-prefixed string. The prefix is key material: the
    # HMAC uses the literal UTF-8 bytes of the whole secret. Env:
    # WHOP_WEBHOOK_SECRET.
    whop_webhook_secret: str = Field(
        default="", validation_alias="WHOP_WEBHOOK_SECRET"
    )

    # The Whop account (biz_...) that owns the AI-writing product.
    # Env: WHOP_ACCOUNT_ID.
    whop_account_id: str = Field(default="", validation_alias="WHOP_ACCOUNT_ID")

    # Whop plan ids (plan_...) for the ten catalog plans — see
    # app/whop_plans.py. Env: WHOP_PLAN_LIFETIME_T1..T4 and
    # WHOP_PLAN_AI_{ESSENTIAL|PRO|MAX}_{MONTHLY|YEARLY}. The catalog is
    # the authoritative mapping from Whop plan ids to entitlements;
    # clients never supply plan ids except by reference to this list.
    # (Read directly from the environment by whop_plans.plan_for_env;
    # kept here for documentation + fail-fast via PLAN_ENV_VARS.)

    # Pinned Whop API version date (sent as Api-Version-Date on every
    # request so later API changes cannot alter response shapes).
    # Env: WHOP_API_VERSION_DATE.
    whop_api_version_date: str = Field(
        default="2026-12-23", validation_alias="WHOP_API_VERSION_DATE"
    )

    # API base override — used by tests to point at a mock transport.
    whop_api_base_override: str = ""

    # Standard-Webhooks signature freshness window (seconds). Five
    # minutes, the tolerance Whop's own SDK uses.
    whop_webhook_tolerance_seconds: int = 300

    @property
    def signing_seed(self) -> bytes:
        return bytes.fromhex(self.signing_seed_hex)

    @property
    def public_key_b64(self) -> str:
        from .entitlements import public_key_of

        return public_key_of(self.signing_seed)

    @property
    def is_production(self) -> bool:
        return self.environment.strip().lower() == "production"

    @property
    def whop_api_base(self) -> str:
        """REST base URL for the selected Whop environment (sandbox and
        production are separate deployments; keys are not interchangeable
        even though they look identical)."""
        if self.whop_api_base_override:
            return self.whop_api_base_override
        if self.whop_environment == "production":
            return "https://api.whop.com/api/v1"
        return "https://sandbox-api.whop.com/api/v1"

    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


def validate_production(settings: Settings) -> None:
    """Startup guard for production deployments (fail-fast, fail-closed).

    Every rule here exists because a misconfigured production service is a
    security incident, not an inconvenience: the signing seed mints
    entitlement tokens, the admin token provisions redeemable codes, and
    wildcard CORS lets any web page drive the redeem endpoints with the
    user's browser identity.
    """
    if not settings.is_production:
        return

    problems: list[str] = []

    seed = settings.signing_seed_hex.strip().lower()
    if len(seed) != 64 or any(c not in "0123456789abcdef" for c in seed):
        problems.append("signing_seed_hex must be exactly 64 hex chars (32-byte Ed25519 seed)")
    if seed in BANNED_SEEDS:
        problems.append("signing_seed_hex is a known dev/weak value — inject a real secret")
    if os.environ.get("PREPFLOW_SIGNING_SEED_HEX") is None:
        problems.append("signing_seed_hex must be provided via PREPFLOW_SIGNING_SEED_HEX in production")

    token = settings.admin_token
    if token in BANNED_ADMIN_TOKENS:
        problems.append("admin_token is empty or a known weak value — set a real secret")
    elif len(token) < 16:
        problems.append("admin_token must be at least 16 chars")
    if os.environ.get("PREPFLOW_ADMIN_TOKEN") is None:
        problems.append("admin_token must be provided via PREPFLOW_ADMIN_TOKEN in production")

    origins = settings.cors_origin_list()
    if "*" in origins or not origins:
        problems.append('cors_origins must be an explicit origin list in production ("*" is forbidden)')

    if settings.seed_demo_codes:
        problems.append("seed_demo_codes must be False in production (demo codes must not exist there)")
    if settings.enable_demo_endpoints:
        problems.append("enable_demo_endpoints must be False in production (billing webhooks own subscription state)")

    # ---- Whop (billing provider) ----
    if settings.whop_environment != "production":
        problems.append(
            "whop_environment must be 'production' (WHOP_ENV) — a production "
            "service must not point at the sandbox API"
        )
    if os.environ.get("WHOP_API_KEY") is None or not settings.whop_api_key:
        problems.append("whop_api_key must be provided via WHOP_API_KEY in production")
    if (
        os.environ.get("WHOP_WEBHOOK_SECRET") is None
        or not settings.whop_webhook_secret.startswith("ws_")
        or len(settings.whop_webhook_secret) < 16
    ):
        problems.append(
            "whop_webhook_secret must be provided via WHOP_WEBHOOK_SECRET, "
            "exactly as Whop shows it (ws_... prefix included, not base64-decoded)"
        )
    if os.environ.get("WHOP_ACCOUNT_ID") is None or not settings.whop_account_id:
        problems.append("whop_account_id must be provided via WHOP_ACCOUNT_ID in production")
    from .whop_plans import PLAN_ENV_VARS

    missing_plans = [v for v in PLAN_ENV_VARS if not os.environ.get(v, "").strip()]
    if missing_plans:
        problems.append(
            "every Whop plan id must be set in production — missing: " + ", ".join(missing_plans)
        )
    if not settings.whop_api_version_date.strip():
        problems.append("whop_api_version_date must pin the API version (WHOP_API_VERSION_DATE)")

    if settings.database_url.startswith("sqlite"):
        problems.append("database_url must not be SQLite in production")

    if problems:
        raise ConfigError(
            "refusing to start in PREPFLOW_ENVIRONMENT=production with unsafe configuration:\n  - "
            + "\n  - ".join(problems)
        )


@lru_cache
def get_settings() -> Settings:
    return Settings()
