//! Licensing client (feature "network"). Redeems AppSumo codes against the
//! licensing service, verifies entitlement tokens locally with the
//! embedded public key (offline-first, PRD §9.5), and tracks the separate
//! AI subscription with a cached, grace-aware state.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use prepflow_core::entitlement::{self, EntitlementToken, Signature, Verifier, VerifyingKey};
use prepflow_core::license::{ai_gate, GateDecision, SubStatus, SubscriptionRecord};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::state::AppState;

/// PUBLIC KEY of the licensing service (ed25519, base64url). In production
/// this is fixed per release; `license_status` also refreshes it from
/// /v1/licenses/public-key when online.
pub const EMBEDDED_PUBLIC_KEY_B64: &str = "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw";

/// Default licensing service base URL (overridable in settings).
pub const DEFAULT_API_BASE: &str = "https://licensing.prepflow.example";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CachedLicense {
    pub token: Option<EntitlementToken>,
    pub activated_at_ms: Option<i64>,
    pub last_verified_ms: Option<i64>,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LicenseStatus {
    pub licensed: bool,
    pub tier: u8,
    pub device_limit: u32,
    pub license_id: Option<String>,
    pub subscription: GateDecision,
    pub subscription_record: SubscriptionRecord,
}

fn cache_path(state: &AppState) -> PathBuf {
    state.data_dir.join("license.json")
}

fn subscription_path(state: &AppState) -> PathBuf {
    state.data_dir.join("subscription.json")
}

pub fn load_cache(state: &AppState) -> CachedLicense {
    std::fs::read_to_string(cache_path(state))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_cache(state: &AppState, cache: &CachedLicense) {
    if let Ok(json) = serde_json::to_string_pretty(cache) {
        let _ = std::fs::write(cache_path(state), json);
    }
}

pub fn load_subscription(state: &AppState) -> SubscriptionRecord {
    std::fs::read_to_string(subscription_path(state))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_subscription(state: &AppState, sub: &SubscriptionRecord) {
    if let Ok(json) = serde_json::to_string_pretty(sub) {
        let _ = std::fs::write(subscription_path(state), json);
    }
}

/// Verifies the cached token locally against the embedded public key.
pub fn verify_cached(cache: &CachedLicense) -> bool {
    let key_bytes = match URL_SAFE_NO_PAD.decode(EMBEDDED_PUBLIC_KEY_B64) {
        Ok(k) => k,
        Err(_) => return false,
    };
    let key_arr: [u8; 32] = match key_bytes.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let verifying = match VerifyingKey::from_bytes(&key_arr) {
        Ok(v) => v,
        Err(_) => return false,
    };
    match &cache.token {
        Some(token) => verify_token_with(token, &verifying),
        None => false,
    }
}

/// The licensing service base URL: the user's setting overrides the
/// compiled-in default (used for development and self-hosted instances).
pub fn api_base(state: &AppState) -> String {
    let configured = state.settings.read().licensing_api_url.trim().to_string();
    if configured.is_empty() {
        DEFAULT_API_BASE.to_string()
    } else {
        configured.trim_end_matches('/').to_string()
    }
}

fn verify_token_with(token: &EntitlementToken, key: &VerifyingKey) -> bool {
    prepflow_entitlement_verify(token, key)
}

// prepflow-core exposes verification; keep a thin local alias.
fn prepflow_entitlement_verify(token: &EntitlementToken, key: &VerifyingKey) -> bool {
    token_payload_verify(token, key)
}

fn token_payload_verify(token: &EntitlementToken, key: &VerifyingKey) -> bool {
    // canonical bytes + signature check, same rules as the service
    let bytes = entitlement::canonical_payload_bytes(&token.payload);
    match URL_SAFE_NO_PAD.decode(token.signature.as_bytes()) {
        Ok(sig) => match sig.try_into() {
            Ok(arr) => key.verify(&bytes, &Signature::from_bytes(&arr)).is_ok(),
            Err(_) => false,
        },
        Err(_) => false,
    }
}

#[cfg(feature = "network")]
pub async fn redeem(state: &AppState, code: &str) -> Result<EntitlementToken, String> {
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/v1/licenses/redeem", api_base(state)))
        .json(&serde_json::json!({
            "code": code,
            "device_id": state.device_id,
            "device_name": whoami(),
        }))
        .send()
        .await
        .map_err(|e| {
            format!("network failure — this is temporary and core features keep working: {e}")
        })?;
    if !resp.status().is_success() {
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        return Err(body["message"]
            .as_str()
            .unwrap_or("redemption failed")
            .to_string());
    }
    let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let token: EntitlementToken = serde_json::from_value(body["token"].clone())
        .map_err(|e| format!("malformed token: {e}"))?;
    // Trust nothing the network says: the token must carry a signature from
    // the service's pinned key before it is cached as a license.
    if !verify_cached(&CachedLicense {
        token: Some(token.clone()),
        ..Default::default()
    }) {
        return Err("the service returned a token that does not verify against the pinned key — refusing to activate".into());
    }
    let cache = CachedLicense {
        token: Some(token.clone()),
        activated_at_ms: Some(now_ms()),
        last_verified_ms: Some(now_ms()),
        device_id: state.device_id.clone(),
    };
    save_cache(state, &cache);
    Ok(token)
}

#[cfg(not(feature = "network"))]
pub async fn redeem(_state: &AppState, _code: &str) -> Result<EntitlementToken, String> {
    Err("This build was compiled without network features.".into())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(feature = "network")]
fn whoami() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "device".into())
}

/// Full status for the License page. `network_ok` must reflect a REAL
/// attempt to reach the service (see `sync_subscription`) — the offline
/// grace window only exists if this flag is honest.
pub fn status_with(state: &AppState, network_ok: bool) -> LicenseStatus {
    let cache = load_cache(state);
    let valid = verify_cached(&cache);
    let sub = load_subscription(state);
    let now = now_ms();
    let gate = ai_gate(&sub, now, network_ok);
    LicenseStatus {
        licensed: valid,
        tier: cache.token.as_ref().map(|t| t.payload.tier).unwrap_or(0),
        device_limit: cache
            .token
            .as_ref()
            .map(|t| t.payload.device_limit)
            .unwrap_or(0),
        license_id: cache.token.map(|t| t.payload.license_id),
        subscription: gate,
        subscription_record: sub,
    }
}

/// The account reference the subscription is stored under on the service:
/// the license id of the activated entitlement (same rule as the browser
/// companion).
pub fn subscription_account_ref(cache: &CachedLicense) -> Option<String> {
    cache.token.as_ref().map(|t| t.payload.license_id.clone())
}

/// Merges a service subscription-state response into the local record.
/// Pure — unit-tested without Tauri. Returns true when the response was
/// understood and applied (and `last_verified_ms` refreshed).
///
/// `status` is the service's lowercase status; `expires_at` its optional
/// ISO-8601 "paid until" timestamp.
pub fn merge_subscription_response(
    sub: &mut SubscriptionRecord,
    status: &str,
    expires_at: Option<&str>,
    now_ms_val: i64,
) -> bool {
    use prepflow_core::entitlement::epoch_ms_from_iso8601;
    match status {
        "active" | "cancelled" | "expired" | "none" => {}
        _ => return false,
    }
    let expires = expires_at.and_then(epoch_ms_from_iso8601);
    match status {
        "none" => {
            // the service is authoritative: no subscription means no
            // subscription — the local record is reset, not kept
            *sub = SubscriptionRecord::default();
        }
        "active" => {
            sub.status = SubStatus::Active;
            if let Some(e) = expires {
                sub.expires_at_ms = Some(e);
            }
        }
        "cancelled" => {
            sub.status = SubStatus::Cancelled;
            // cancelled keeps the paid period: expiry only moves when the
            // service states one
            if let Some(e) = expires {
                sub.expires_at_ms = Some(e);
            }
        }
        "expired" => {
            sub.status = SubStatus::Expired;
            if let Some(e) = expires {
                sub.expires_at_ms = Some(e);
            }
        }
        _ => unreachable!(),
    }
    // a definitive answer from the service counts as a verification
    // touch, regardless of what it said
    sub.last_verified_ms = Some(now_ms_val);
    true
}

/// Validates a verification response BEFORE it is trusted: it must be a
/// JSON object whose `account_ref` echoes the requested one and whose
/// `status` is a string; `expires_at`, when present, must be a string or
/// null. Malformed, foreign, or partial responses return None — the
/// caller treats them like an outage, so they never count as successful
/// verification and the offline grace clock is unaffected.
pub fn parse_subscription_response(
    body: &serde_json::Value,
    account_ref: &str,
) -> Option<(String, Option<String>)> {
    let obj = body.as_object()?;
    let echoed = obj.get("account_ref")?.as_str()?;
    if echoed != account_ref {
        // a response for a different account is not this account's verdict
        return None;
    }
    let status = obj.get("status")?.as_str()?.to_string();
    let expires = match obj.get("expires_at") {
        None => None,
        Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) => Some(s.clone()),
        // a non-string expiry means the payload is malformed → distrust it
        Some(_) => return None,
    };
    Some((status, expires))
}


