"""Ed25519 entitlement signing — byte-identical with the Rust client
(crates/prepflow-core/src/entitlement.rs).

The canonical form is compact JSON with fields in a fixed order:

    {"product":"prepflow","license_id":...,"tier":...,"device_limit":...,
     "lifetime_entitlements":[...],"subscription_entitlements":[...],
     "issued_at":...}

ed25519 is deterministic (RFC 8032), so the signature for a given seed and
message is identical across OpenSSL, libsodium (PyNaCl) and ed25519-dalek.
The Rust crate's `golden_vector_from_python_service` test pins this with
a shared signature vector; this module's tests assert the same vector.
"""

from __future__ import annotations

import base64
import json
from typing import Any, Dict, List

import nacl.exceptions
import nacl.signing

PRODUCT = "prepflow"

LIFETIME_ENTITLEMENTS: List[str] = [
    "offline_transcription",
    "system_wide_dictation",
    "basic_cleanup",
    "custom_vocabulary",
    "transcription_history",
    "model_management",
]

SUBSCRIPTION_ENTITLEMENTS: List[str] = [
    "ai_grammar",
    "ai_rewriting",
    "professional_tone",
    "advanced_conciseness",
    "custom_ai_instructions",
    "advanced_formatting",
]

TIERS: Dict[str, Dict[str, int]] = {
    "SUMO-T1": {"tier": 1, "price_usd": 39, "device_limit": 1},
    "SUMO-T2": {"tier": 2, "price_usd": 59, "device_limit": 2},
    "SUMO-T3": {"tier": 3, "price_usd": 79, "device_limit": 3},
    "SUMO-T4": {"tier": 4, "price_usd": 99, "device_limit": 5},
}


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def signing_key_of(seed: bytes) -> nacl.signing.SigningKey:
    return nacl.signing.SigningKey(seed)


def public_key_of(seed: bytes) -> str:
    return b64url_encode(signing_key_of(seed).verify_key.encode())


def build_payload(license_id: str, tier: int, device_limit: int, issued_at: str) -> Dict[str, Any]:
    """Payload with fields in the exact PRD schema order."""
    return {
        "product": PRODUCT,
        "license_id": license_id,
        "tier": tier,
        "device_limit": device_limit,
        "lifetime_entitlements": LIFETIME_ENTITLEMENTS,
        "subscription_entitlements": SUBSCRIPTION_ENTITLEMENTS,
        "issued_at": issued_at,
    }


def canonical_bytes(payload: Dict[str, Any]) -> bytes:
    """Compact, ordered JSON — must match serde_json's output byte-for-byte."""
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def issue_token(license_id: str, tier: int, device_limit: int, issued_at: str, seed: bytes) -> Dict[str, Any]:
    """Returns the full signed token (payload + detached base64url signature)."""
    payload = build_payload(license_id, tier, device_limit, issued_at)
    signature = signing_key_of(seed).sign(canonical_bytes(payload)).signature
    token = dict(payload)
    token["signature"] = b64url_encode(bytes(signature))
    return token


def verify_token(token: Dict[str, Any], public_key: bytes) -> None:
    """Raises ValueError when the token is malformed or not trustworthy.

    `public_key` is the 32-byte raw ed25519 public key.
    """
    if token.get("product") != PRODUCT:
        raise ValueError("product mismatch")
    tier = token.get("tier")
    if not isinstance(tier, int) or isinstance(tier, bool) or not 1 <= tier <= 4:
        raise ValueError("tier out of range")
    signature = token.get("signature")
    if not isinstance(signature, str) or not signature:
        raise ValueError("missing signature")
    payload = {k: token[k] for k in token if k != "signature"}
    try:
        nacl.signing.VerifyKey(public_key).verify(canonical_bytes(payload), b64url_decode(signature))
    except nacl.exceptions.BadSignatureError as exc:
        raise ValueError("signature mismatch") from exc
