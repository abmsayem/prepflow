//! Custom vocabulary engine — lifetime core (PRD §4.3, §6.4 TXT-005).
//!
//! Deterministic, whole-term matching with word boundaries so short terms
//! never corrupt unrelated words ("art" never touches "start"). Longer
//! terms win at the same position; overlapping matches are rejected.
//! This is a faithful port of the browser companion's verified engine.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MatchMode {
    /// Case-insensitive whole-term match (default), with case-shape
    /// preservation: ALL-CAPS matches produce ALL-CAPS replacements and
    /// Capitalized matches produce capitalized replacements.
    Ci,
    /// Case-sensitive whole-term match.
    Exact,
}

impl MatchMode {
    pub fn from_csv(v: &str) -> MatchMode {
        match v.trim().to_lowercase().as_str() {
            "exact" | "case-sensitive" => MatchMode::Exact,
            _ => MatchMode::Ci,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            MatchMode::Ci => "ci",
            MatchMode::Exact => "exact",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Rule {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<i64>,
    pub term: String,
    /// Empty replacement means "remove the term".
    pub replacement: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub pronunciation: String,
    pub match_mode: MatchMode,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Match {
    pub start: usize, // character index into the original text
    pub end: usize,
    pub matched: String,
    pub rule_term: String,
    pub rule_replacement: String,
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn eq_ci(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// All non-overlapping matches of all rules. At the same start position,
/// the longer term wins; later matches that overlap an accepted one are
/// rejected.
pub fn find_matches(text: &str, rules: &[Rule]) -> Vec<Match> {
    let mut ranges: Vec<Match> = Vec::new();
    for rule in rules {
        if rule.term.is_empty() {
            continue;
        }
        let term: Vec<char> = rule.term.chars().collect();
        let chars: Vec<char> = text.chars().collect();
        if term.is_empty() || term.len() > chars.len() {
            continue;
        }
        let term_starts_word = is_word_char(term[0]);
        let term_ends_word = is_word_char(term[term.len() - 1]);
        for start in 0..=(chars.len() - term.len()) {
            let slice: String = chars[start..start + term.len()].iter().collect();
            let hit = match rule.match_mode {
                MatchMode::Exact => slice == rule.term,
                MatchMode::Ci => eq_ci(&slice, &rule.term),
            };
            if !hit {
                continue;
            }
            // whole-term boundaries, applied only on word-char edges
            if term_starts_word {
                if start > 0 && is_word_char(chars[start - 1]) {
                    continue;
                }
            }
            if term_ends_word {
                let after = start + term.len();
                if after < chars.len() && is_word_char(chars[after]) {
                    continue;
                }
            }
            let byte_start: usize = chars[..start].iter().map(|c| c.len_utf8()).sum();
            let byte_end: usize = byte_start + slice.len();
            ranges.push(Match {
                start: byte_start,
                end: byte_end,
                matched: slice,
                rule_term: rule.term.clone(),
                rule_replacement: rule.replacement.clone(),
            });
        }
    }
    ranges.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    let mut accepted: Vec<Match> = Vec::new();
    let mut last_end = 0usize;
    for m in ranges {
        if m.start >= last_end {
            last_end = m.end;
            accepted.push(m);
        }
    }
    accepted
}

/// Case-shape preservation: ALL-CAPS matches keep an all-caps replacement;
/// Capitalized matches get a capitalized replacement.
fn shape(matched: &str, replacement: &str) -> String {
    if replacement.is_empty() {
        return String::new();
    }
    let has_lower = replacement.chars().any(|c| c.is_lowercase());
    let matched_all_caps =
        !matched.chars().any(|c| c.is_lowercase()) && matched.chars().any(|c| c.is_uppercase());
    if matched_all_caps && has_lower {
        return replacement.to_uppercase();
    }
    let matched_capitalized = matched
        .chars()
        .next()
        .map(|c| c.is_uppercase())
        .unwrap_or(false)
        && !matched.chars().skip(1).any(|c| c.is_uppercase());
    if matched_capitalized {
        let mut cs = replacement.chars();
        match cs.next() {
            Some(first) => first.to_uppercase().collect::<String>() + cs.as_str(),
            None => String::new(),
        }
    } else {
        replacement.to_string()
    }
}

/// Applies all rules to `text`. Returns the replaced text and the match
/// list. Empty replacements remove the term and tidy the leftover space.
pub fn apply(text: &str, rules: &[Rule]) -> (String, Vec<Match>) {
    if rules.is_empty() || text.is_empty() {
        return (text.to_string(), Vec::new());
    }
    let matches = find_matches(text, rules);
    if matches.is_empty() {
        return (text.to_string(), Vec::new());
    }
    let mut out = String::with_capacity(text.len());
    let mut pos = 0usize;
    let mut removed = false;
    for m in &matches {
        out.push_str(&text[pos..m.start]);
        let rep = shape(&m.matched, &m.rule_replacement);
        if rep.is_empty() {
            removed = true;
        }
        out.push_str(&rep);
        pos = m.end;
    }
    out.push_str(&text[pos..]);
    if removed {
        out = tidy_spaces(&out);
    }
    (out, matches)
}

fn tidy_spaces(t: &str) -> String {
    // collapse doubled spaces and strip trailing spaces at line ends
    let mut collapsed = String::with_capacity(t.len());
    let mut in_run = false;
    for ch in t.chars() {
        if ch == ' ' {
            if !in_run {
                collapsed.push(' ');
                in_run = true;
            }
        } else {
            collapsed.push(ch);
            in_run = false;
        }
    }
    collapsed
        .split('\n')
        .map(|l| l.trim_end_matches(' '))
        .collect::<Vec<_>>()
        .join("\n")
}

/* ---------------------------------------------------------------------- */
/* CSV import / export                                                     */
/* ---------------------------------------------------------------------- */

fn csv_quote(v: &str) -> String {
    if v.contains(',') || v.contains('"') || v.contains('\n') || v.contains('\r') {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v.to_string()
    }
}

pub fn to_csv(rules: &[Rule]) -> String {
    let mut lines = vec!["term,replacement,category,pronunciation,match_mode".to_string()];
    for r in rules {
        lines.push(
            [
                csv_quote(&r.term),
                csv_quote(&r.replacement),
                csv_quote(&r.category),
                csv_quote(&r.pronunciation),
                r.match_mode.label().to_string(),
            ]
            .join(","),
        );
    }
    lines.join("\n")
}

/// RFC-4180-style CSV parser (quotes, escaped quotes, embedded newlines).
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    field.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else if c == '"' {
            in_quotes = true;
        } else if c == ',' {
            row.push(std::mem::take(&mut field));
        } else if c == '\n' {
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            rows.push(std::mem::take(&mut row));
        } else {
            field.push(c);
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows.retain(|r| r.iter().any(|f| !f.trim().is_empty()));
    rows
}

/// Parses rules from CSV. The first row is treated as a header when it
/// contains both "term" and "replacement"; otherwise all rows are data.
pub fn rules_from_csv(text: &str) -> Result<(Vec<Rule>, Option<String>), String> {
    let rows = parse_csv(text);
    if rows.is_empty() {
        return Err("The file appears to be empty.".into());
    }
    let header = rows[0]
        .iter()
        .map(|h| h.trim().to_lowercase())
        .collect::<Vec<_>>();
    let has_header =
        header.iter().any(|h| h == "term") && header.iter().any(|h| h == "replacement");
    let idx = |name: &str| header.iter().position(|h| h == name);
    let (ti, ri, ci, pi, mi) = if has_header {
        (
            idx("term").unwrap_or(0),
            idx("replacement").unwrap_or(1),
            idx("category"),
            idx("pronunciation"),
            idx("match_mode"),
        )
    } else {
        (0, 1, Some(2), Some(3), Some(4))
    };
    let pick = |r: &Vec<String>, i: Option<usize>| -> String {
        i.and_then(|i| r.get(i)).cloned().unwrap_or_default()
    };
    let mut rules = Vec::new();
    for r in rows.iter().skip(if has_header { 1 } else { 0 }) {
        let term = pick(r, Some(ti)).trim().to_string();
        if term.is_empty() {
            continue;
        }
        let mode_raw = pick(r, mi);
        rules.push(Rule {
            id: None,
            term,
            replacement: pick(r, Some(ri)),
            category: {
                let c = pick(r, ci).trim().to_string();
                if c.is_empty() {
                    "Imported".into()
                } else {
                    c
                }
            },
            pronunciation: pick(r, pi).trim().to_string(),
            match_mode: MatchMode::from_csv(&mode_raw),
            created_at: 0,
            updated_at: 0,
        });
    }
    if rules.is_empty() {
        return Err("No valid rows found. Expected columns: term, replacement, category, pronunciation, match_mode.".into());
    }
    Ok((rules, None))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(term: &str, replacement: &str, exact: bool) -> Rule {
        Rule {
            id: None,
            term: term.to_string(),
            replacement: replacement.to_string(),
            category: "Test".to_string(),
            pronunciation: String::new(),
            match_mode: if exact {
                MatchMode::Exact
            } else {
                MatchMode::Ci
            },
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn whole_term_safety_art_vs_start() {
        let (text, matches) = apply("the start of the article", &[rule("art", "ARTWORK", false)]);
        assert_eq!(text, "the start of the article");
        assert!(matches.is_empty());
    }

    #[test]
    fn longest_match_priority() {
        let (text, _) = apply(
            "new york city",
            &[rule("new york", "NYC", false), rule("york", "Y.", false)],
        );
        assert_eq!(text, "NYC city");
    }

    #[test]
    fn case_sensitive_mode() {
        let (text, _) = apply(
            "Kubernetes or kubernetes",
            &[rule("Kubernetes", "K8s", true)],
        );
        assert_eq!(text, "K8s or kubernetes");
    }

    #[test]
    fn case_shape_preservation_all_caps() {
        let (text, _) = apply("I LOVE PREPFLOW", &[rule("prepflow", "PrepFlow", false)]);
        assert_eq!(text, "I LOVE PREPFLOW");
    }

    #[test]
    fn case_shape_preservation_capitalized() {
        let (text, _) = apply(
            "I use Prepflow daily",
            &[rule("prepflow", "prep flow", false)],
        );
        assert_eq!(text, "I use Prep flow daily");
    }

    #[test]
    fn empty_replacement_removes_term() {
        let (text, _) = apply("uh um like prepflow", &[rule("prepflow", "", false)]);
        assert_eq!(text, "uh um like");
    }

    #[test]
    fn non_word_edge_terms_match_naturally() {
        // a term starting with '#' does not need a word boundary on the left
        let (text, _) = apply("issue #77 again", &[rule("#77", "#777", false)]);
        assert_eq!(text, "issue #777 again");
    }

    #[test]
    fn csv_roundtrip_with_quoting() {
        let rules = vec![
            rule("dr martinez", "Dr. Martinez", false),
            rule("qbr", "QBR", true),
        ];
        let csv = to_csv(&rules);
        let (parsed, _) = rules_from_csv(&csv).expect("parse");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].term, "dr martinez");
        assert_eq!(parsed[0].replacement, "Dr. Martinez");
        assert_eq!(parsed[1].match_mode, MatchMode::Exact);
    }

    #[test]
    fn csv_parser_handles_quotes_and_embedded_commas() {
        let rows = parse_csv("a,\"b,c\",d\ne,\"f\"\"g\",");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], vec!["a", "b,c", "d"]);
        assert_eq!(rows[1], vec!["e", "f\"g", ""]);
    }

    #[test]
    fn csv_without_header_is_data() {
        let (rules, _) = rules_from_csv("prepflow,PrepFlow,Product,,ci").expect("parse");
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].term, "prepflow");
        assert_eq!(rules[0].category, "Product");
    }

    #[test]
    fn multiple_matches_and_overlap_rejection() {
        let (text, matches) = apply(
            "i use prepflow with kubernetes and vs code every day",
            &[
                rule("prepflow", "PrepFlow", false),
                rule("kubernetes", "Kubernetes", false),
                rule("vs code", "VS Code", false),
            ],
        );
        assert_eq!(text, "i use PrepFlow with Kubernetes and VS Code every day");
        assert_eq!(matches.len(), 3);
    }
}
