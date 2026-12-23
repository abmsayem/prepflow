//! Local stores — SQLite (PRD §17.5: SQLite for desktop history,
//! vocabulary and snippets). All user data stays on the device.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, Result};
use crate::vocab::{MatchMode, Rule};

const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Transcript {
    pub id: i64,
    pub original_text: String,
    pub cleaned_text: String,
    #[serde(default)]
    pub refined_text: Option<String>,
    #[serde(default = "default_language")]
    pub language: String,
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub engine_id: String,
    #[serde(default)]
    pub duration_ms: i64,
    #[serde(default)]
    pub word_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

fn default_language() -> String {
    "en-US".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snippet {
    pub id: i64,
    pub name: String,
    pub trigger: String,
    pub content: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: i64,
    pub name: String,
    pub instructions: String,
    pub is_default: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct ListQuery {
    /// Substring search across original/cleaned/refined text.
    pub query: Option<String>,
    pub language: Option<String>,
    /// Only transcripts created within the last N days.
    pub range_days: Option<i64>,
    pub oldest_first: bool,
    pub limit: Option<i64>,
}

pub struct Store {
    conn: Connection,
}

impl Store {
    pub fn open(path: &str) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS transcriptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                original_text TEXT NOT NULL,
                cleaned_text TEXT NOT NULL,
                refined_text TEXT,
                language TEXT NOT NULL DEFAULT 'en-US',
                model_id TEXT NOT NULL DEFAULT '',
                engine_id TEXT NOT NULL DEFAULT '',
                duration_ms INTEGER NOT NULL DEFAULT 0,
                word_count INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_transcriptions_created ON transcriptions(created_at);
             CREATE INDEX IF NOT EXISTS idx_transcriptions_language ON transcriptions(language);
             CREATE TABLE IF NOT EXISTS vocabulary (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                term TEXT NOT NULL,
                replacement TEXT NOT NULL DEFAULT '',
                category TEXT NOT NULL DEFAULT 'General',
                pronunciation TEXT NOT NULL DEFAULT '',
                match_mode TEXT NOT NULL DEFAULT 'ci',
                term_lower TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(term_lower, match_mode)
             );
             CREATE TABLE IF NOT EXISTS snippets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                trigger TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(trigger)
             );
             CREATE TABLE IF NOT EXISTS profiles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                instructions TEXT NOT NULL DEFAULT '',
                is_default INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
             );",
        )?;
        Ok(Store { conn })
    }

    /* ---------------- transcripts ---------------- */

    pub fn insert_transcript(&self, t: &Transcript) -> Result<i64> {
        self.conn
            .query_row(
                "INSERT INTO transcriptions (original_text, cleaned_text, refined_text, language, model_id, engine_id, duration_ms, word_count, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 RETURNING id",
                params![
                    t.original_text,
                    t.cleaned_text,
                    t.refined_text,
                    t.language,
                    t.model_id,
                    t.engine_id,
                    t.duration_ms,
                    t.word_count,
                    t.created_at,
                    t.updated_at
                ],
                |row| row.get(0),
            )
            .map_err(CoreError::Db)
    }

    fn row_to_transcript(row: &rusqlite::Row<'_>) -> rusqlite::Result<Transcript> {
        Ok(Transcript {
            id: row.get(0)?,
            original_text: row.get(1)?,
            cleaned_text: row.get(2)?,
            refined_text: row.get(3)?,
            language: row.get(4)?,
            model_id: row.get(5)?,
            engine_id: row.get(6)?,
            duration_ms: row.get(7)?,
            word_count: row.get(8)?,
            created_at: row.get(9)?,
            updated_at: row.get(10)?,
        })
    }

    const TRANSCRIPT_COLS: &str =
        "id, original_text, cleaned_text, refined_text, language, model_id, engine_id, duration_ms, word_count, created_at, updated_at";

    pub fn list_transcripts(&self, q: &ListQuery) -> Result<Vec<Transcript>> {
        let mut sql = format!(
            "SELECT {} FROM transcriptions WHERE 1=1",
            Self::TRANSCRIPT_COLS
        );
        let mut bind: Vec<Box<dyn rusqlite::types::ToSql>> = Vec::new();
        if let Some(ref query) = q.query {
            if !query.trim().is_empty() {
                let like = format!(
                    "%{}%",
                    query
                        .trim()
                        .replace('\\', "\\\\")
                        .replace('%', "\\%")
                        .replace('_', "\\_")
                );
                sql.push_str(" AND (original_text LIKE ? ESCAPE '\\' OR cleaned_text LIKE ? ESCAPE '\\' OR refined_text LIKE ? ESCAPE '\\')");
                bind.push(Box::new(like.clone()));
                bind.push(Box::new(like.clone()));
                bind.push(Box::new(like));
            }
        }
        if let Some(ref lang) = q.language {
            if !lang.is_empty() {
                sql.push_str(" AND language = ?");
                bind.push(Box::new(lang.clone()));
            }
        }
        if let Some(days) = q.range_days {
            sql.push_str(" AND created_at >= ?");
            bind.push(Box::new(days));
        }
        sql.push_str(if q.oldest_first {
            " ORDER BY created_at ASC"
        } else {
            " ORDER BY created_at DESC"
        });
        if let Some(limit) = q.limit {
            sql.push_str(" LIMIT ?");
            bind.push(Box::new(limit));
        }
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(
            rusqlite::params_from_iter(bind.iter().map(|b| b.as_ref())),
            Self::row_to_transcript,
        )?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(CoreError::Db)
    }

    pub fn get_transcript(&self, id: i64) -> Result<Option<Transcript>> {
        self.conn
            .query_row(
                &format!(
                    "SELECT {} FROM transcriptions WHERE id = ?1",
                    Self::TRANSCRIPT_COLS
                ),
                params![id],
                Self::row_to_transcript,
            )
            .optional()
            .map_err(CoreError::Db)
    }

    pub fn update_transcript_cleaned(
        &self,
        id: i64,
        cleaned: &str,
        word_count: i64,
        now_ms: i64,
    ) -> Result<bool> {
        let n = self.conn.execute(
            "UPDATE transcriptions SET cleaned_text = ?1, word_count = ?2, updated_at = ?3 WHERE id = ?4",
            params![cleaned, word_count, now_ms, id],
        )?;
        Ok(n == 1)
    }

    pub fn set_transcript_refined(
        &self,
        id: i64,
        refined: Option<&str>,
        now_ms: i64,
    ) -> Result<bool> {
        let n = self.conn.execute(
            "UPDATE transcriptions SET refined_text = ?1, updated_at = ?2 WHERE id = ?3",
            params![refined, now_ms, id],
        )?;
        Ok(n == 1)
    }

    pub fn delete_transcript(&self, id: i64) -> Result<bool> {
        let n = self
            .conn
            .execute("DELETE FROM transcriptions WHERE id = ?1", params![id])?;
        Ok(n == 1)
    }

    pub fn clear_transcripts(&self) -> Result<usize> {
        let n = self.conn.execute("DELETE FROM transcriptions", [])?;
        Ok(n)
    }

    pub fn count_transcripts(&self) -> Result<i64> {
        self.conn
            .query_row("SELECT COUNT(*) FROM transcriptions", [], |r| r.get(0))
            .map_err(CoreError::Db)
    }

    /// Retention sweep: removes transcripts older than `days` (HIS-006).
    /// Returns the number of removed rows.
    pub fn retention_sweep_transcripts(&self, days: i64, now_ms: i64) -> Result<usize> {
        if days <= 0 {
            return Ok(0);
        }
        let cutoff = now_ms - days * DAY_MS;
        let n = self.conn.execute(
            "DELETE FROM transcriptions WHERE created_at < ?1",
            params![cutoff],
        )?;
        Ok(n)
    }

    /* ---------------- vocabulary ---------------- */

    pub fn list_vocab(&self) -> Result<Vec<Rule>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, term, replacement, category, pronunciation, match_mode, created_at, updated_at
             FROM vocabulary ORDER BY LENGTH(term) DESC, term ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let mode: String = row.get(5)?;
            Ok(Rule {
                id: row.get(0)?,
                term: row.get(1)?,
                replacement: row.get(2)?,
                category: row.get(3)?,
                pronunciation: row.get(4)?,
                match_mode: if mode == "exact" {
                    MatchMode::Exact
                } else {
                    MatchMode::Ci
                },
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(CoreError::Db)
    }

    /// Inserts or updates a rule. A rule with the same term + match mode
    /// replaces the existing one (same id). Returns the stored id.
    pub fn upsert_vocab(&self, rule: &Rule, now_ms: i64) -> Result<i64> {
        let mode = rule.match_mode.label();
        if let Some(id) = rule.id {
            self.conn
                .execute(
                    "UPDATE vocabulary SET term=?1, replacement=?2, category=?3, pronunciation=?4, match_mode=?5, term_lower=?6, updated_at=?7 WHERE id=?8",
                    params![
                        rule.term,
                        rule.replacement,
                        rule.category,
                        rule.pronunciation,
                        mode,
                        rule.term.to_lowercase(),
                        now_ms,
                        id
                    ],
                )
                .map_err(CoreError::Db)?;
            return Ok(id);
        }
        // replace existing (term, mode) pair to keep the table deterministic
        self.conn.execute(
            "DELETE FROM vocabulary WHERE term_lower = ?1 AND match_mode = ?2",
            params![rule.term.to_lowercase(), mode],
        )?;
        self.conn
            .query_row(
                "INSERT INTO vocabulary (term, replacement, category, pronunciation, match_mode, term_lower, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
                 RETURNING id",
                params![
                    rule.term,
                    rule.replacement,
                    rule.category,
                    rule.pronunciation,
                    mode,
                    rule.term.to_lowercase(),
                    now_ms
                ],
                |row| row.get(0),
            )
            .map_err(CoreError::Db)
    }

    pub fn delete_vocab(&self, id: i64) -> Result<bool> {
        let n = self
            .conn
            .execute("DELETE FROM vocabulary WHERE id = ?1", params![id])?;
        Ok(n == 1)
    }

    pub fn count_vocab(&self) -> Result<i64> {
        self.conn
            .query_row("SELECT COUNT(*) FROM vocabulary", [], |r| r.get(0))
            .map_err(CoreError::Db)
    }

    /* ---------------- snippets ---------------- */

    pub fn list_snippets(&self) -> Result<Vec<Snippet>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, trigger, content, created_at, updated_at FROM snippets ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Snippet {
                id: row.get(0)?,
                name: row.get(1)?,
                trigger: row.get(2)?,
                content: row.get(3)?,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(CoreError::Db)
    }

    pub fn upsert_snippet(&self, s: &Snippet, now_ms: i64) -> Result<i64> {
        if let Some(id) = Some(s.id).filter(|id| *id > 0) {
            self.conn.execute(
                "UPDATE snippets SET name=?1, trigger=?2, content=?3, updated_at=?4 WHERE id=?5",
                params![s.name, s.trigger, s.content, now_ms, id],
            )?;
            return Ok(id);
        }
        self.conn.execute(
            "DELETE FROM snippets WHERE trigger = ?1",
            params![s.trigger],
        )?;
        self.conn
            .query_row(
                "INSERT INTO snippets (name, trigger, content, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4) RETURNING id",
                params![s.name, s.trigger, s.content, now_ms],
                |row| row.get(0),
            )
            .map_err(CoreError::Db)
    }

    pub fn delete_snippet(&self, id: i64) -> Result<bool> {
        let n = self
            .conn
            .execute("DELETE FROM snippets WHERE id = ?1", params![id])?;
        Ok(n == 1)
    }

    /* ---------------- writing profiles ---------------- */

    pub fn list_profiles(&self) -> Result<Vec<Profile>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, instructions, is_default, created_at, updated_at FROM profiles
             ORDER BY is_default DESC, name ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Profile {
                id: row.get(0)?,
                name: row.get(1)?,
                instructions: row.get(2)?,
                is_default: row.get::<_, i64>(3)? != 0,
                created_at: row.get(4)?,
                updated_at: row.get(5)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(CoreError::Db)
    }

    pub fn upsert_profile(&self, p: &Profile, now_ms: i64) -> Result<i64> {
        if p.is_default {
            self.conn.execute(
                "UPDATE profiles SET is_default = 0, updated_at = ?1",
                params![now_ms],
            )?;
        }
        if p.id > 0 {
            self.conn.execute(
                "UPDATE profiles SET name=?1, instructions=?2, is_default=?3, updated_at=?4 WHERE id=?5",
                params![p.name, p.instructions, p.is_default as i64, now_ms, p.id],
            )?;
            return Ok(p.id);
        }
        self.conn
            .query_row(
                "INSERT INTO profiles (name, instructions, is_default, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4) RETURNING id",
                params![p.name, p.instructions, p.is_default as i64, now_ms],
                |row| row.get(0),
            )
            .map_err(CoreError::Db)
    }

    pub fn delete_profile(&self, id: i64) -> Result<bool> {
        let n = self
            .conn
            .execute("DELETE FROM profiles WHERE id = ?1", params![id])?;
        Ok(n == 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store::open_in_memory().unwrap()
    }

    fn transcript(original: &str, cleaned: &str, created_at: i64) -> Transcript {
        Transcript {
            id: 0,
            original_text: original.to_string(),
            cleaned_text: cleaned.to_string(),
            refined_text: None,
            language: "en-US".to_string(),
            model_id: "whisper-tiny".to_string(),
            engine_id: "local-whisper".to_string(),
            duration_ms: 4200,
            word_count: 7,
            created_at,
            updated_at: created_at,
        }
    }

    #[test]
    fn transcript_roundtrip_and_get() {
        let s = store();
        let id = s
            .insert_transcript(&transcript("i i think", "I think.", 1000))
            .unwrap();
        let got = s.get_transcript(id).unwrap().expect("present");
        assert_eq!(got.original_text, "i i think");
        assert_eq!(got.cleaned_text, "I think.");
        assert_eq!(got.language, "en-US");
        assert!(s.delete_transcript(id).unwrap());
        assert!(s.get_transcript(id).unwrap().is_none());
    }

    #[test]
    fn transcript_search_across_all_texts() {
        let s = store();
        s.insert_transcript(&transcript("hey um q3 report", "Q3 report.", 1000))
            .unwrap();
        s.insert_transcript(&transcript("random words", "Random words.", 2000))
            .unwrap();
        let hits = s
            .list_transcripts(&ListQuery {
                query: Some("q3".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].cleaned_text, "Q3 report.");
        // search must also match the refined text
        let id = hits[0].id;
        s.set_transcript_refined(id, Some("Quarterly report."), 3000)
            .unwrap();
        let via_refined = s
            .list_transcripts(&ListQuery {
                query: Some("quarterly".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(via_refined.len(), 1);
    }

    #[test]
    fn transcript_search_escapes_like_wildcards() {
        let s = store();
        s.insert_transcript(&transcript("100% sure", "100% sure.", 1000))
            .unwrap();
        let hits = s
            .list_transcripts(&ListQuery {
                query: Some("100%".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(hits.len(), 1);
    }

    #[test]
    fn transcript_sort_and_limit() {
        let s = store();
        for i in 0..5 {
            s.insert_transcript(&transcript(&format!("t{i}"), &format!("T{i}."), i))
                .unwrap();
        }
        let newest = s.list_transcripts(&ListQuery::default()).unwrap();
        assert_eq!(newest[0].original_text, "t4");
        let oldest = s
            .list_transcripts(&ListQuery {
                oldest_first: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(oldest[0].original_text, "t0");
        let top2 = s
            .list_transcripts(&ListQuery {
                limit: Some(2),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(top2.len(), 2);
    }

    #[test]
    fn transcript_update_cleaned_and_refined() {
        let s = store();
        let id = s
            .insert_transcript(&transcript("old", "Old.", 1000))
            .unwrap();
        assert!(s
            .update_transcript_cleaned(id, "New text.", 2, 2000)
            .unwrap());
        let got = s.get_transcript(id).unwrap().unwrap();
        assert_eq!(got.cleaned_text, "New text.");
        assert_eq!(got.word_count, 2);
        assert_eq!(got.updated_at, 2000);
        assert!(s
            .set_transcript_refined(id, Some("New text (refined)."), 3000)
            .unwrap());
        let got = s.get_transcript(id).unwrap().unwrap();
        assert_eq!(got.refined_text.as_deref(), Some("New text (refined)."));
    }

    #[test]
    fn retention_sweep_removes_only_old() {
        let s = store();
        let now = 1_800_000_000_000_i64;
        let fresh = s
            .insert_transcript(&transcript("fresh", "Fresh.", now))
            .unwrap();
        s.insert_transcript(&transcript("old", "Old.", now - 31 * DAY_MS))
            .unwrap();
        s.insert_transcript(&transcript("ancient", "Ancient.", now - 90 * DAY_MS))
            .unwrap();
        assert_eq!(s.count_transcripts().unwrap(), 3);
        let removed = s.retention_sweep_transcripts(30, now).unwrap();
        assert_eq!(removed, 2);
        assert!(s.get_transcript(fresh).unwrap().is_some());
        assert_eq!(s.count_transcripts().unwrap(), 1);
        // days = 0 keeps everything
        assert_eq!(s.retention_sweep_transcripts(0, now).unwrap(), 0);
    }

    #[test]
    fn vocab_upsert_dedupes_term_and_mode() {
        let s = store();
        let rule = Rule {
            id: None,
            term: "prepflow".into(),
            replacement: "PrepFlow".into(),
            category: "Product".into(),
            pronunciation: String::new(),
            match_mode: MatchMode::Ci,
            created_at: 0,
            updated_at: 0,
        };
        s.upsert_vocab(&rule, 1000).unwrap();
        s.upsert_vocab(&rule, 2000).unwrap(); // same term + mode → replace
        assert_eq!(s.count_vocab().unwrap(), 1);
        // same term, different mode → separate rule
        let exact = Rule {
            match_mode: MatchMode::Exact,
            ..rule
        };
        s.upsert_vocab(&exact, 3000).unwrap();
        assert_eq!(s.count_vocab().unwrap(), 2);
        let listed = s.list_vocab().unwrap();
        assert!(listed.iter().all(|r| r.id.is_some()));
    }

    #[test]
    fn snippet_upsert_and_delete() {
        let s = store();
        let sn = Snippet {
            id: 0,
            name: "Sign-off".into(),
            trigger: "sig".into(),
            content: "Best regards,\nAlex".into(),
            created_at: 0,
            updated_at: 0,
        };
        s.upsert_snippet(&sn, 1000).unwrap();
        // same trigger replaces
        s.upsert_snippet(&sn, 2000).unwrap();
        let all = s.list_snippets().unwrap();
        assert_eq!(all.len(), 1);
        assert!(s.delete_snippet(all[0].id).unwrap());
        assert!(s.list_snippets().unwrap().is_empty());
    }

    #[test]
    fn profile_default_is_unique() {
        let s = store();
        let a = Profile {
            id: 0,
            name: "A".into(),
            instructions: "formal".into(),
            is_default: true,
            created_at: 0,
            updated_at: 0,
        };
        let b = Profile {
            id: 0,
            name: "B".into(),
            instructions: "casual".into(),
            is_default: true,
            created_at: 0,
            updated_at: 0,
        };
        let ida = s.upsert_profile(&a, 1000).unwrap();
        s.upsert_profile(&b, 2000).unwrap();
        let all = s.list_profiles().unwrap();
        assert_eq!(all.len(), 2);
        let defaults = all.iter().filter(|p| p.is_default).count();
        assert_eq!(defaults, 1);
        // B (upserted last as default) sorts first; A lost its default flag
        assert_eq!(all[0].name, "B");
        assert!(all[0].is_default);
        let a = all.iter().find(|p| p.id == ida).unwrap();
        assert!(!a.is_default);
    }

    #[test]
    fn clear_transcripts_reports_count() {
        let s = store();
        s.insert_transcript(&transcript("a", "A.", 1000)).unwrap();
        s.insert_transcript(&transcript("b", "B.", 2000)).unwrap();
        assert_eq!(s.clear_transcripts().unwrap(), 2);
        assert_eq!(s.count_transcripts().unwrap(), 0);
    }
}