// ----------------------- Whop checkout (plan catalog) --------------------

/// One catalog plan from GET /v1/plans (keys/names/kinds only — the
/// service never exposes provider-side plan ids to clients).
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct PlanInfo {
    pub key: String,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub tier: Option<i32>,
    #[serde(default)]
    pub device_limit: Option<i32>,
    #[serde(default)]
    pub premium_level: Option<String>,
    #[serde(default)]
    pub interval: Option<String>,
}

/// A hosted Whop checkout created by the service. The URL opens Whop's
/// page; ONLY the verified webhook grants the entitlement — never the
/// redirect. `license_code` is set for lifetime (one-time) purchases:
/// the pending code redeems once payment is confirmed.
#[derive(serde::Serialize, Clone, Debug)]
pub struct CheckoutInfo {
    pub plan: String,
    pub purchase_url: String,
    pub checkout_id: Option<String>,
    pub license_code: Option<String>,
}

/// Validates a checkout response: the plan must be echoed back, the URL
/// must be an http(s) string. Malformed provider/service responses are
/// errors, never "probably fine".
#[cfg(any(feature = "network", test))]
fn parse_checkout_response(body: &serde_json::Value, plan: &str) -> Result<CheckoutInfo, String> {
    let obj = body.as_object().ok_or("malformed checkout response")?;
    let echoed = obj.get("plan").and_then(|v| v.as_str()).ok_or("malformed checkout response: no plan")?;
    if echoed != plan {
        return Err(format!("checkout plan mismatch: asked for {plan}, got {echoed}"));
    }
    let url = obj.get("purchase_url").and_then(|v| v.as_str()).ok_or("malformed checkout response: no purchase_url")?;
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("malformed checkout response: purchase_url is not a URL".into());
    }
    let checkout_id = obj.get("checkout_id").and_then(|v| v.as_str()).map(|s| s.to_string());
    let license_code = obj.get("license_code").and_then(|v| v.as_str()).map(|s| s.to_string());
    Ok(CheckoutInfo { plan: plan.to_string(), purchase_url: url.to_string(), checkout_id, license_code })
}

