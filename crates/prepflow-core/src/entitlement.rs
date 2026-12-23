//! Signed, non-expiring lifetime entitlements (PRD §6.10.1, §4.5).
//!
//! The licensing service signs the exact token schema from the PRD with
//! an Ed25519 private key; clients verify locally with the embedded
//! public key. The canonical byte string is compact JSON with fields in
//! a fixed order — the Python service (`services/licensing-api`) and
//! this crate produce identical bytes for the same payload, which the
//! golden-vector tests in both codebases prove.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, Result};

// Re-exported so clients verify tokens with the exact dependency version.
pub use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};

pub const PRODUCT: &str = "prepflow";

pub const LIFETIME_ENTITLEMENTS: &[&str] = &[
    "offline_transcription",
    "system_wide_dictation",
    "basic_cleanup",
    "custom_vocabulary",
    "transcription_history",
    "model_management",
];

pub const SUBSCRIPTION_ENTITLEMENTS: &[&str] = &[
    "ai_grammar",
    "ai_rewriting",
    "professional_tone",
    "advanced_conciseness",
    "custom_ai_instructions",
    "advanced_formatting",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TierInfo {
    pub code: &'static str,
    pub tier: u8,
    pub price_usd: u32,
    pub device_limit: u32,
}

/// AppSumo tier table (PRD §4.6). Illustrative prices for the lifetime deal.
pub const TIERS: &[TierInfo] = &[
    TierInfo {
        code: "SUMO-T1",
        tier: 1,
        price_usd: 39,
        device_limit: 1,
    },
    TierInfo {
        code: "SUMO-T2",
        tier: 2,
        price_usd: 59,
        device_limit: 2,
    },
    TierInfo {
        code: "SUMO-T3",
        tier: 3,
        price_usd: 79,
        device_limit: 3,
    },
    TierInfo {
        code: "SUMO-T4",
        tier: 4,
        price_usd: 99,
        device_limit: 5,
    },
];

/// Looks up a tier by redemption code (case-insensitive).
pub fn tier_by_code(code: &str) -> Option<&'static TierInfo> {
    let upper = code.trim().to_uppercase();
    TIERS.iter().find(|t| t.code == upper)
}

pub fn tier_by_number(tier: u8) -> Option<&'static TierInfo> {
    TIERS.iter().find(|t| t.tier == tier)
}

/// The payload portion of the entitlement token — field order defines the
/// canonical JSON form and MUST match the Python service exactly.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TokenPayload {
    pub product: String,
    pub license_id: String,
    pub tier: u8,
    pub device_limit: u32,
    pub lifetime_entitlements: Vec<String>,
    pub subscription_entitlements: Vec<String>,
    pub issued_at: String,
}

/// The full signed token: payload fields plus the detached signature
/// (base64url, no padding) over the canonical payload bytes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EntitlementToken {
    #[serde(flatten)]
    pub payload: TokenPayload,
    pub signature: String,
}

/// Canonical compact JSON bytes of a payload. `serde_json` preserves
/// struct field order and emits no spaces — byte-identical to the
/// service's `json.dumps(payload, separators=(",", ":"), ensure_ascii=False)`.
pub fn canonical_payload_bytes(payload: &TokenPayload) -> Vec<u8> {
    serde_json::to_vec(payload).expect("payload serializes")
}

pub fn sign_payload(payload: &TokenPayload, key: &SigningKey) -> String {
    let sig: Signature = key.sign(&canonical_payload_bytes(payload));
    URL_SAFE_NO_PAD.encode(sig.to_bytes())
}

