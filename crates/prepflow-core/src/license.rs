//! Client-side licensing state machine (PRD §4.5, §6.10).
//!
//! Core rule: a lifetime entitlement never expires and never depends on
//! the network; an expired or unverifiable subscription pauses only the
//! AI actions. A temporary licensing-service outage is explicitly
//! distinct from an expired subscription: fresh cached verification
//! keeps AI available during a grace window.

use serde::{Deserialize, Serialize};

pub const GRACE_HOURS: i64 = 72;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SubStatus {
    #[default]
    None,
    Active,
    Cancelled,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscriptionRecord {
    pub status: SubStatus,
    #[serde(default)]
    pub started_at_ms: Option<i64>,
    #[serde(default)]
    pub expires_at_ms: Option<i64>,
    #[serde(default)]
    pub last_verified_ms: Option<i64>,
}

impl Default for SubscriptionRecord {
    fn default() -> Self {
        Self {
            status: SubStatus::None,
            started_at_ms: None,
            expires_at_ms: None,
            last_verified_ms: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateState {
    /// No subscription present.
    NoSubscription,
    /// Subscription verified and current.
    Active,
    /// Licensing service unreachable, cached verification fresh.
    Grace,
    /// Cancelled, but the paid period has not ended yet.
    CancelledUntilPeriodEnd,
    /// Paid period ended — AI paused, core unaffected.
    Expired,
    /// Cached verification older than the grace window while offline.
    Unverified,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct GateDecision {
    pub allowed: bool,
    pub state: GateState,
    pub message: String,
}

#[cfg(test)]
const DAY_MS: i64 = 86_400_000;

/// Decides whether AI writing actions are currently available.
///
/// `network_ok` is false while the licensing service cannot be reached.
pub fn ai_gate(sub: &SubscriptionRecord, now_ms: i64, network_ok: bool) -> GateDecision {
    match sub.status {
        SubStatus::None => GateDecision {
            allowed: false,
            state: GateState::NoSubscription,
            message: "No AI writing subscription.".into(),
        },
        SubStatus::Expired => GateDecision {
            allowed: false,
            state: GateState::Expired,
            message: "AI subscription expired. Core dictation, cleanup, vocabulary and history are unaffected.".into(),
        },
        SubStatus::Active | SubStatus::Cancelled => {
            if let Some(exp) = sub.expires_at_ms {
                if exp < now_ms {
                    return GateDecision {
                        allowed: false,
                        state: GateState::Expired,
                        message: "AI subscription expired. Core dictation, cleanup, vocabulary and history are unaffected.".into(),
                    };
                }
            }
            if !network_ok {
                if let Some(verified) = sub.last_verified_ms {
                    let age_ms = now_ms - verified;
                    if age_ms <= GRACE_HOURS * 3_600_000 {
                        return GateDecision {
                            allowed: true,
                            state: GateState::Grace,
                            message: format!(
                                "Licensing service unreachable. Using cached entitlement during the {}-hour grace period — AI features stay available.",
                                GRACE_HOURS
                            ),
                        };
                    }
                    return GateDecision {
                        allowed: false,
                        state: GateState::Unverified,
                        message: "Cached entitlement is older than the 72-hour grace period. AI features are paused until the service can be reached; core dictation is unaffected.".into(),
                    };
                }
            }
            if sub.status == SubStatus::Cancelled {
                GateDecision {
                    allowed: true,
                    state: GateState::CancelledUntilPeriodEnd,
                    message: "Subscription cancelled — access continues until the paid period ends.".into(),
                }
            } else {
                GateDecision {
                    allowed: true,
                    state: GateState::Active,
                    message: "AI writing subscription active.".into(),
                }
            }
        }
    }
}

/// Lifetime core gating: a verified token always allows the lifetime
/// features, online or offline (PRD §9.5 — license verification is cached
/// and never blocks core dictation).
pub fn lifetime_gate(token_signature_ok: bool) -> GateDecision {
    if token_signature_ok {
        GateDecision {
            allowed: true,
            state: GateState::Active,
            message: "Lifetime entitlement verified locally.".into(),
        }
    } else {
        GateDecision {
            allowed: false,
            state: GateState::Unverified,
            message: "No valid lifetime entitlement on this device.".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000_000;

    fn active(expires_in_ms: i64, verified_ms_ago: i64) -> SubscriptionRecord {
        SubscriptionRecord {
            status: SubStatus::Active,
            started_at_ms: Some(NOW - 1000),
            expires_at_ms: Some(NOW + expires_in_ms),
            last_verified_ms: Some(NOW - verified_ms_ago),
        }
    }

    #[test]
    fn none_denies_ai() {
        let d = ai_gate(&SubscriptionRecord::default(), NOW, true);
        assert!(!d.allowed);
        assert_eq!(d.state, GateState::NoSubscription);
    }

    #[test]
    fn active_allows_ai() {
        let d = ai_gate(&active(DAY_MS, 1000), NOW, true);
        assert!(d.allowed);
        assert_eq!(d.state, GateState::Active);
    }

    #[test]
    fn expiry_pauses_ai_only() {
        let sub = SubscriptionRecord {
            status: SubStatus::Active,
            started_at_ms: Some(NOW - 2000),
            expires_at_ms: Some(NOW - 1000),
            last_verified_ms: Some(NOW - 2000),
        };
        let d = ai_gate(&sub, NOW, true);
        assert!(!d.allowed);
        assert_eq!(d.state, GateState::Expired);
        // the core side never consults ai_gate — lifetime_gate stays independent
        assert!(lifetime_gate(true).allowed);
    }

    #[test]
    fn provider_expired_status_refuses_even_with_future_paid_until_date() {
        // unpaid/incomplete/deleted verdicts from the provider expire the
        // subscription while the paid-until date is still ahead: that date
        // is bookkeeping, NOT continuing access — and neither the online
        // nor the offline grace path may resurrect it
        let sub = SubscriptionRecord {
            status: SubStatus::Expired,
            started_at_ms: Some(NOW - 2000),
            expires_at_ms: Some(NOW + 20 * DAY_MS),
            last_verified_ms: Some(NOW - 1000),
        };
        let online = ai_gate(&sub, NOW, true);
        assert!(!online.allowed);
        assert_eq!(online.state, GateState::Expired);
        let offline = ai_gate(&sub, NOW, false);
        assert!(!offline.allowed);
        assert_eq!(offline.state, GateState::Expired);
    }

    #[test]
    fn network_failure_with_fresh_cache_is_grace() {
        let d = ai_gate(&active(DAY_MS, 3_600_000), NOW, false);
        assert!(d.allowed);
        assert_eq!(d.state, GateState::Grace);
    }

    #[test]
    fn network_failure_with_stale_cache_is_unverified() {
        let d = ai_gate(&active(DAY_MS, 80 * 3_600_000), NOW, false);
        assert!(!d.allowed);
        assert_eq!(d.state, GateState::Unverified);
    }

    #[test]
    fn cancelled_runs_to_period_end() {
        let sub = SubscriptionRecord {
            status: SubStatus::Cancelled,
            started_at_ms: Some(NOW - 10_000),
            expires_at_ms: Some(NOW + DAY_MS),
            last_verified_ms: Some(NOW - 1000),
        };
        let d = ai_gate(&sub, NOW, true);
        assert!(d.allowed);
        assert_eq!(d.state, GateState::CancelledUntilPeriodEnd);
    }

    #[test]
    fn lifetime_never_depends_on_network() {
        assert!(lifetime_gate(true).allowed);
        assert!(!lifetime_gate(false).allowed);
    }
}