#[cfg(feature = "network")]
pub async fn fetch_plans(state: &AppState) -> Result<Vec<PlanInfo>, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .unwrap_or_default();
    let resp = client
        .get(format!("{}/v1/plans", api_base(state)))
        .send()
        .await
        .map_err(|e| format!("network failure — plan list unavailable: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("plan list unavailable (HTTP {})", resp.status()));
    }
    let plans: Vec<PlanInfo> = resp
        .json()
        .await
        .map_err(|_| "malformed plan list response".to_string())?;
    if plans.is_empty() || plans.iter().any(|p| p.key.is_empty() || p.kind.is_empty()) {
        return Err("malformed plan list response".into());
    }
    Ok(plans)
}

#[cfg(not(feature = "network"))]
pub async fn fetch_plans(_state: &AppState) -> Result<Vec<PlanInfo>, String> {
    Err("This build was compiled without network features.".into())
}

/// AI Premium checkout: entitlement-authenticated — the token OWNS the
/// account_ref it sends. The purchase_url opens Whop's hosted page; the
/// membership webhook (never the redirect) activates access.
#[cfg(feature = "network")]
pub async fn create_checkout(state: &AppState, plan: &str) -> Result<CheckoutInfo, String> {
    let cache = load_cache(state);
    let account_ref = subscription_account_ref(&cache)
        .ok_or("no license activated — AI Premium extends an activated license")?;
    let token = cache.token.ok_or("no license activated")?;
    let token_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_string(&token).unwrap_or_default());
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .unwrap_or_default();
    let resp = client
        .post(format!("{}/v1/subscriptions/checkout", api_base(state)))
        .header("Authorization", format!("Bearer {token_b64}"))
        .json(&serde_json::json!({ "account_ref": account_ref, "plan": plan }))
        .send()
        .await
        .map_err(|e| format!("network failure — checkout unavailable: {e}"))?;
    if !resp.status().is_success() {
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        return Err(body["message"].as_str().unwrap_or("checkout failed").to_string());
    }
    let body: serde_json::Value = resp.json().await.map_err(|_| "malformed checkout response".to_string())?;
    let info = parse_checkout_response(&body, plan)?;
    Ok(CheckoutInfo { license_code: None, ..info }) // AI plans never carry a license code
}

