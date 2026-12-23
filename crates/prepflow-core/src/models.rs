//! Local model catalog and integrity checking (PRD §6.8).
//!
//! Models are downloaded only on explicit user action, with sizes shown
//! first, and verified with SHA-256 before activation. Metadata about the
//! models themselves is shipped with the app; the model files live in
//! the app data directory. Model weights are MIT/Apache-licensed — see
//! LICENSE-THIRD-PARTY.md; verify redistribution terms before shipping.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelMeta {
    pub id: &'static str,
    pub name: &'static str,
    pub version: &'static str,
    pub size_bytes: u64,
    pub languages: &'static str,
    pub hardware: &'static str,
    pub license: &'static str,
    pub description: &'static str,
    /// Whether the model runs ASR (true) or a speech utility such as VAD.
    pub kind: ModelKind,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ModelKind {
    Asr,
    Vad,
}

pub const MB: u64 = 1024 * 1024;

pub const CATALOG: &[ModelMeta] = &[
    ModelMeta {
        id: "whisper-tiny",
        name: "Whisper tiny (q5)",
        version: "v1",
        size_bytes: 75 * MB,
        languages: "English",
        hardware: "Any modern CPU",
        license: "MIT (model) — verify redistribution terms",
        description: "Fastest local model — good for short everyday dictations.",
        kind: ModelKind::Asr,
    },
    ModelMeta {
        id: "whisper-base",
        name: "Whisper base (q5)",
        version: "v1",
        size_bytes: 142 * MB,
        languages: "English (better accuracy)",
        hardware: "Any modern CPU",
        license: "MIT (model) — verify redistribution terms",
        description: "Balanced accuracy for email, notes and documentation.",
        kind: ModelKind::Asr,
    },
    ModelMeta {
        id: "whisper-small",
        name: "Whisper small (q5)",
        version: "v1",
        size_bytes: 466 * MB,
        languages: "Multilingual",
        hardware: "4 GB RAM recommended",
        license: "MIT (model) — verify redistribution terms",
        description: "Highest accuracy and multilingual support, at a memory cost.",
        kind: ModelKind::Asr,
    },
    ModelMeta {
        id: "silero-vad",
        name: "Silero VAD",
        version: "v5",
        size_bytes: 2 * MB,
        languages: "—",
        hardware: "Any",
        license: "MIT",
        description: "Voice-activity detection — trims silence and noise before recognition.",
        kind: ModelKind::Vad,
    },
];

pub fn model_by_id(id: &str) -> Option<&'static ModelMeta> {
    CATALOG.iter().find(|m| m.id == id)
}

/// Streaming SHA-256 of a reader, hex-encoded.
pub fn sha256_hex<R: Read>(mut reader: R) -> crate::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Constant-time-ish equality for checksums (avoids trivially leaking
/// how many leading bytes match; fine for this threat model).
pub fn checksum_matches(actual: &str, expected: &str) -> bool {
    if actual.len() != expected.len() {
        return false;
    }
    actual
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_ids_are_unique() {
        let mut ids: Vec<&str> = CATALOG.iter().map(|m| m.id).collect();
        ids.sort();
        let count = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), count);
    }

    #[test]
    fn catalog_sizes_are_sane() {
        for m in CATALOG {
            assert!(m.size_bytes >= 2 * MB, "{} unexpectedly small", m.id);
            assert!(m.size_bytes <= 466 * MB, "{} unexpectedly large", m.id);
        }
    }

    #[test]
    fn sha256_known_vector() {
        let h = sha256_hex(&mut std::io::Cursor::new(b"abc")).unwrap();
        assert_eq!(
            h,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn checksum_equality() {
        assert!(checksum_matches("aa11", "aa11"));
        assert!(!checksum_matches("aa11", "aa12"));
        assert!(!checksum_matches("aa11", "aa1"));
    }

    #[test]
    fn model_lookup() {
        assert_eq!(model_by_id("whisper-base").unwrap().size_bytes, 142 * MB);
        assert!(model_by_id("nope").is_none());
    }
}