/// Issues a token with the exact entitlement lists from the PRD.
pub fn issue(
    license_id: &str,
    tier: &TierInfo,
    issued_at_iso: &str,
    key: &SigningKey,
) -> EntitlementToken {
    let payload = TokenPayload {
        product: PRODUCT.to_string(),
        license_id: license_id.to_string(),
        tier: tier.tier,
        device_limit: tier.device_limit,
        lifetime_entitlements: LIFETIME_ENTITLEMENTS
            .iter()
            .map(|s| s.to_string())
            .collect(),
        subscription_entitlements: SUBSCRIPTION_ENTITLEMENTS
            .iter()
            .map(|s| s.to_string())
            .collect(),
        issued_at: issued_at_iso.to_string(),
    };
    EntitlementToken {
        signature: sign_payload(&payload, key),
        payload,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum VerifyError {
    BadSignature,
    ProductMismatch,
    TierOutOfRange,
    MalformedSignature,
}

impl std::fmt::Display for VerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VerifyError::BadSignature => write!(f, "signature mismatch"),
            VerifyError::ProductMismatch => write!(f, "product mismatch"),
            VerifyError::TierOutOfRange => write!(f, "tier out of range"),
            VerifyError::MalformedSignature => write!(f, "malformed signature encoding"),
        }
    }
}

/// Verifies a token locally — no network involved.
pub fn verify_token(
    token: &EntitlementToken,
    key: &VerifyingKey,
) -> std::result::Result<(), VerifyError> {
    if token.payload.product != PRODUCT {
        return Err(VerifyError::ProductMismatch);
    }
    if !(1..=4).contains(&token.payload.tier) {
        return Err(VerifyError::TierOutOfRange);
    }
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(token.signature.as_bytes())
        .map_err(|_| VerifyError::MalformedSignature)?;
    let sig_arr: [u8; 64] = sig_bytes
        .try_into()
        .map_err(|_| VerifyError::MalformedSignature)?;
    key.verify(
        &canonical_payload_bytes(&token.payload),
        &Signature::from_bytes(&sig_arr),
    )
    .map_err(|_| VerifyError::BadSignature)
}

/// Convenience wrapper used by the desktop app.
pub fn verify_token_str(token_json: &str, key: &VerifyingKey) -> Result<EntitlementToken> {
    let token: EntitlementToken = serde_json::from_str(token_json)
        .map_err(|e| CoreError::Entitlement(format!("invalid token: {e}")))?;
    verify_token(&token, key).map_err(|e| CoreError::Entitlement(e.to_string()))?;
    Ok(token)
}

/// Derives a deterministic keypair from a 32-byte seed (used by tests and
/// by deployments that pin a fixed key from an environment variable).
pub fn keypair_from_seed(seed: [u8; 32]) -> (SigningKey, VerifyingKey) {
    let signing = SigningKey::from_bytes(&seed);
    (signing.clone(), signing.verifying_key())
}

/* ---------------------------------------------------------------------- */
/* Epoch → ISO-8601 (UTC) without pulling a date-time dependency            */
/* ---------------------------------------------------------------------- */

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Parses the subset of ISO-8601 the licensing service emits:
/// `YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM|±HHMM]` → epoch milliseconds.
/// Returns None for anything else (callers treat it as "no date given"
/// rather than guessing).
pub fn epoch_ms_from_iso8601(s: &str) -> Option<i64> {
    let s = s.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let sep = bytes[10];
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    let num = |a: usize, b: usize| -> Option<i64> { s.get(a..b)?.parse::<i64>().ok() };
    let year = num(0, 4)?;
    let month = num(5, 7)? as u32;
    let day = num(8, 10)? as u32;
    let hour = num(11, 13)?;
    let minute = num(14, 16)?;
    let second = num(17, 19)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=60).contains(&second) {
        return None; // second == 60 is a leap second; 61+ is garbage
    }
    let mut rest = &s[19..];
    // optional fractional seconds (milli precision)
    let mut millis: i64 = 0;
    if rest.starts_with('.') {
        let end = rest[1..].find(|c: char| !c.is_ascii_digit()).map(|i| i + 1).unwrap_or(rest.len());
        let frac = &rest[1..end];
        if frac.is_empty() || frac.len() > 9 {
            return None;
        }
        let padded = format!("{frac:0<3}");
        millis = padded[..3].parse().ok()?;
        rest = &rest[end..];
    }
    // timezone: Z, +HH:MM, -HH:MM, +HHMM, or nothing (treated as UTC —
    // the service always emits Z)
    let offset_secs: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else {
        let sign = match rest.as_bytes()[0] {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let tail = &rest[1..];
        let (h, m) = if tail.len() == 5 && tail.as_bytes()[2] == b':' {
            (tail[..2].parse::<i64>().ok()?, tail[3..].parse::<i64>().ok()?)
        } else if tail.len() == 4 {
            (tail[..2].parse::<i64>().ok()?, tail[2..].parse::<i64>().ok()?)
        } else if tail.len() == 2 {
            (tail.parse::<i64>().ok()?, 0)
        } else {
            return None;
        };
        if !(0..=23).contains(&h) || !(0..=59).contains(&m) {
            return None;
        }
        sign * (h * 3600 + m * 60)
    };
    let days = days_from_civil(year, month, day);
    Some(((days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs) * 1000) + millis)
}

