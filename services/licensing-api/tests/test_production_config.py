"""Production fail-fast configuration tests (Whop edition).

A production deployment with missing Whop credentials, sandbox-pointed
configuration, demo endpoints enabled, or dev-default secrets must
REFUSE TO START. Never mock billing success in production.
"""

from __future__ import annotations

import pytest

from app.config import BANNED_ADMIN_TOKENS, DEV_SIGNING_SEED_HEX, ConfigError, Settings, validate_production

PROD_ENV = {
    "PREPFLOW_SIGNING_SEED_HEX": "11" * 32,
    "PREPFLOW_ADMIN_TOKEN": "a-real-admin-token-0123456789",
    "PREPFLOW_DATABASE_URL": "postgresql+asyncpg://u:p@h/prepflow",
    "PREPFLOW_CORS_ORIGINS": "https://prepflow.app",
    "WHOP_ENV": "production",
    "WHOP_API_KEY": "whop_production_key_value",
    "WHOP_WEBHOOK_SECRET": "ws_production_secret_0123456789",
    "WHOP_ACCOUNT_ID": "biz_production_account",
    "WHOP_PLAN_LIFETIME_STARTER": "plan_prod_lt1",
    "WHOP_PLAN_LIFETIME_PLUS": "plan_prod_lt2",
    "WHOP_PLAN_LIFETIME_PRO": "plan_prod_lt3",
    "WHOP_PLAN_LIFETIME_ULTIMATE": "plan_prod_lt4",
    "WHOP_PLAN_AI_STARTER_MONTHLY": "plan_prod_em",
    "WHOP_PLAN_AI_STARTER_YEARLY": "plan_prod_ey",
    "WHOP_PLAN_AI_PRO_MONTHLY": "plan_prod_pm",
    "WHOP_PLAN_AI_PRO_YEARLY": "plan_prod_py",
    "WHOP_PLAN_AI_UNLIMITED_MONTHLY": "plan_prod_mm",
    "WHOP_PLAN_AI_UNLIMITED_YEARLY": "plan_prod_my",
}


def _prod_settings(**overrides) -> Settings:
    values = dict(
        environment="production",
        signing_seed_hex=PROD_ENV["PREPFLOW_SIGNING_SEED_HEX"],
        admin_token=PROD_ENV["PREPFLOW_ADMIN_TOKEN"],
        database_url=PROD_ENV["PREPFLOW_DATABASE_URL"],
        cors_origins=PROD_ENV["PREPFLOW_CORS_ORIGINS"],
    )
    # the test process env enables the demo paths for the dev app;
    # production settings must start from them OFF
    values.update(seed_demo_codes=False, enable_demo_endpoints=False)
    values.update(overrides)
    return Settings(**values)


def test_valid_production_configuration_passes(monkeypatch):
    for key, value in PROD_ENV.items():
        monkeypatch.setenv(key, value)
    validate_production(_prod_settings())  # no raise


def test_production_requires_all_whop_credentials(monkeypatch):
    for key, value in PROD_ENV.items():
        monkeypatch.setenv(key, value)
    # every Whop credential and plan id must be set (or fail-fast fires)
    cases = [
        ("WHOP_API_KEY", "whop_api_key"),
        ("WHOP_ACCOUNT_ID", "whop_account_id"),
        ("WHOP_WEBHOOK_SECRET", "whop_webhook_secret"),
        # one lifetime and one AI plan id stand in for the catalog rule
        # (the error message lists every missing var)
        ("WHOP_PLAN_LIFETIME_PRO", "WHOP_PLAN_LIFETIME_PRO"),
        ("WHOP_PLAN_AI_PRO_YEARLY", "WHOP_PLAN_AI_PRO_YEARLY"),
    ]
    for env_name, match in cases:
        saved = monkeypatch.delenv(env_name, raising=False)
        with pytest.raises(ConfigError, match=match):
            validate_production(_prod_settings())
        if saved is not None:
            monkeypatch.setenv(env_name, saved)


def test_production_rejects_sandbox_environment_selection(monkeypatch):
    for key, value in PROD_ENV.items():
        monkeypatch.setenv(key, value)
    with pytest.raises(ConfigError, match="whop_environment"):
        validate_production(_prod_settings(whop_environment="sandbox"))


def test_production_rejects_webhook_secret_without_ws_prefix(monkeypatch):
    for key, value in PROD_ENV.items():
        monkeypatch.setenv(key, value)
    with pytest.raises(ConfigError, match="whop_webhook_secret"):
        validate_production(
            _prod_settings(whop_webhook_secret="not_prefixed_secret_0123456789")
        )


def test_production_rejects_mock_billing_paths(monkeypatch):
    for key, value in PROD_ENV.items():
        monkeypatch.setenv(key, value)
    # demo endpoints = client-driven activation = mocked billing success
    with pytest.raises(ConfigError, match="enable_demo_endpoints"):
        validate_production(_prod_settings(enable_demo_endpoints=True))
    with pytest.raises(ConfigError, match="seed_demo_codes"):
        validate_production(_prod_settings(seed_demo_codes=True))


def test_dev_environment_needs_nothing():
    validate_production(Settings(environment="dev"))


def test_sandbox_and_production_bases_differ():
    assert Settings(whop_environment="sandbox").whop_api_base == (
        "https://sandbox-api.whop.com/api/v1"
    )
    assert Settings(whop_environment="production").whop_api_base == (
        "https://api.whop.com/api/v1"
    )
