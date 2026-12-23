//! AI writing refinement (subscription entitlement, PRD §4.4, §6.5).
//!
//! Sends recognized transcript text — never raw audio — to the configured
//! provider after explicit disclosure. Failures never block core
//! dictation: the caller keeps the local cleaned text.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiAction {
    pub id: String,
    pub name: String,
}

pub const ACTIONS: &[(&str, &str)] = &[
    ("grammar", "Grammar & fluency"),
    ("professional", "Professional tone"),
    ("casual", "Casual tone"),
    ("concise", "Make it concise"),
    ("restructure", "Restructure paragraphs"),
    ("custom", "Custom instructions"),
];

#[derive(Debug, Clone, Serialize)]
pub struct RefineOutcome {
    pub text: String,
    pub provider: String,
}

#[derive(Debug, thiserror::Error)]
pub enum AiError {
    #[error("no provider configured — set it in Settings → AI writing")]
    NotConfigured,
    #[error("subscription required — AI actions need an active subscription; core dictation is unaffected")]
    SubscriptionRequired,
    #[error("provider rejected the request: {0}")]
    Provider(String),
    #[error("network failure calling the provider (your dictation is not affected): {0}")]
    Network(String),
    #[error("remote-processing consent missing: {0}")]
    Consent(String),
}

/// Privacy gate enforced in the NATIVE backend, not only the UI: text may
/// leave the device over AI refine only after the user accepted the
/// remote-processing disclosure, and — when per-send confirmation is on —
/// only with an explicit `consent` flag from that confirmation.
///
/// `consent` is deliberately `Option<bool>` so a caller that never asks
/// fails CLOSED when confirmation is required.
pub fn consent_gate(
    disclosure_accepted: bool,
    confirm_required: bool,
    consent: Option<bool>,
) -> Result<(), AiError> {
    if !disclosure_accepted {
        return Err(AiError::Consent(
            "open Settings → AI writing, review the remote-processing disclosure and accept it \
             before any transcript text can be sent to a provider"
                .into(),
        ));
    }
    if confirm_required && !consent.unwrap_or(false) {
        return Err(AiError::Consent(
            "per-send confirmation is enabled — the send must be confirmed in the disclosure \
             dialog before text leaves this device"
                .into(),
        ));
    }
    Ok(())
}

#[cfg(feature = "network")]
#[derive(Debug, Clone, Deserialize)]
struct ProviderResponse {
    text: String,
}

/// Calls an OpenAI-compatible endpoint with PrepFlow's small JSON
/// contract: `{ action, text, instructions }` → `{ text }`. The exact
/// prompt mapping lives server-side so it can improve without app
/// releases (AI-003).
#[cfg(feature = "network")]
pub async fn refine(
    provider_url: &str,
    api_key: &str,
    action: &str,
    text: &str,
    instructions: &str,
) -> Result<RefineOutcome, AiError> {
    if provider_url.is_empty() {
        return Err(AiError::NotConfigured);
    }
    let client = reqwest::Client::new();
    let mut req = client.post(provider_url).json(&serde_json::json!({
        "action": action,
        "text": text,
        "instructions": instructions,
    }));
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| AiError::Network(e.to_string()))?;
    if !resp.status().is_success() {
        return Err(AiError::Provider(format!("HTTP {}", resp.status())));
    }
    let body: ProviderResponse = resp
        .json()
        .await
        .map_err(|e| AiError::Provider(format!("malformed response: {e}")))?;
    Ok(RefineOutcome {
        text: body.text,
        provider: provider_url.to_string(),
    })
}

#[cfg(not(feature = "network"))]
pub async fn refine(
    _provider_url: &str,
    _api_key: &str,
    _action: &str,
    _text: &str,
    _instructions: &str,
) -> Result<RefineOutcome, AiError> {
    Err(AiError::NotConfigured)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consent_requires_accepted_disclosure() {
        let err = consent_gate(false, false, Some(true)).unwrap_err();
        assert!(matches!(err, AiError::Consent(_)));
        assert!(err.to_string().contains("disclosure"));
    }

    #[test]
    fn consent_passes_when_disclosure_accepted_and_confirm_off() {
        assert!(consent_gate(true, false, None).is_ok());
        assert!(consent_gate(true, false, Some(false)).is_ok());
    }

    #[test]
    fn consent_fails_closed_when_confirmation_required() {
        // no flag passed (a caller that never asked) → refused
        assert!(consent_gate(true, true, None).is_err());
        // explicitly declined → refused
        assert!(consent_gate(true, true, Some(false)).is_err());
        // explicitly confirmed → allowed
        assert!(consent_gate(true, true, Some(true)).is_ok());
    }

    #[test]
    fn disclosure_check_precedes_confirmation_check() {
        // even a confirmed send is refused when the disclosure was never
        // accepted — the privacy baseline comes first
        let err = consent_gate(false, true, Some(true)).unwrap_err();
        assert!(err.to_string().contains("disclosure"));
    }
}