/// Converts epoch milliseconds to "YYYY-MM-DDTHH:MM:SSZ".
pub fn iso8601_utc(epoch_ms: i64) -> String {
    let secs = epoch_ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year,
        month,
        day,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEED: [u8; 32] = [7u8; 32];

    fn keys() -> (SigningKey, VerifyingKey) {
        keypair_from_seed(SEED)
    }

    fn sample_payload() -> TokenPayload {
        TokenPayload {
            product: PRODUCT.to_string(),
            license_id: "pf-0123abcd".to_string(),
            tier: 2,
            device_limit: 2,
            lifetime_entitlements: LIFETIME_ENTITLEMENTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
            subscription_entitlements: SUBSCRIPTION_ENTITLEMENTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
            issued_at: "2026-12-22T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn canonical_payload_is_compact_and_ordered() {
        // Byte-for-byte the form the Python service produces with
        // json.dumps(..., separators=(",", ":"), ensure_ascii=False)
        let payload = sample_payload();
        let canonical = String::from_utf8(canonical_payload_bytes(&payload)).unwrap();
        assert!(canonical
            .starts_with("{\"product\":\"prepflow\",\"license_id\":\"pf-0123abcd\",\"tier\":2,"));
        assert!(!canonical.contains(' '));
    }

    #[test]
    fn issue_and_verify_roundtrip() {
        let (signing, verifying) = keys();
        let token = issue("pf-test", &TIERS[1], "2026-12-22T00:00:00Z", &signing);
        assert!(verify_token(&token, &verifying).is_ok());
    }

    #[test]
    fn tampered_tier_is_rejected() {
        let (signing, verifying) = keys();
        let payload = sample_payload();
        let signature = sign_payload(&payload, &signing);
        let mut token = EntitlementToken { payload, signature };
        token.payload.tier = 4; // escalate
        assert_eq!(
            verify_token(&token, &verifying),
            Err(VerifyError::BadSignature)
        );
    }

    #[test]
    fn product_mismatch_is_rejected() {
        let (signing, verifying) = keys();
        let mut payload = sample_payload();
        payload.product = "not-prepflow".to_string();
        let signature = sign_payload(&payload, &signing);
        let token = EntitlementToken { payload, signature };
        assert_eq!(
            verify_token(&token, &verifying),
            Err(VerifyError::ProductMismatch)
        );
    }

    #[test]
    fn tier_out_of_range_is_rejected() {
        let (signing, verifying) = keys();
        let mut payload = sample_payload();
        payload.tier = 9;
        let token = EntitlementToken {
            payload: payload.clone(),
            signature: sign_payload(&payload, &signing),
        };
        assert_eq!(
            verify_token(&token, &verifying),
            Err(VerifyError::TierOutOfRange)
        );
    }

    #[test]
    fn wrong_key_is_rejected() {
        let (signing, _) = keys();
        let other = keypair_from_seed([9u8; 32]);
        let payload = sample_payload();
        let signature = sign_payload(&payload, &signing);
        let token = EntitlementToken { payload, signature };
        assert_eq!(
            verify_token(&token, &other.1),
            Err(VerifyError::BadSignature)
        );
    }

    #[test]
    fn token_json_roundtrip_preserves_signature() {
        let (signing, verifying) = keys();
        let token = issue(
            "pf-roundtrip",
            tier_by_code("SUMO-T3").unwrap(),
            "2026-12-22T08:00:00Z",
            &signing,
        );
        let json = serde_json::to_string(&token).unwrap();
        let parsed: EntitlementToken = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, token);
        assert!(verify_token(&parsed, &verifying).is_ok());
    }

    #[test]
    fn tier_lookup_is_case_insensitive() {
        assert_eq!(tier_by_code("sumo-t2").unwrap().tier, 2);
        assert!(tier_by_code("NOT-A-CODE").is_none());
        assert_eq!(tier_by_number(4).unwrap().device_limit, 5);
    }

    #[test]
    fn iso8601_known_values() {
        assert_eq!(iso8601_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso8601_utc(1_761_292_800_000), "2025-10-24T08:00:00Z");
    }

    #[test]
    fn iso8601_round_trips() {
        // iso8601_utc emits second resolution, so round-trip second-aligned
        // epochs; sub-second parsing is covered by parses_service_forms
        for ms in [0i64, 1_761_292_800_000, 1_800_000_000_000, 86_399_000, -1_000] {
            assert_eq!(epoch_ms_from_iso8601(&iso8601_utc(ms)), Some(ms), "ms={ms}");
        }
    }

    #[test]
    fn iso8601_parses_service_forms() {
        assert_eq!(epoch_ms_from_iso8601("2027-06-01T00:00:00Z"), epoch_ms_from_iso8601("2027-06-01T00:00:00"));
        assert_eq!(epoch_ms_from_iso8601("2027-06-01T02:00:00+02:00"), epoch_ms_from_iso8601("2027-06-01T00:00:00Z"));
        assert_eq!(epoch_ms_from_iso8601("2027-06-01T00:00:00.500Z"), Some(epoch_ms_from_iso8601("2027-06-01T00:00:00Z").unwrap() + 500));
        assert_eq!(epoch_ms_from_iso8601("2027-06-01 00:00:00Z"), epoch_ms_from_iso8601("2027-06-01T00:00:00Z"));
    }

    #[test]
    fn iso8601_rejects_garbage() {
        for bad in [
            "", "not-a-date", "2027-6-01T00:00:00Z", "2027-13-01T00:00:00Z",
            "2027-06-32T00:00:00Z", "2027-06-01T25:00:00Z", "2027-06-01T00:00:00+25:00",
            "2027-06-01", "2027-06-01T00:00:00.", "2027-06-01T00:00:00+X",
        ] {
            assert!(epoch_ms_from_iso8601(bad).is_none(), "should reject {bad:?}");
        }
    }

    /// Golden vector generated by the Python licensing service
    /// (services/licensing-api, ed25519 seed [7u8;32]). Proves the two
    /// implementations produce and accept byte-identical canonical
    /// payloads and signatures — the same vector is asserted there.
    #[test]
    fn golden_vector_from_python_service() {
        let (_, verifying) = keypair_from_seed([7u8; 32]);
        let payload = TokenPayload {
            product: PRODUCT.to_string(),
            license_id: "pf-golden".to_string(),
            tier: 2,
            device_limit: 2,
            lifetime_entitlements: LIFETIME_ENTITLEMENTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
            subscription_entitlements: SUBSCRIPTION_ENTITLEMENTS
                .iter()
                .map(|s| s.to_string())
                .collect(),
            issued_at: "2026-12-22T00:00:00Z".to_string(),
        };
        // canonical bytes must match the service's json.dumps(..., separators=(",",":"), ensure_ascii=False)
        let expected_canonical = r#"{"product":"prepflow","license_id":"pf-golden","tier":2,"device_limit":2,"lifetime_entitlements":["offline_transcription","system_wide_dictation","basic_cleanup","custom_vocabulary","transcription_history","model_management"],"subscription_entitlements":["ai_grammar","ai_rewriting","professional_tone","advanced_conciseness","custom_ai_instructions","advanced_formatting"],"issued_at":"2026-12-22T00:00:00Z"}"#;
        assert_eq!(
            String::from_utf8(canonical_payload_bytes(&payload)).unwrap(),
            expected_canonical
        );
        let token = EntitlementToken {
            payload,
            signature: "n3t_m7uV6pTK-YjRcTcNOeX1LAJvPNwcRetZu0gos3uKailvPSe6lUfiUZ_b1vzRnGzOKJros4MvWmtBmZTwDw".to_string(),
        };
        assert!(
            verify_token(&token, &verifying).is_ok(),
            "Python-signed token must verify in Rust"
        );
    }
}