#[cfg(not(feature = "network"))]
pub async fn create_checkout(_state: &AppState, _plan: &str) -> Result<CheckoutInfo, String> {
    Err("This build was compiled without network features.".into())
}

/// Lifetime (one-time) checkout: unauthenticated (new buyers hold no
/// token). The service provisions a PENDING license and returns its
/// code with the purchase URL; the code redeems only after the verified
/// webhook confirms payment.
#[cfg(feature = "network")]
pub async fn lifetime_checkout(state: &AppState, plan: &str) -> Result<CheckoutInfo, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .unwrap_or_default();
    let resp = client
        .post(format!("{}/v1/checkout/lifetime", api_base(state)))
        .json(&serde_json::json!({ "plan": plan }))
        .send()
        .await
        .map_err(|e| format!("network failure — checkout unavailable: {e}"))?;
    if !resp.status().is_success() {
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        return Err(body["message"].as_str().unwrap_or("checkout failed").to_string());
    }
    let body: serde_json::Value = resp.json().await.map_err(|_| "malformed checkout response".to_string())?;
    let info = parse_checkout_response(&body, plan)?;
    if info.license_code.as_deref().map(str::is_empty).unwrap_or(true) {
        return Err("malformed checkout response: lifetime purchase carries no license code".into());
    }
    Ok(info)
}

#[cfg(not(feature = "network"))]
pub async fn lifetime_checkout(_state: &AppState, _plan: &str) -> Result<CheckoutInfo, String> {
    Err("This build was compiled without network features.".into())
}

/// Verifies the subscription against the licensing service and refreshes
/// the local record. Returns whether the verification SUCCEEDED — the
/// caller feeds this into `ai_gate` as `network_ok`, which is what makes
/// the offline grace window real instead of decorative.
///
/// Success requires a definitive, well-formed, account-matching answer
/// (any known status, including a definitive "none"); only then is the
/// record updated. Malformed or unknown-status responses, HTTP errors
/// (5xx/401/403) and unreachable hosts all return false with the record
/// untouched — the 72-hour grace window applies on the LAST successful
/// verification, never on a failed one.
#[cfg(feature = "network")]
pub async fn sync_subscription(state: &AppState) -> bool {
    let cache = load_cache(state);
    let Some(account_ref) = subscription_account_ref(&cache) else {
        // no license → no subscription to verify; the network is not the
        // limiting factor for a gate decision
        return true;
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .unwrap_or_default();
    let url = format!("{}/v1/subscriptions/{account_ref}", api_base(state));
    // entitlement-authenticated: the subscription routes require a valid
    // token that owns the account
    let auth = cache
        .token
        .as_ref()
        .map(|t| URL_SAFE_NO_PAD.encode(serde_json::to_string(t).unwrap_or_default()))
        .map(|b64| format!("Bearer {b64}"));
    let mut req = client.get(&url);
    if let Some(header) = auth {
        req = req.header("Authorization", header);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(_) => return false,
    };
    if !resp.status().is_success() {
        // 5xx / auth errors are outages, not verdicts — grace applies
        return false;
    }
    let body: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return false,
    };
    // malformed / foreign / partial payloads are never a verification
    let Some((status, expires)) = parse_subscription_response(&body, &account_ref) else {
        return false;
    };
    let mut sub = load_subscription(state);
    if !merge_subscription_response(&mut sub, &status, expires.as_deref(), now_ms()) {
        // unknown status: the answer is not a verdict, the record stays
        // untouched and the grace window keeps running on the last real
        // verification
        return false;
    }
    save_subscription(state, &sub);
    true
}

#[cfg(not(feature = "network"))]
pub async fn sync_subscription(_state: &AppState) -> bool {
    // without the network feature there is no service to reach; the gate
    // falls back to the cached record with no fresh verification
    false
}

/// The subscription record as the client keeps it (status transitions from
/// the service are reflected here; offline clients keep the cached copy
/// and rely on the grace window).
pub fn set_subscription_active(state: &AppState, days: i64) {
    let now = now_ms();
    let sub = SubscriptionRecord {
        status: SubStatus::Active,
        started_at_ms: Some(now),
        expires_at_ms: Some(now + days * 86_400_000),
        last_verified_ms: Some(now),
    };
    save_subscription(state, &sub);
}

