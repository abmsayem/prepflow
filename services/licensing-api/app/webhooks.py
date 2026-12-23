"""Whop webhook application — the ONLY writer of subscription and
lifetime-purchase state in production.

Transactionally idempotent (the ledger INSERT is the serialization
point), ordered (delivery timestamp AND membership updated_at, with
authoritative retrieval when they disagree), and fail-closed
everywhere:

- LIFETIME one-time purchases are fulfilled ONLY by verified
  ``payment.succeeded`` events — the money-moving event for one-time
  products. The purchased plan is identified by the variant/plan id
  (``plan_...``) the payment object itself carries, matched against
  the server-side catalog, and the license is the pending one
  provisioned at checkout (payment/membership metadata or the stored
  membership mapping). Never a checkout redirect, never unverified
  client metadata, never a membership event. Membership events for
  lifetime plans only record the membership↔license association.
- AI Premium access is controlled ONLY by membership events, as
  before: plan identity from the event's variant id against the
  catalog; an event for a plan not in the catalog changes nothing
  (acknowledged, ledgered, logged).
- Payment events update payment records and notification/recovery
  state only; a succeeded payment grants AI access never, and grants
  lifetime access only through the fulfillment path above. A refunded
  payment object (refunded_at / auto_refunded) still revokes (fail
  closed) as a secondary signal.
- REFUNDS (``refund.created`` / ``refund.updated``): a SUCCEEDED
  refund revokes the entitlement the payment bought (lifetime
  ``paid=false``; AI ``expired``) and marks the payment record
  refunded. A FAILED or CANCELED refund may RESTORE it — but only
  after the authoritative payment is retrieved and confirms the
  payment is no longer refunded; without retrieval the revoked state
  stands (fail closed).
- DISPUTES (``dispute.created`` / ``dispute.updated``): open states
  (needs_response / warning_* / under_review / generating_response)
  revoke immediately — a contested charge must not keep granting
  access. ``won`` / ``prevented`` / ``warning_closed`` resolve in the
  account's favor and restore, again only after the authoritative
  payment confirms it was not refunded. ``lost`` is a permanent loss
  (money returned to the buyer): revoke and mark the payment refunded.
- ACCOUNT GUARD: event objects that carry an account reference
  (``biz_...``) are validated against the deployment's
  WHOP_ACCOUNT_ID; a foreign account's events are ledgered without
  state changes.
- Out-of-order events never overwrite newer state. Delivery
  timestamps are not the sole ordering authority: an event that is
  stale by delivery time but NEWER by the membership's updated_at
  still applies; when ordering is uncertain and the provider API is
  configured, the authoritative membership is retrieved and its
  version decides. Same-second delivery ties may never lift a
  cancelled/expired verdict back to active.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from .models import (
    License,
    Subscription,
    WebhookEvent,
    WhopDispute,
    WhopMembership,
    WhopPayment,
    WhopRefund,
    utcnow,
)
from .whop import (
    ParsedWhopEvent,
    UnmappedLicenseError,
    WhopApiError,
    WhopClient,
    WhopEventError,
    parse_whop_event,
)
from .whop_plans import AI_PREMIUM_KIND, LIFETIME_KIND, WhopPlan, plan_for_env

logger = logging.getLogger("prepflow.webhooks")

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

# Conservative access window for a confirmed membership that reports no
# period/expiry date at all (Whop always sends one in practice): short
# enough to fail closed, long enough that the next membership.updated
# corrects it.
DEFAULT_ACCESS_DAYS = 31

# ReceiptStatus values that mean "money actually collected" — the
# payment.succeeded event is the primary confirmation; the object's
# status must not contradict it (fail closed on failure states).
PAYMENT_SUCCESS_STATUSES = {"paid", "succeeded", "completed"}

# Dispute statuses that resolve in the account's favor
DISPUTE_RESOLVED_FOR_ACCOUNT = {"won", "prevented", "warning_closed"}
# Dispute statuses that are open/contested (fail closed: revoke)
DISPUTE_OPEN_STATUSES = {
    "needs_response", "warning_needs_response", "under_review",
    "warning_under_review", "generating_response",
}


def _event_passes_ordering(sub: Subscription | None, ev: ParsedWhopEvent) -> bool:
    """The out-of-order guard: state may only advance to NEWER events.

    Whop (like every webhook provider) delivers at-least-once and
    unordered. Delivery timestamps are NOT the sole authority — the
    membership object's own ``updated_at`` is compared too:

    - no stored subscription → the first event applies;
    - a different membership id → a NEW membership lifecycle
      (resubscription after expiry/cancellation) applies — its events
      are the current truth;
    - newer by delivery webhook-timestamp → applies;
    - newer by membership ``updated_at`` (the object version) →
      applies even when the delivery timestamp is stale — the object
      version is the authority, the envelope is not;
    - strictly older by BOTH → out of order (acknowledged, never
      applied — a stale "active" must not resurrect access);
    - same delivery second → an event may never LIFT a
      cancelled/expired verdict back to active (the classic reorder
      attack). Ties fail closed.
    """
    if sub is None:
        return True
    if (
        ev.membership_id
        and sub.whop_membership_id
        and ev.membership_id != sub.whop_membership_id
    ):
        return True  # new membership lifecycle (resubscription)
    if ev.created > (sub.whop_last_event_created or 0):
        # fresh envelope — but a fresh delivery of a STALE OBJECT
        # snapshot must not overwrite newer state either: the object
        # version is the priority ordering authority, not the envelope
        if (
            ev.membership_updated_at is not None
            and sub.whop_membership_updated_at is not None
            and ev.membership_updated_at < sub.whop_membership_updated_at
        ):
            return False  # stale snapshot → the retrieval path decides
        return True
    if (
        ev.membership_updated_at is not None
        and ev.membership_updated_at > (sub.whop_membership_updated_at or _EPOCH)
    ):
        # stale envelope, newer object version — the data decides
        return True
    if ev.created == sub.whop_last_event_created:
        if sub.status in ("cancelled", "expired") and ev.status == "active":
            return False  # a tie must not resurrect access
        return True
    return False  # older by every authority — out of order


def _authoritative_event_from_object(membership_obj: dict, membership_id: str) -> ParsedWhopEvent:
    """Parses a membership object retrieved from the Whop API into an
    apply-event, using exactly the same validation as webhook payloads.
    The synthetic id is never written to the ledger."""
    payload = {"type": "membership.updated", "data": {"object": membership_obj}}
    ev = parse_whop_event(payload, event_id=f"retrieved:{membership_id}", created=0)
    if ev.membership_updated_at is None:
        raise WhopEventError("malformed_event", "retrieved membership carries no updated_at")
    ev.created = int(ev.membership_updated_at.replace(tzinfo=timezone.utc).timestamp())
    return ev


async def _resolve_license_id(session, ev: ParsedWhopEvent) -> str | None:
    """License resolution: the event object's metadata (checkout
    configurations are created server-side with the license id in
    metadata, and Whop copies that metadata onto the membership and
    payment), or the stored whop_memberships mapping learned from such
    events."""
    if ev.license_id:
        return ev.license_id
    if ev.membership_id:
        row = (
            await session.execute(
                select(WhopMembership).where(WhopMembership.membership_id == ev.membership_id)
            )
        ).scalar_one_or_none()
        if row is not None:
            return row.license_id
    return None


async def _resolve_license_for_payment(
    session, ev: ParsedWhopEvent, client: WhopClient | None
) -> str | None:
    """License resolution for a payment-bearing event: payment
    metadata → membership mapping (via the payment's membership_id) →
    the recorded payment row → the authoritative payment/membership
    retrieved from the provider. Returns None when unresolvable."""
    direct = await _resolve_license_id(session, ev)
    if direct:
        return direct
    if ev.payment_id:
        row = await session.get(WhopPayment, ev.payment_id)
        if row is not None and row.license_id:
            return row.license_id
    if client is not None:
        # the authoritative payment carries the checkout metadata and
        # its membership reference
        try:
            payment_obj = await client.retrieve_payment(ev.payment_id)
        except WhopApiError:
            payment_obj = None
        if payment_obj is not None:
            meta = payment_obj.get("metadata")
            if isinstance(meta, dict) and isinstance(meta.get("license_id"), str):
                return meta["license_id"]
            membership_id = payment_obj.get("membership_id")
            if isinstance(membership_id, str):
                row = (
                    await session.execute(
                        select(WhopMembership).where(
                            WhopMembership.membership_id == membership_id
                        )
                    )
                ).scalar_one_or_none()
                if row is not None:
                    return row.license_id
                # one hop deeper: the membership's metadata
                try:
                    membership_obj = await client.retrieve_membership(membership_id)
                except WhopApiError:
                    membership_obj = None
                if membership_obj is not None:
                    meta = membership_obj.get("metadata")
                    if isinstance(meta, dict) and isinstance(meta.get("license_id"), str):
                        return meta["license_id"]
    return None


async def _resolve_plan_for_payment(session, ev: ParsedWhopEvent, client: WhopClient | None) -> WhopPlan | None:
    """What the payment BOUGHT: the event's own variant id (disputes
    carry it), the recorded payment row's variant, or the authoritative
    payment retrieved from the provider — resolved against the catalog.
    None when unknown (callers then fail closed on both entitlement
    kinds)."""
    if ev.variant_id:
        return plan_for_env(ev.variant_id)
    if ev.payment_id:
        row = await session.get(WhopPayment, ev.payment_id)
        if row is not None and row.variant_id:
            return plan_for_env(row.variant_id)
    if client is not None and ev.payment_id:
        try:
            payment_obj = await client.retrieve_payment(ev.payment_id)
        except WhopApiError:
            payment_obj = None
        if payment_obj is not None:
            variant = payment_obj.get("variant_id")
            if isinstance(variant, str):
                return plan_for_env(variant)
    return None


async def _upsert_membership_mapping(session, ev: ParsedWhopEvent, license_id: str) -> None:
    """Records the license_id ↔ membership mapping BEFORE any state is
    applied, so future events without metadata still resolve.

    One license maps to its CURRENT membership: a resubscription (new
    membership id for the same license) rebinds the row; an event for an
    already-mapped membership updates it in place.
    """
    if not ev.membership_id:
        return
    row = (
        await session.execute(
            select(WhopMembership).where(WhopMembership.license_id == license_id)
        )
    ).scalar_one_or_none()
    if row is None:
        row = (
            await session.execute(
                select(WhopMembership).where(
                    WhopMembership.membership_id == ev.membership_id
                )
            )
        ).scalar_one_or_none()
    if row is None:
        session.add(
            WhopMembership(
                license_id=license_id,
                membership_id=ev.membership_id,
                variant_id=ev.variant_id,
                whop_user_id=ev.whop_user_id,
                updated_at=utcnow(),
            )
        )
    else:
        row.license_id = license_id
        row.membership_id = ev.membership_id
        if ev.variant_id:
            row.variant_id = ev.variant_id
        if ev.whop_user_id:
            row.whop_user_id = ev.whop_user_id
        row.updated_at = utcnow()


async def _upsert_payment_row(session, ev: ParsedWhopEvent, license_id: str | None) -> None:
    """Records the payment itself (whop_payments) — the durable billing
    ledger keyed by the pay_ id. Pure bookkeeping: never an access
    decision on its own."""
    row = await session.get(WhopPayment, ev.payment_id)
    if row is None:
        session.add(
            WhopPayment(
                payment_id=ev.payment_id,
                membership_id=ev.membership_id,
                license_id=license_id,
                variant_id=ev.variant_id,
                status=ev.payment_status,
                amount=ev.payment_amount,
                currency=ev.payment_currency,
                refunded=ev.refunded,
                last_event_at=utcnow(),
                updated_at=utcnow(),
            )
        )
    else:
        row.membership_id = ev.membership_id
        row.license_id = license_id
        if ev.variant_id:
            row.variant_id = ev.variant_id
        row.status = ev.payment_status
        row.amount = ev.payment_amount
        row.currency = ev.payment_currency
        row.refunded = ev.refunded
        row.updated_at = utcnow()


async def _record_payment_state(session, ev: ParsedWhopEvent, license_id: str | None) -> bool:
    """Updates payment records/notification state on the mapped
    subscription. Never grants access. Returns True when a refund was
    applied (access revoked — fail closed, scoped to the plan the
    payment's variant resolves to)."""
    if license_id is None:
        return False
    plan = plan_for_env(ev.variant_id) if ev.variant_id else None
    kind = plan.kind if plan is not None else None
    sub = await session.get(Subscription, license_id)
    if sub is None:
        # a payment for a LIFETIME license: notification state lives on
        # the payment row; a refunded payment object revokes the
        # purchase itself (secondary signal — the primary refund flow
        # is refund.created/updated)
        lic = await session.get(License, license_id)
        if lic is not None and lic.source == "whop" and ev.refunded:
            if kind is None or kind == LIFETIME_KIND:
                lic.paid = False
                return True
        return False
    sub.last_payment_status = ev.payment_status or ev.whop_type
    sub.last_payment_event_at = utcnow()
    sub.payment_action_required = ev.requires_action
    if ev.refunded:
        # refund / charge-back reflected on the payment object: revoke
        # immediately — an AI plan's refund expires the subscription
        # only (a same-account lifetime purchase is untouched); an
        # unknown variant fails closed on both.
        if kind is None or kind == AI_PREMIUM_KIND:
            sub.status = "expired"
            sub.cancelled_at = utcnow()
        if kind is None or kind == LIFETIME_KIND:
            lic = await session.get(License, license_id)
            if lic is not None and lic.source == "whop":
                lic.paid = False
        return True
    return False


async def _apply_lifetime_purchase(
    session, ev: ParsedWhopEvent, plan: WhopPlan, license_id: str
) -> bool:
    """Fulfills a LIFETIME one-time purchase from a verified
    payment.succeeded event.

    Every input is verified server-side: the plan comes from the
    catalog (matched by the payment object's variant id), the license
    is the pending one provisioned at checkout, the payment status
    must not contradict success, and the pending license must have
    been provisioned for THIS plan (the checkout association). Returns
    True when the license was activated."""
    if ev.payment_status is not None and ev.payment_status not in PAYMENT_SUCCESS_STATUSES:
        # the event says "succeeded" but the object says otherwise —
        # never fulfill on a contradiction (fail closed)
        logger.warning(
            "payment.succeeded for %s carries status %r — not fulfilling",
            ev.payment_id,
            ev.payment_status,
        )
        return False
    # out-of-order delivery hole: the refund/dispute events may have
    # landed BEFORE this payment.succeeded. A payment already refunded
    # (row flag or a SUCCEEDED refund row) or contested (an OPEN/lost
    # dispute row) must never be fulfilled — the money is already gone
    # or contested, regardless of delivery order.
    if ev.payment_id and await _payment_is_refunded_or_contested(session, ev.payment_id):
        logger.warning(
            "payment %s is already refunded or under dispute — not fulfilling",
            ev.payment_id,
        )
        return False
    lic = await session.get(License, license_id)
    if lic is None:
        raise UnmappedLicenseError(
            f"payment {ev.payment_id!r} references license {license_id!r} which does not exist"
        )
    if lic.source != "whop":
        # an admin/AppSumo-issued license is never a Whop purchase
        # target; a payment event referencing one is a misassociation
        logger.warning(
            "payment %s maps to admin-issued license %s — not fulfilling",
            ev.payment_id,
            license_id,
        )
        return False
    if lic.plan_key is not None and lic.plan_key != plan.key:
        # the checkout provisioned this pending license for a DIFFERENT
        # plan than the one actually paid for — never activate (the
        # association and the purchase disagree; investigate, don't
        # guess an entitlement)
        logger.warning(
            "payment %s purchased plan %s but pending license %s expects %s — "
            "not fulfilling (checkout/license mismatch)",
            ev.payment_id,
            plan.key,
            license_id,
            lic.plan_key,
        )
        return False
    # association recorded so later events (membership/refund/dispute)
    # resolve this license from the membership id
    await _upsert_membership_mapping(session, ev, license_id)
    # the purchase stands: the CATALOG entitlements, never client data
    lic.paid = True
    lic.tier = plan.tier
    lic.device_limit = plan.device_limit
    lic.plan_key = plan.key
    return True


async def _payment_is_refunded_or_contested(session, payment_id: str) -> bool:
    """Local record check: has this payment already been refunded
    (payment row flag, a SUCCEEDED refund row) or contested (an OPEN or
    LOST dispute row)? Used to block fulfillment of a payment.succeeded
    that arrived after its own refund/dispute (out-of-order delivery).
    PENDING refunds do not block — a later refund.updated decides."""
    pay_row = await session.get(WhopPayment, payment_id)
    if pay_row is not None and pay_row.refunded:
        return True
    refunds = (
        (await session.execute(select(WhopRefund).where(WhopRefund.payment_id == payment_id)))
        .scalars()
        .all()
    )
    if any(r.status == "succeeded" for r in refunds):
        return True
    disputes = (
        (await session.execute(select(WhopDispute).where(WhopDispute.payment_id == payment_id)))
        .scalars()
        .all()
    )
    if any(d.status in DISPUTE_OPEN_STATUSES or d.status == "lost" for d in disputes):
        return True
    return False


async def _payment_confirms_refund(client: WhopClient | None, payment_id: str | None) -> bool | None:
    """Retrieves the authoritative payment and returns True when it is
    refunded (refunded_at set, auto_refunded, or refunded amount > 0),
    False when it is not, and None when the answer could not be
    obtained (no client / retrieval failure)."""
    if client is None or not payment_id:
        return None
    try:
        payment_obj = await client.retrieve_payment(payment_id)
    except WhopApiError:
        return None
    refunded_at = payment_obj.get("refunded_at")
    auto_refunded = payment_obj.get("auto_refunded")
    refunded_amount = payment_obj.get("refunded_amount")
    refunded_flag = bool(refunded_at) or bool(auto_refunded)
    if isinstance(refunded_amount, dict):
        amount = refunded_amount.get("amount")
        if isinstance(amount, str):
            try:
                refunded_flag = refunded_flag or float(amount) > 0
            except ValueError:
                pass
    return refunded_flag


async def _revoke_entitlement(session, license_id: str, now, plan: WhopPlan | None = None) -> bool:
    """Revokes what THIS payment bought — scoped by the purchase's plan
    kind: a lifetime payment un-pays the license (redemption blocked);
    an AI payment expires the subscription only (the lifetime license
    on the same account is a separate purchase and stays). An unknown
    plan kind fails closed on BOTH. Returns True when something was
    revoked."""
    kind = plan.kind if plan is not None else None
    revoked = False
    if kind is None or kind == LIFETIME_KIND:
        lic = await session.get(License, license_id)
        if lic is not None and lic.source == "whop" and lic.paid:
            lic.paid = False
            revoked = True
    if kind is None or kind == AI_PREMIUM_KIND:
        sub = await session.get(Subscription, license_id)
        if sub is not None and sub.status != "expired":
            sub.status = "expired"
            sub.cancelled_at = now
            revoked = True
    return revoked


async def _restore_entitlement(
    session, license_id: str, now, client: WhopClient | None,
    plan: WhopPlan | None = None, payment_id: str | None = None,
) -> bool:
    """Restores an entitlement revoked by a refund/dispute, but ONLY on
    authoritative confirmation:

    - the payment must be retrieved and NOT be refunded anymore
      (refunds that failed/were canceled, disputes resolved for the
      account);
    - a lifetime purchase flips back to paid with its recorded catalog
      plan;
    - an AI subscription is re-derived from the authoritative
      MEMBERSHIP state (never guessed locally).

    Returns True when access was restored. Without a retrievable
    provider answer, nothing is restored (fail closed).

    The refund-state answer is about THE payment the refund/dispute
    reversed (``payment_id``), never "some payment of this license": a
    license can carry several payments (the lifetime purchase and AI
    subscription payments), and consulting the wrong one would restore
    an entitlement whose money is still refunded."""
    if payment_id is None:
        # no event payment: fall back to the license's payment of the
        # SAME plan kind being restored, newest first — never a payment
        # of the other kind
        rows = (
            (
                await session.execute(
                    select(WhopPayment)
                    .where(WhopPayment.license_id == license_id)
                    .order_by(WhopPayment.updated_at.desc())
                )
            )
            .scalars()
            .all()
        )
        wanted = plan.kind if plan is not None else None
        for row in rows:
            row_plan = plan_for_env(row.variant_id) if row.variant_id else None
            if wanted is None or (row_plan is not None and row_plan.kind == wanted):
                payment_id = row.payment_id
                break
    still_refunded = await _payment_confirms_refund(client, payment_id)
    if still_refunded is None and payment_id is None:
        # no payment on record at all — nothing to restore
        return False
    if still_refunded:
        return False  # the money is still gone — access stays revoked
    if still_refunded is None:
        # could not confirm: fail closed, keep the revoked state
        logger.warning(
            "cannot authoritatively confirm payment state for license %s — "
            "keeping revoked entitlement",
            license_id,
        )
        return False

    restored = False
    lic = await session.get(License, license_id)
    if lic is not None and lic.source == "whop" and not lic.paid and lic.plan_key:
        # restore the recorded catalog entitlement (lifetime purchases
        # only — an AI refund must not resurrect a license that this
        # payment never bought)
        from .whop_plans import plan_by_key

        lic_plan = plan_by_key(lic.plan_key)
        if lic_plan is not None and lic_plan.kind == LIFETIME_KIND:
            lic.paid = True
            lic.tier = lic_plan.tier
            lic.device_limit = lic_plan.device_limit
            restored = True
    sub = await session.get(Subscription, license_id)
    if sub is not None and client is not None and sub.whop_membership_id:
        try:
            membership_obj = await client.retrieve_membership(sub.whop_membership_id)
            auth_ev = _authoritative_event_from_object(membership_obj, sub.whop_membership_id)
            auth_ev.license_id = license_id
            plan = plan_for_env(auth_ev.variant_id) if auth_ev.variant_id else None
            if plan is not None and plan.kind == AI_PREMIUM_KIND:
                await _apply_membership(
                    session, sub, auth_ev, license_id, now, DEFAULT_ACCESS_DAYS, plan
                )
                restored = True
        except (WhopApiError, WhopEventError) as exc:
            logger.warning(
                "membership retrieval failed during restore for %s (%s) — "
                "subscription stays revoked",
                sub.whop_membership_id,
                exc,
            )
    return restored


async def apply_whop_event(
    session,
    ev: ParsedWhopEvent,
    now=None,
    client: WhopClient | None = None,
    provisional_period_days: int = DEFAULT_ACCESS_DAYS,
    expected_account_id: str | None = None,
) -> dict:
    """Applies a verified Whop event inside the caller's transaction.

    Returns the result dict for the endpoint's response. Raises
    UnmappedLicenseError for events that must map to a license but
    cannot — the caller answers 400 and the ledger insert rolls back
    (the id is not consumed), so Whop retries; acknowledging would
    silently drop a state change.
    """
    # 1) the serialization point — own the event id or bow out
    session.add(WebhookEvent(event_id=ev.event_id, event_type=ev.whop_type, provider="whop"))
    try:
        await session.flush()
    except IntegrityError:
        await session.rollback()
        return {"received": True, "duplicate": True, "applied": False, "type": ev.whop_type}

    now = utcnow() if now is None else now

    # 2) ACCOUNT GUARD: payment/refund/dispute objects carry the biz_
    # account they belong to. An event for another account is ledgered
    # with zero state changes (misdelivered webhook / shared secret).
    if ev.account_id and expected_account_id and ev.account_id != expected_account_id:
        logger.warning(
            "event %s (%s) belongs to account %r, expected %r — recorded without "
            "state change",
            ev.event_id,
            ev.whop_type,
            ev.account_id,
            expected_account_id,
        )
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": False,
            "foreign_account": True, "type": ev.whop_type,
        }

    # 3) REFUND events — the primary refund flow
    if ev.refund_id is not None:
        return await _apply_refund_event(session, ev, now, client)

    # 4) DISPUTE events — chargeback lifecycle
    if ev.dispute_id is not None:
        return await _apply_dispute_event(session, ev, now, client)

    # 5) PAYMENT events: records + notification state; lifetime
    # fulfillment happens ONLY on payment.succeeded for a catalog
    # lifetime plan
    if ev.payment_id is not None:
        license_id = await _resolve_license_for_payment(session, ev, client)
        fulfilled = False
        if ev.whop_type == "payment.succeeded" and ev.variant_id:
            plan = plan_for_env(ev.variant_id)
            if plan is not None and plan.kind == LIFETIME_KIND:
                if license_id is None:
                    # a paid lifetime purchase with no resolvable license
                    # must not be silently dropped — reject so Whop
                    # retries (the metadata/mapping should exist)
                    raise UnmappedLicenseError(
                        f"payment.succeeded for lifetime plan {ev.variant_id!r} "
                        "cannot be resolved to a license"
                    )
                fulfilled = await _apply_lifetime_purchase(session, ev, plan, license_id)
            elif plan is None:
                # a payment for a plan that is not in the catalog:
                # record-only (foreign product) — payment rows below
                logger.warning(
                    "payment %s for plan %r is not in the server catalog — "
                    "recorded without fulfillment",
                    ev.payment_id,
                    ev.variant_id,
                )
        await _upsert_payment_row(session, ev, license_id)
        refunded = await _record_payment_state(session, ev, license_id)
        await session.commit()
        return {
            "received": True, "duplicate": False,
            "applied": (refunded or fulfilled), "type": ev.whop_type,
        }

    # 6) non-membership record-only events (informational, unknown types)
    if ev.action != "apply":
        await session.commit()
        return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}

    # 7) PLAN AUTHORITY: what the purchase is comes ONLY from the plan
    # id the event carries, resolved against the server-side catalog.
    # An event for a plan that is not in the catalog (someone else's
    # product, or a misconfigured webhook) changes nothing —
    # acknowledged and ledgered so Whop stops retrying, never applied.
    plan = plan_for_env(ev.variant_id) if ev.variant_id else None
    if plan is None:
        logger.warning(
            "membership event for plan %r is not in the server catalog — "
            "recorded without state change (license metadata is never "
            "authoritative)",
            ev.variant_id,
        )
        await session.commit()
        return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}

    # 8) membership events — the authoritative AI-access transitions
    license_id = await _resolve_license_id(session, ev)
    if license_id is None:
        raise UnmappedLicenseError(
            f"{ev.whop_type} carries no license metadata and membership "
            f"{ev.membership_id!r} is not mapped"
        )

    sub = await session.get(Subscription, license_id)
    if sub is None:
        # foreign / incorrect license metadata: never create state for a
        # license that does not exist on this deployment — reject so the
        # provider retries and the misconfiguration is loud
        if await session.get(License, license_id) is None:
            raise UnmappedLicenseError(
                f"license {license_id!r} does not exist on this deployment"
            )

    # 8b) LIFETIME plans: membership events NEVER fulfill a one-time
    # purchase (that is payment.succeeded's job, per Whop's one-time
    # flow). They only record the membership↔license association so
    # payment/refund/dispute events can resolve the license.
    if plan.kind == LIFETIME_KIND:
        await _upsert_membership_mapping(session, ev, license_id)
        await session.commit()
        return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}

    if not _event_passes_ordering(sub, ev):
        # Order is uncertain. If the provider API is configured, fetch
        # the authoritative membership and let ITS version decide;
        # otherwise (or on retrieval failure) keep the local verdict.
        retrieved_applied = False
        if client is not None and ev.membership_id:
            try:
                membership_obj = await client.retrieve_membership(ev.membership_id)
                auth_ev = _authoritative_event_from_object(membership_obj, ev.membership_id)
                auth_ev.license_id = license_id
                if _event_passes_ordering(sub, auth_ev):
                    await _apply_membership(
                        session, sub, auth_ev, license_id, now, provisional_period_days, plan
                    )
                    retrieved_applied = True
            except (WhopApiError, WhopEventError) as exc:
                logger.warning(
                    "authoritative membership retrieval failed for %s (%s); keeping local verdict",
                    ev.membership_id,
                    exc,
                )
        if retrieved_applied:
            await session.commit()
            return {"received": True, "duplicate": False, "applied": True, "type": ev.whop_type}
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": False,
            "out_of_order": True, "type": ev.whop_type,
        }

    await _apply_membership(session, sub, ev, license_id, now, provisional_period_days, plan)
    await session.commit()
    return {"received": True, "duplicate": False, "applied": True, "type": ev.whop_type}


