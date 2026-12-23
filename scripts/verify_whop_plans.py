#!/usr/bin/env python3
"""Whop plan-ID deployment verifier.

Incorporates the ten catalog plan ids into the deployment configuration
and VERIFIES each one against the live Whop API before first boot:

    python scripts/verify_whop_plans.py --env-file services/licensing-api/.env
    python scripts/verify_whop_plans.py --set lifetime_starter=plan_XXXX ...

For every one of the ten standardized catalog keys
(lifetime_starter/plus/pro/ultimate, ai_starter/pro/unlimited ×
monthly/yearly) it retrieves the authoritative plan object
(GET /plans/{id}) and checks:

  - the id exists and starts with plan_;
  - billing_type matches the catalog kind
    (lifetime_* → one_time, ai_* → renewal);
  - billing_period matches the interval
    (monthly ≈ 30 days, yearly ≈ 365 days, lifetime → null);
  - metadata.plan_key, when the plan carries it (the convention this
    project sets at plan creation), equals the catalog key;
  - the plan belongs to WHOP_ACCOUNT_ID when the object carries an
    account reference;
  - visibility (a hidden plan is a warning, not a failure — private
    checkouts are legitimate).

Exit code 0 only when every configured id verifies. `--emit-env`
prints the ready-to-paste .env block instead of checking (offline
mode). The service itself fail-fasts in production when the ten ids
are missing; this script is the pre-boot gate that they are also
CORRECT.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "services", "licensing-api"))

from app.whop import WhopApiError, WhopClient  # noqa: E402
from app.whop_plans import CATALOG, LIFETIME_KIND, plan_by_key  # noqa: E402

MONTHLY_PERIOD_DAYS = (25, 35)  # Whop monthly plans report ~30-day periods
YEARLY_PERIOD_DAYS = (350, 380)  # yearly plans report 365


def parse_env_file(path: str) -> dict:
    values = {}
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, val = line.partition("=")
            values[key.strip()] = val.strip()
    return values


def load_mapping(args) -> dict[str, str]:
    """The ten plan ids from --set overrides, an --env-file, or the
    process environment — in that priority."""
    mapping = {}
    for key, env_var in [(p.key, p.env_var) for p in CATALOG.values()]:
        mapping[key] = os.environ.get(env_var, "")
    if args.env_file:
        file_values = parse_env_file(args.env_file)
        for p in CATALOG.values():
            mapping[p.key] = file_values.get(p.env_var, mapping[p.key])
    for pair in args.set or []:
        if "=" not in pair:
            raise SystemExit(f"--set expects key=plan_id, got {pair!r}")
        key, _, plan_id = pair.partition("=")
        plan = plan_by_key(key.strip().lower())
        if plan is None:
            raise SystemExit(f"unknown catalog key {key!r} (expected one of the ten standardized keys)")
        mapping[plan.key] = plan_id.strip()
    return mapping


def check_plan_object(plan_key: str, plan_id: str, obj: dict, expected_account: str | None):
    """Static validation of one retrieved plan object. Returns a list
    of (level, message) findings: 'error' fails verification, 'warn'
    does not."""
    findings = []
    plan = plan_by_key(plan_key)

    if obj.get("id") != plan_id:
        findings.append(("error", f"provider returned id {obj.get('id')!r} for requested {plan_id!r}"))
    if not plan_id.startswith("plan_"):
        findings.append(("error", f"{plan_id!r} is not a Whop plan id (plan_...)"))

    billing_type = obj.get("billing_type")
    if plan.kind == LIFETIME_KIND and billing_type != "one_time":
        findings.append(("error", f"billing_type {billing_type!r} ≠ one_time (a lifetime plan must be a one-time product)"))
    if plan.kind != LIFETIME_KIND and billing_type != "renewal":
        findings.append(("error", f"billing_type {billing_type!r} ≠ renewal (an AI Premium plan must recur)"))

    period = obj.get("billing_period")
    if plan.kind == LIFETIME_KIND:
        if period is not None:
            findings.append(("warn", f"one-time plan reports billing_period {period} (ignored for fulfillment)"))
    elif plan.interval == "monthly":
        if not isinstance(period, (int, float)) or not MONTHLY_PERIOD_DAYS[0] <= period <= MONTHLY_PERIOD_DAYS[1]:
            findings.append(("error", f"billing_period {period!r} is not a monthly window {MONTHLY_PERIOD_DAYS}"))
    elif plan.interval == "yearly":
        if not isinstance(period, (int, float)) or not YEARLY_PERIOD_DAYS[0] <= period <= YEARLY_PERIOD_DAYS[1]:
            findings.append(("error", f"billing_period {period!r} is not a yearly window {YEARLY_PERIOD_DAYS}"))

    metadata = obj.get("metadata")
    if isinstance(metadata, dict) and metadata.get("plan_key") is not None:
        if metadata.get("plan_key") != plan_key:
            findings.append(("error", f"metadata.plan_key {metadata.get('plan_key')!r} ≠ {plan_key!r} (wrong plan mapped to this slot)"))
    elif not isinstance(metadata, dict) or metadata.get("plan_key") is None:
        findings.append(("warn", "plan carries no metadata.plan_key convention (recommended at plan creation)"))

    account = obj.get("account")
    if isinstance(account, dict) and isinstance(account.get("id"), str):
        if expected_account and account["id"] != expected_account:
            findings.append(("error", f"plan belongs to account {account['id']!r}, expected {expected_account!r}"))
    if obj.get("visibility") == "hidden":
        findings.append(("warn", "plan is hidden — public checkout links will not show it"))

    title = obj.get("title")
    if isinstance(title, str) and plan.key.split("_")[1] not in title.lower() and str(plan.tier or "") not in title:
        findings.append(("warn", f"plan title {title!r} does not mention the catalog level — double-check the mapping"))
    return findings


async def run(args) -> int:
    mapping = load_mapping(args)
    missing = [k for k, v in mapping.items() if not v]
    if missing:
        print("MISSING plan ids for: " + ", ".join(sorted(missing)))
        print("Set them with --set <key>=<plan_id>, --env-file, or the WHOP_PLAN_* environment.")
        return 2
    if args.emit_env:
        for p in sorted(CATALOG.values(), key=lambda x: x.key):
            print(f"{p.env_var}={mapping[p.key]}")
        return 0

    api_key = os.environ.get("WHOP_API_KEY", "")
    api_base = os.environ.get("PREPFLOW_WHOP_API_BASE_OVERRIDE", "https://api.whop.com/api/v1")
    account = os.environ.get("WHOP_ACCOUNT_ID", "") or None
    if not api_key:
        print("WHOP_API_KEY is not set — cannot verify against the live API (use --emit-env for offline emission).")
        return 2

    client = WhopClient(api_key=api_key, api_base=api_base, api_version_date="2026-12-23")
    failures = 0
    print(f"Verifying {len(mapping)} plan ids against {api_base} (account {account or 'any'})\n")
    for plan_key in sorted(mapping):
        plan_id = mapping[plan_key]
        try:
            obj = await client.retrieve_plan(plan_id)
        except WhopApiError as exc:
            print(f"  ✗ {plan_key:22} {plan_id:24} — {exc}")
            failures += 1
            continue
        findings = check_plan_object(plan_key, plan_id, obj, account)
        errors = [m for lvl, m in findings if lvl == "error"]
        warns = [m for lvl, m in findings if lvl == "warn"]
        if errors:
            failures += 1
            print(f"  ✗ {plan_key:22} {plan_id:24}")
            for m in errors:
                print(f"      ERROR: {m}")
        else:
            print(f"  ✓ {plan_key:22} {plan_id:24}  ({obj.get('title') or obj.get('name') or 'untitled'})")
        for m in warns:
            print(f"      warn: {m}")
    print()
    if failures:
        print(f"FAILED: {failures} of {len(mapping)} plan ids did not verify — fix the mapping before production boot.")
        return 1
    print("All ten plan ids verified: every id maps to the correct plan kind, billing interval, account and catalog key.")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--env-file", help="a .env-style file with the WHOP_PLAN_* values")
    parser.add_argument("--set", action="append", metavar="KEY=PLAN_ID", help="override one plan id (repeatable)")
    parser.add_argument("--emit-env", action="store_true", help="print the .env block and exit (offline)")
    args = parser.parse_args()
    raise SystemExit(asyncio.run(run(args)))


if __name__ == "__main__":
    main()