pub fn set_subscription_cancelled(state: &AppState) {
    let mut sub = load_subscription(state);
    if sub.status == SubStatus::None {
        return;
    }
    sub.status = SubStatus::Cancelled;
    save_subscription(state, &sub);
}

#[cfg(test)]
mod tests {
    use super::*;
    use prepflow_core::entitlement::epoch_ms_from_iso8601;

    const NOW: i64 = 1_800_000_000_000;

    fn base_active() -> SubscriptionRecord {
        SubscriptionRecord {
            status: SubStatus::Active,
            started_at_ms: Some(NOW - 1000),
            expires_at_ms: Some(NOW + 30 * 86_400_000),
            last_verified_ms: Some(NOW - 80 * 3_600_000), // stale: 80h ago, beyond the 72h grace window
        }
    }

    #[test]
    fn merge_active_refreshes_verification_and_expiry() {
        let mut sub = base_active();
        assert!(merge_subscription_response(&mut sub, "active", Some("2027-06-01T00:00:00Z"), NOW));
        assert_eq!(sub.status, SubStatus::Active);
        assert_eq!(sub.expires_at_ms, epoch_ms_from_iso8601("2027-06-01T00:00:00Z"));
        assert_eq!(sub.last_verified_ms, Some(NOW));
    }

    #[test]
    fn merge_cancelled_keeps_paid_period_when_no_expiry_given() {
        let mut sub = base_active();
        let before = sub.expires_at_ms;
        assert!(merge_subscription_response(&mut sub, "cancelled", None, NOW));
        assert_eq!(sub.status, SubStatus::Cancelled);
        assert_eq!(sub.expires_at_ms, before); // access until period end
        assert_eq!(sub.last_verified_ms, Some(NOW));
    }

    #[test]
    fn merge_expired_applies_pause() {
        let mut sub = base_active();
        assert!(merge_subscription_response(&mut sub, "expired", Some("2026-01-01T00:00:00Z"), NOW));
        assert_eq!(sub.status, SubStatus::Expired);
        assert_eq!(sub.last_verified_ms, Some(NOW));
    }

    #[test]
    fn merge_none_resets_record_definitively() {
        let mut sub = base_active();
        assert!(merge_subscription_response(&mut sub, "none", None, NOW));
        assert_eq!(sub.status, SubStatus::None);
        assert_eq!(sub.expires_at_ms, None);
    }

    #[test]
    fn merge_bad_status_is_rejected_not_guessed() {
        let mut sub = base_active();
        let snapshot = sub.clone();
        assert!(!merge_subscription_response(&mut sub, "paused", None, NOW));
        assert_eq!(sub, snapshot); // untouched
    }

    #[test]
    fn merge_bad_timestamp_keeps_previous_expiry() {
        let mut sub = base_active();
        let before = sub.expires_at_ms;
        assert!(merge_subscription_response(&mut sub, "active", Some("not-a-date"), NOW));
        assert_eq!(sub.expires_at_ms, before);
    }

    #[test]
    fn offline_gate_enforces_grace_after_real_merge() {
        // the regression this fixes: network_ok must be honest. Stale
        // verification (80 h, beyond the 72 h window) + unreachable service
        // → Unverified, refused.
        let sub = base_active();
        let gate = prepflow_core::license::ai_gate(&sub, NOW, false);
        assert!(!gate.allowed);
        assert_eq!(gate.state, prepflow_core::license::GateState::Unverified);

        // after a successful sync (last_verified = NOW), offline still
        // allows within the 72 h window
        let mut fresh = base_active();
        fresh.last_verified_ms = Some(NOW);
        let gate = prepflow_core::license::ai_gate(&fresh, NOW, false);
        assert!(gate.allowed);
        assert_eq!(gate.state, prepflow_core::license::GateState::Grace);
    }

    #[test]
    fn account_ref_follows_license_id() {
        let mut cache = CachedLicense::default();
        assert!(subscription_account_ref(&cache).is_none());
        use prepflow_core::entitlement::TokenPayload;
        cache.token = Some(EntitlementToken {
            payload: TokenPayload {
                product: "prepflow".into(),
                license_id: "pf-abc".into(),
                tier: 2,
                device_limit: 2,
                lifetime_entitlements: vec![],
                subscription_entitlements: vec![],
                issued_at: "2026-12-23T00:00:00Z".into(),
            },
            signature: "sig".into(),
        });
        assert_eq!(subscription_account_ref(&cache).as_deref(), Some("pf-abc"));
    }
}

#[cfg(test)]
mod response_validation_tests {
    use super::*;