# ---------------------------------------------------------------- refunds


async def _apply_refund_event(
    session, ev: ParsedWhopEvent, now, client: WhopClient | None
) -> dict:
    """Refund lifecycle: SUCCEEDED revokes what the payment bought;
    FAILED/CANCELED may restore it — only after the authoritative
    payment confirms it is not refunded; PENDING/REQUIRES_ACTION (and
    unknown statuses) record only."""
    # resolve the license the refunded payment belongs to
    license_id: str | None = ev.license_id
    if license_id is None and ev.payment_id:
        row = await session.get(WhopPayment, ev.payment_id)
        if row is not None:
            license_id = row.license_id
    if license_id is None:
        license_id = await _resolve_license_for_payment(session, ev, client)
    if license_id is None:
        # record the refund itself even when the target is unknown
        await _upsert_refund_row(session, ev, None)
        await session.commit()
        logger.error(
            "refund %s for payment %s could not be resolved to a license — "
            "recorded without revocation (investigate the checkout metadata)",
            ev.refund_id,
            ev.payment_id,
        )
        return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}

    await _upsert_refund_row(session, ev, license_id)
    status = ev.refund_status
    if status == "succeeded":
        # the money is confirmed returned — revoke what THIS payment
        # bought, and mark the payment record refunded
        plan = await _resolve_plan_for_payment(session, ev, client)
        revoked = await _revoke_entitlement(session, license_id, now, plan)
        if ev.payment_id:
            row = await session.get(WhopPayment, ev.payment_id)
            if row is not None:
                row.refunded = True
                row.updated_at = now
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": revoked,
            "type": ev.whop_type,
        }
    if status in ("failed", "canceled"):
        # the refund did NOT go through: the entitlement MAY come back —
        # but only on authoritative confirmation that the payment is no
        # longer refunded (fail closed otherwise)
        restored = await _restore_entitlement(
            session, license_id, now, client,
            await _resolve_plan_for_payment(session, ev, client),
        )
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": restored,
            "type": ev.whop_type,
        }
    # pending / requires_action / unknown: the refund is in flight
    await session.commit()
    return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}


