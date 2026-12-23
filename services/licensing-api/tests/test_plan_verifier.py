"""Tests for the deployment plan-ID verifier
(scripts/verify_whop_plans.py) — the pre-boot gate that validates the
ten WHOP_PLAN_* ids against the live Whop API and the catalog's
expected kind/interval/metadata before the service starts."""

from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))), "scripts"))

import verify_whop_plans as vwp  # noqa: E402


def _obj(**over):
    base = {
        "id": "plan_x1",
        "title": "PrepFlow AI Premium Pro (monthly)",
        "billing_type": "renewal",
        "billing_period": 30,
        "metadata": {"plan_key": "ai_pro_monthly"},
        "account": {"id": "biz_acct"},
        "visibility": "public",
    }
    base.update(over)
    return base


# ------------------------------------------------------- static checking


def test_correct_ai_monthly_plan_passes():
    findings = vwp.check_plan_object("ai_pro_monthly", "plan_x1", _obj(), "biz_acct")
    assert [m for lvl, m in findings if lvl == "error"] == []


def test_correct_lifetime_plan_passes():
    findings = vwp.check_plan_object(
        "lifetime_ultimate",
        "plan_x9",
        _obj(
            id="plan_x9",
            title="PrepFlow Lifetime Ultimate",
            billing_type="one_time",
            billing_period=None,
            metadata={"plan_key": "lifetime_ultimate"},
        ),
        "biz_acct",
    )
    assert [m for lvl, m in findings if lvl == "error"] == []


@pytest.mark.parametrize(
    "plan_key,overrides,expected_error_part",
    [
        # a renewal plan mapped into a lifetime slot
        ("lifetime_starter", {"billing_type": "renewal", "billing_period": 30, "metadata": {"plan_key": "lifetime_starter"}}, "one_time"),
        # a one-time plan mapped into an AI slot
        ("ai_starter_monthly", {"billing_type": "one_time", "billing_period": None}, "renewal"),
        # monthly slot holding a yearly plan
        ("ai_pro_monthly", {"billing_period": 365}, "monthly window"),
        # yearly slot holding a monthly plan
        ("ai_pro_yearly", {"billing_period": 30, "metadata": {"plan_key": "ai_pro_yearly"}}, "yearly window"),
        # the plan's own metadata says it is a DIFFERENT catalog key
        ("ai_starter_monthly", {"metadata": {"plan_key": "ai_unlimited_monthly"}}, "wrong plan mapped"),
        # wrong account
        ("ai_pro_yearly", {"billing_period": 365, "metadata": {"plan_key": "ai_pro_yearly"}, "account": {"id": "biz_other"}}, "account"),
    ],
)
def test_mismatched_plan_ids_fail(plan_key, overrides, expected_error_part):
    findings = vwp.check_plan_object(plan_key, "plan_x1", _obj(**overrides), "biz_acct")
    errors = [m for lvl, m in findings if lvl == "error"]
    assert errors and expected_error_part in errors[0], errors


def test_warn_only_findings_do_not_fail():
    findings = vwp.check_plan_object(
        "ai_starter_monthly",
        "plan_x1",
        _obj(title="Totally different name", metadata={}, visibility="hidden"),
        "biz_acct",
    )
    assert [m for lvl, m in findings if lvl == "error"] == []
    warns = [m for lvl, m in findings if lvl == "warn"]
    assert any("metadata.plan_key" in w for w in warns)
    assert any("hidden" in w for w in warns)


# ------------------------------------------------------- mapping loading


def test_load_mapping_reads_env_and_env_file(tmp_path, monkeypatch):
    from app.whop_plans import CATALOG

    # start from a clean slate: the pytest environment pre-sets all ten
    for p in CATALOG.values():
        monkeypatch.delenv(p.env_var, raising=False)
    monkeypatch.setenv("WHOP_PLAN_LIFETIME_STARTER", "plan_env_lt1")
    monkeypatch.setenv("WHOP_PLAN_AI_PRO_YEARLY", "plan_env_py")
    env_file = tmp_path / "plans.env"
    env_file.write_text(
        "# deployment mapping\n"
        "WHOP_PLAN_LIFETIME_STARTER=plan_file_lt1\n"
        "  WHOP_PLAN_AI_UNLIMITED_MONTHLY = plan_file_mm \n"
    )
    args = type("A", (), {"env_file": str(env_file), "set": None})()
    mapping = vwp.load_mapping(args)
    # file overrides process env for the keys it defines
    assert mapping["lifetime_starter"] == "plan_file_lt1"
    assert mapping["ai_unlimited_monthly"] == "plan_file_mm"
    # keys in neither keep the environment value
    assert mapping["ai_pro_yearly"] == "plan_env_py"
    # everything else empty
    assert sum(1 for v in mapping.values() if v) == 3


def test_load_mapping_set_overrides_and_unknown_key():
    args = type("A", (), {"env_file": None, "set": ["lifetime_ultimate=plan_set_4", "ai_pro_monthly=plan_set_pm"]})()
    mapping = vwp.load_mapping(args)
    assert mapping["lifetime_ultimate"] == "plan_set_4"
    assert mapping["ai_pro_monthly"] == "plan_set_pm"
    with pytest.raises(SystemExit):
        vwp.load_mapping(type("A", (), {"env_file": None, "set": ["lifetime_max=plan_x"]})())


# ------------------------------------------------- live checking (mocked)


def test_run_reports_failure_for_bad_id(monkeypatch, capsys):
    from app.whop import WhopApiError
    from app.whop_plans import CATALOG

    monkeypatch.setenv("WHOP_API_KEY", "whop_test_key")
    ids = {p.key: f"plan_bad_{i}" for i, p in enumerate(sorted(CATALOG.values(), key=lambda x: x.key))}

    class FailingClient:
        async def retrieve_plan(self, plan_id):
            raise WhopApiError(f"plan {plan_id} not found at the billing provider")

    # patch the module symbol (never the class __new__ — that poisons
    # the shared class for later tests)
    monkeypatch.setattr(vwp, "WhopClient", lambda **kw: FailingClient())
    args = type("A", (), {"env_file": None, "set": [f"{k}={v}" for k, v in ids.items()], "emit_env": False})()
    rc = __import__("asyncio").run(vwp.run(args))
    out = capsys.readouterr().out
    assert rc == 1 and "FAILED: 10 of 10" in out


def test_emit_env_prints_the_block(monkeypatch, capsys):
    monkeypatch.setenv("WHOP_PLAN_LIFETIME_PRO", "plan_emit_3")
    args = type("A", (), {"env_file": None, "set": None, "emit_env": True})()
    rc = __import__("asyncio").run(vwp.run(args))
    out = capsys.readouterr().out
    assert rc == 0
    assert "WHOP_PLAN_LIFETIME_PRO=plan_emit_3" in out