    fn body(json: &str) -> serde_json::Value {
        serde_json::from_str(json).expect("fixture json")
    }

    #[test]
    fn parse_accepts_wellformed_response() {
        let v = body(
            r#"{"account_ref":"pf-1","status":"active","expires_at":"2027-06-01T00:00:00Z","allowed":true}"#,
        );
        let (status, expires) = parse_subscription_response(&v, "pf-1").expect("valid");
        assert_eq!(status, "active");
        assert_eq!(expires.as_deref(), Some("2027-06-01T00:00:00Z"));
    }

    #[test]
    fn parse_accepts_null_expiry_and_minimal_none() {
        let v = body(r#"{"account_ref":"pf-1","status":"none","expires_at":null}"#);
        let (status, expires) = parse_subscription_response(&v, "pf-1").expect("valid");
        assert_eq!(status, "none");
        assert_eq!(expires, None);
    }

    #[test]
    fn parse_rejects_foreign_account_ref() {
        let v = body(r#"{"account_ref":"pf-SOMEONE-ELSE","status":"active"}"#);
        assert!(parse_subscription_response(&v, "pf-1").is_none());
    }

    #[test]
    fn parse_rejects_missing_fields() {
        // no account_ref
        assert!(parse_subscription_response(&body(r#"{"status":"active"}"#), "pf-1").is_none());
        // no status
        assert!(parse_subscription_response(&body(r#"{"account_ref":"pf-1"}"#), "pf-1").is_none());
    }

    #[test]
    fn parse_rejects_non_string_fields() {
        // non-string status (a proxy returning {"status": true})
        assert!(parse_subscription_response(&body(r#"{"account_ref":"pf-1","status":1}"#), "pf-1").is_none());
        // non-string expiry — malformed payload, distrusted whole
        assert!(parse_subscription_response(
            &body(r#"{"account_ref":"pf-1","status":"active","expires_at":42}"#),
            "pf-1"
        )
        .is_none());
    }

    #[test]
    fn parse_rejects_non_object_bodies() {
        for junk in [r#""active""#, "42", "true", r#"[{"status":"active"}]"#, "null"] {
            assert!(parse_subscription_response(&body(junk), "pf-1").is_none(), "junk={junk}");
        }
    }

    #[test]
    fn unknown_status_response_never_counts_as_verification() {
        // the full pipeline contract the sync enforces: a syntactically
        // valid response with an unknown status must not touch the record
        // or refresh last_verified (grace keeps running on the old clock)
        let mut sub = SubscriptionRecord {
            status: SubStatus::Active,
            started_at_ms: Some(1),
            expires_at_ms: Some(9_000_000_000_000),
            last_verified_ms: Some(1_800_000_000_000 - 80 * 3_600_000), // stale, 80h
        };
        let before = sub.clone();
        assert!(!merge_subscription_response(&mut sub, "paused", None, 1_800_000_000_000));
        assert_eq!(sub, before);
        // offline + stale → refused (unverified), not forever-active
        let gate = prepflow_core::license::ai_gate(&sub, 1_800_000_000_000, false);
        assert!(!gate.allowed);
        assert_eq!(gate.state, prepflow_core::license::GateState::Unverified);
    }
}

#[cfg(test)]
mod checkout_tests {
    use super::*;

    #[test]
    fn parse_accepts_wellformed_checkout() {
        let body = serde_json::json!({
            "plan": "ai_pro_monthly", "purchase_url": "https://whop.com/checkout/x",
            "checkout_id": "ch_1", "license_code": "PF-ABC"
        });
        let info = parse_checkout_response(&body, "ai_pro_monthly").unwrap();
        assert_eq!(info.purchase_url, "https://whop.com/checkout/x");
        assert_eq!(info.license_code.as_deref(), Some("PF-ABC"));
    }

    #[test]
    fn parse_rejects_missing_url_and_plan_mismatch() {
        let no_url = serde_json::json!({"plan": "p", "checkout_id": "ch"});
        assert!(parse_checkout_response(&no_url, "p").is_err());
        let bad_url = serde_json::json!({"plan": "p", "purchase_url": "not-a-url"});
        assert!(parse_checkout_response(&bad_url, "p").is_err());
        let body = serde_json::json!({"plan": "other", "purchase_url": "https://x"});
        assert!(parse_checkout_response(&body, "p").is_err());
        // non-object responses are never "probably fine"
        assert!(parse_checkout_response(&serde_json::json!([]), "p").is_err());
    }
}