async def _upsert_refund_row(session, ev: ParsedWhopEvent, license_id: str | None) -> None:
    """Records the refund (rf_...) — one row per refund id."""
    row = await session.get(WhopRefund, ev.refund_id)
    if row is None:
        session.add(
            WhopRefund(
                refund_id=ev.refund_id,
                payment_id=ev.payment_id,
                license_id=license_id,
                status=ev.refund_status,
                amount=ev.payment_amount,
                updated_at=utcnow(),
            )
        )
    else:
        row.payment_id = ev.payment_id
        row.license_id = license_id
        row.status = ev.refund_status
        row.amount = ev.payment_amount
        row.updated_at = utcnow()


# --------------------------------------------------------------- disputes


async def _apply_dispute_event(
    session, ev: ParsedWhopEvent, now, client: WhopClient | None
) -> dict:
    """Dispute/chargeback lifecycle: OPEN states revoke immediately
    (fail closed — a contested charge must not keep granting access);
    WON/PREVENTED/WARNING_CLOSED resolve for the account and restore
    (after authoritative payment confirmation that it was not
    refunded); LOST is permanent: revoke and mark the payment
    refunded."""
    # resolve the license the disputed payment belongs to
    license_id: str | None = None
    if ev.payment_id:
        row = await session.get(WhopPayment, ev.payment_id)
        if row is not None:
            license_id = row.license_id
    if license_id is None:
        license_id = await _resolve_license_for_payment(session, ev, client)
    if license_id is None:
        await _upsert_dispute_row(session, ev, None)
        await session.commit()
        logger.error(
            "dispute %s for payment %s could not be resolved to a license — "
            "recorded without revocation (investigate the checkout metadata)",
            ev.dispute_id,
            ev.payment_id,
        )
        return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}

    await _upsert_dispute_row(session, ev, license_id)
    status = ev.dispute_status
    if status in DISPUTE_OPEN_STATUSES:
        # contested right now — revoke what this payment bought
        plan = await _resolve_plan_for_payment(session, ev, client)
        revoked = await _revoke_entitlement(session, license_id, now, plan)
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": revoked,
            "type": ev.whop_type,
        }
    if status == "lost":
        # the buyer won the chargeback: the money is gone — revoke
        # permanently and mark the payment refunded
        plan = await _resolve_plan_for_payment(session, ev, client)
        revoked = await _revoke_entitlement(session, license_id, now, plan)
        if ev.payment_id:
            row = await session.get(WhopPayment, ev.payment_id)
            if row is not None:
                row.refunded = True
                row.updated_at = now
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": revoked,
            "type": ev.whop_type,
        }
    if status in DISPUTE_RESOLVED_FOR_ACCOUNT:
        # resolved in the account's favor — restore what this payment
        # bought, on authoritative confirmation it was not refunded
        restored = await _restore_entitlement(
            session, license_id, now, client,
            await _resolve_plan_for_payment(session, ev, client),
        )
        await session.commit()
        return {
            "received": True, "duplicate": False, "applied": restored,
            "type": ev.whop_type,
        }
    # unknown status: recorded without state change (never guess)
    await session.commit()
    return {"received": True, "duplicate": False, "applied": False, "type": ev.whop_type}


