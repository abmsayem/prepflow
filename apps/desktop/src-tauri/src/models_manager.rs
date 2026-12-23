//! Local model manager (PRD §6.8, §10.6). Models download only on explicit
//! user action; sizes are shown before download; files are verified with
//! SHA-256. Pinned checksums are verified strictly; models without a
//! published pinned checksum are hashed on first download and pinned
//! trust-on-first-use, recorded in `models/installed.json`. Nothing is
//! ever downloaded silently.

use prepflow_core::models::{checksum_matches, sha256_hex, ModelMeta};
use serde::{Deserialize, Serialize};
#[cfg(feature = "network")]
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Download source for a catalog model. The URLs point at the official
/// ggerganov/whisper.cpp HuggingFace repository (MIT-licensed weights —
/// verify redistribution terms before shipping a bundle).
pub fn download_url(model_id: &str) -> Option<&'static str> {
    match model_id {
        "whisper-tiny" => {
            Some("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin")
        }
        "whisper-base" => {
            Some("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin")
        }
        "whisper-small" => {
            Some("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin")
        }
        // Silero VAD ships as an onnx model with its own runtime; the
        // integration point is documented in asr.rs / audio.rs.
        _ => None,
    }
}

/// Pinned SHA-256 checksums, hex — verified strictly, and required: a
/// catalog ASR model without a pin is a bug. Pins are the official
/// ggerganov/whisper.cpp ggml file digests, taken from HuggingFace's
/// content-addressed LFS metadata (`x-linked-etag` of the resolve URL,
/// which is the file's git-LFS SHA-256) and cross-checked against the
/// checksums published in the whisper.cpp repository README:
///
///   curl -sIL https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin \
///     | grep -i x-linked-etag
pub fn pinned_sha256(model_id: &str) -> Option<&'static str> {
    match model_id {
        "whisper-tiny" => {
            Some("be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21")
        }
        "whisper-base" => {
            Some("60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe")
        }
        "whisper-small" => {
            Some("1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b")
        }
        // Silero VAD ships as an onnx model with its own runtime; the
        // integration point is documented in asr.rs / audio.rs.
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledModel {
    pub id: String,
    pub checksum: String,
    /// "pinned" (matched a shipped checksum) or "tofu" (hashed at first
    /// download and pinned locally).
    pub checksum_kind: String,
    pub size_bytes: u64,
    pub installed_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelStatus {
    pub meta: ModelMeta,
    pub installed: Option<InstalledModel>,
    pub active: bool,
    pub download_url: Option<&'static str>,
    pub pinned_checksum: Option<&'static str>,
}

pub fn installed_path(data_dir: &Path) -> PathBuf {
    data_dir.join("models").join("installed.json")
}

pub fn model_file(data_dir: &Path, model_id: &str) -> PathBuf {
    data_dir.join("models").join(format!("{model_id}.bin"))
}

pub fn load_installed(data_dir: &Path) -> Vec<InstalledModel> {
    std::fs::read_to_string(installed_path(data_dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_installed(data_dir: &Path, list: &[InstalledModel]) -> std::io::Result<()> {
    std::fs::create_dir_all(data_dir.join("models"))?;
    std::fs::write(
        installed_path(data_dir),
        serde_json::to_string_pretty(list)?,
    )?;
    Ok(())
}

pub fn status_list(data_dir: &Path, active_model: &str) -> Vec<ModelStatus> {
    let installed = load_installed(data_dir);
    prepflow_core::models::CATALOG
        .iter()
        .map(|meta| {
            let rec = installed.iter().find(|m| m.id == meta.id).cloned();
            ModelStatus {
                meta: meta.clone(),
                installed: rec,
                active: meta.id == active_model,
                download_url: download_url(meta.id),
                pinned_checksum: pinned_sha256(meta.id),
            }
        })
        .collect()
}

/// Streams a model to `dest`, hashing as it goes, and verifies the result
/// (pinned when known; TOFU otherwise). `on_progress` receives
/// (bytes_done, total_bytes). Returns the verified install record.
#[cfg(feature = "network")]
pub async fn download_model(
    model_id: &str,
    dest: &Path,
    on_progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<InstalledModel, String> {
    let url = download_url(model_id).ok_or_else(|| format!("no download source for {model_id}"))?;
    // a hung mirror must fail fast instead of stalling the UI forever
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("download failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download failed: HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    // the mirror must serve the catalogued size (±5%): a mismatch means a
    // different build of the model, a truncated proxy response, or an attack
    if let Some(meta) = prepflow_core::models::model_by_id(model_id) {
        if total > 0 {
            let expected = meta.size_bytes;
            if total < expected * 95 / 100 || total > expected * 105 / 100 {
                return Err(format!(
                    "download size {total} bytes does not match the catalogued {} bytes for {model_id} — discarded",
                    expected
                ));
            }
        }
    }
    let tmp = dest.with_extension("part");
    use futures_util::StreamExt;
    use std::io::Write;
    let mut file = std::fs::File::create(&tmp).map_err(|e| format!("write failed: {e}"))?;
    let mut hasher = Sha256::new();
    let mut done: u64 = 0;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("download interrupted: {e}")
        })?;
        file.write_all(&chunk)
            .map_err(|e| format!("write failed: {e}"))?;
        hasher.update(&chunk);
        done += chunk.len() as u64;
        on_progress(done, total);
    }
    drop(file);
    // a stream that ended early (proxy reset, flaky link) is not an install
    if total > 0 && done != total {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "download truncated: got {done} of {total} bytes — discarded"
        ));
    }
    if done == 0 {
        let _ = std::fs::remove_file(&tmp);
        return Err("download was empty — discarded".into());
    }
    let checksum = hex::encode(hasher.finalize());
    let size = std::fs::metadata(&tmp)
        .map_err(|e| format!("file missing: {e}"))?
        .len();
    if let Some(pinned) = pinned_sha256(model_id) {
        if !checksum_matches(&checksum, pinned) {
            let _ = std::fs::remove_file(&tmp);
            return Err("checksum mismatch — the download was discarded.".into());
        }
    }
    std::fs::rename(&tmp, dest).map_err(|e| format!("install failed: {e}"))?;
    Ok(InstalledModel {
        id: model_id.to_string(),
        checksum,
        checksum_kind: if pinned_sha256(model_id).is_some() {
            "pinned".into()
        } else {
            "tofu".into()
        },
        size_bytes: size,
        installed_at_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    })
}

/// Re-verifies an installed model against its recorded checksum.
pub fn verify_installed(data_dir: &Path, model_id: &str) -> Result<bool, String> {
    let file = model_file(data_dir, model_id);
    let mut f = std::fs::File::open(&file).map_err(|e| e.to_string())?;
    let actual = sha256_hex(&mut f).map_err(|e| e.to_string())?;
    let installed = load_installed(data_dir);
    let rec = installed
        .iter()
        .find(|m| m.id == model_id)
        .ok_or_else(|| "model not installed".to_string())?;
    Ok(checksum_matches(&actual, &rec.checksum))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_catalog_asr_model_has_a_download_source() {
        for m in prepflow_core::models::CATALOG.iter() {
            if matches!(m.kind, prepflow_core::models::ModelKind::Asr) {
                assert!(download_url(m.id).is_some(), "missing URL for {}", m.id);
            }
        }
    }

    #[test]
    fn every_downloadable_asr_model_has_a_pinned_checksum() {
        // a downloadable model without a pin silently degrades to
        // trust-on-first-use — release builds must not ship one
        for m in prepflow_core::models::CATALOG.iter() {
            if download_url(m.id).is_some() {
                let pin = pinned_sha256(m.id)
                    .unwrap_or_else(|| panic!("missing SHA-256 pin for {}", m.id));
                assert_eq!(pin.len(), 64, "pin for {} is not a sha256 hex", m.id);
                assert!(
                    pin.chars().all(|c| c.is_ascii_hexdigit()),
                    "pin for {} is not lowercase hex",
                    m.id
                );
            }
        }
    }

    #[test]
    fn tofu_install_roundtrip_and_verify() {
        let dir = std::env::temp_dir().join(format!("pf-models-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("models")).ok();
        let dest = model_file(&dir, "whisper-tiny");
        std::fs::write(&dest, b"fake model bytes").unwrap();
        let rec = InstalledModel {
            id: "whisper-tiny".into(),
            checksum: sha256_hex(&mut std::io::Cursor::new(b"fake model bytes")).unwrap(),
            checksum_kind: "tofu".into(),
            size_bytes: 16,
            installed_at_ms: 1,
        };
        save_installed(&dir, &[rec.clone()]).unwrap();
        assert!(verify_installed(&dir, "whisper-tiny").unwrap());
        // tampering must be detected
        std::fs::write(&dest, b"tampered bytes!").unwrap();
        assert!(!verify_installed(&dir, "whisper-tiny").unwrap());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn status_list_marks_active() {
        let dir = std::env::temp_dir().join(format!("pf-models-status-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("models")).ok();
        let list = status_list(&dir, "whisper-base");
        assert_eq!(list.len(), prepflow_core::models::CATALOG.len());
        assert!(
            list.iter()
                .find(|m| m.meta.id == "whisper-base")
                .unwrap()
                .active
        );
        assert!(list.iter().filter(|m| m.active).count() == 1);
        std::fs::remove_dir_all(&dir).ok();
    }
}