async def _upsert_dispute_row(session, ev: ParsedWhopEvent, license_id: str | None) -> None:
    """Records the dispute (dspt_...) — one row per dispute id."""
    row = await session.get(WhopDispute, ev.dispute_id)
    if row is None:
        session.add(
            WhopDispute(
                dispute_id=ev.dispute_id,
                payment_id=ev.payment_id,
                license_id=license_id,
                status=ev.dispute_status,
                reason=ev.dispute_reason,
                updated_at=utcnow(),
            )
        )
    else:
        row.payment_id = ev.payment_id
        row.license_id = license_id
        row.status = ev.dispute_status
        row.reason = ev.dispute_reason
        row.updated_at = utcnow()


# --------------------------------------------------------------- membership


async def _apply_membership(
    session,
    sub: Subscription | None,
    ev: ParsedWhopEvent,
    license_id: str,
    now,
    provisional_period_days: int,
    plan: WhopPlan | None = None,
) -> None:
    """Creates or transitions the subscription row for an ordered,
    resolvable membership event. Records the membership mapping BEFORE
    any state is applied."""
    await _upsert_membership_mapping(session, ev, license_id)

    if sub is None:
        # a membership event for an account that has never purchased
        # locally: activated/updated are legitimate starts (Whop may
        # deliver them before any local record exists); non-granting
        # verdicts create nothing (no phantom rows)
        if ev.status in ("active", "cancelled"):
            expires = ev.expires_at
            if expires is None:
                # confirmed purchase with no reported period: fail
                # closed with a short window the next event corrects
                expires = now + timedelta(days=provisional_period_days)
            session.add(
                Subscription(
                    account_ref=license_id,
                    status=ev.status,
                    started_at=now,
                    expires_at=expires,
                    last_verified_at=now,
                    whop_membership_id=ev.membership_id,
                    whop_status=ev.raw_status,
                    whop_variant_id=ev.variant_id,
                    whop_last_event_created=ev.created,
                    whop_membership_updated_at=ev.membership_updated_at,
                    whop_user_id=ev.whop_user_id,
                    premium_level=plan.premium_level,
                    interval=plan.interval,
                    cancelled_at=now if ev.status == "cancelled" else None,
                )
            )
        # expired verdicts for unknown accounts: ledger only, no row
        return

    # existing subscription: apply the transition
    sub.status = ev.status
    if ev.expires_at is not None:
        sub.expires_at = ev.expires_at
    elif ev.status == "active" and (sub.expires_at is None or sub.expires_at < now):
        # active without a period and no unexpired paid-through on
        # file: short conservative window, corrected by the next event
        sub.expires_at = now + timedelta(days=provisional_period_days)
    sub.cancelled_at = now if ev.status == "cancelled" else None
    if ev.membership_id:
        sub.whop_membership_id = ev.membership_id
    if ev.variant_id:
        sub.whop_variant_id = ev.variant_id
    sub.whop_status = ev.raw_status
    sub.whop_last_event_created = ev.created
    sub.whop_membership_updated_at = ev.membership_updated_at
    sub.whop_user_id = ev.whop_user_id or sub.whop_user_id
    sub.premium_level = plan.premium_level or sub.premium_level
    sub.interval = plan.interval or sub.interval
    sub.last_verified_at = now
