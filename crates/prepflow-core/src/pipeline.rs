//! Deterministic text cleanup pipeline — the lifetime core (PRD §4.2, §6.4).
//!
//! Stage order is fixed and documented: whitespace → duplicate words →
//! punctuation → capitalization/sentence boundaries → vocabulary.
//! Every stage is toggleable (TXT-007), the original recognizer output is
//! always preserved (TXT-006), and the transformations are conservative:
//! when in doubt, the original is kept. This module is a faithful port of
//! the browser companion's verified JavaScript implementation; the unit
//! tests mirror its fixture suite.

/// TXT-001 — whitespace & line-break normalization.
pub fn normalize_whitespace(t: &str) -> String {
    if t.is_empty() {
        return t.to_string();
    }
    let normalized = t
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', " ");
    let collapsed = collapse_double_spaces(&normalized);
    let mut lines: Vec<String> = Vec::new();
    for line in collapsed.split('\n') {
        lines.push(line.trim_matches(' ').to_string());
    }
    let joined = lines.join("\n");
    // at most one blank line in a row
    squeeze_newlines(&joined).trim_matches('\n').to_string()
}

fn collapse_double_spaces(t: &str) -> String {
    let mut out = String::with_capacity(t.len());
    let mut in_run = false;
    for ch in t.chars() {
        if ch == ' ' {
            if !in_run {
                out.push(' ');
                in_run = true;
            }
        } else {
            out.push(ch);
            in_run = false;
        }
    }
    out
}

fn squeeze_newlines(t: &str) -> String {
    let mut out = String::with_capacity(t.len());
    let mut run = 0usize;
    for ch in t.chars() {
        if ch == '\n' {
            run += 1;
            if run <= 2 {
                out.push('\n');
            }
        } else {
            run = 0;
            out.push(ch);
        }
    }
    out
}

/// Words where immediate repetition is legitimate English are protected.
pub const DUPLICATE_KEEP_LIST: &[&str] = &[
    "had", "that", "no", "so", "very", "ha", "blah", "boo", "hip", "tsk", "pom", "chin", "yum",
    "bye", "night", "wow",
];

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Strip leading/trailing non-word characters from a bare token.
fn bare_token(p: &str) -> &str {
    let s = p;
    let start = s.find(|c: char| is_word_char(c)).unwrap_or(s.len());
    let end = s
        .rfind(|c: char| is_word_char(c))
        .map(|i| i + 1)
        .unwrap_or(start);
    &s[start..end.max(start)]
}

/// TXT-004 — safe duplicate-word removal (stutter dedup).
///
/// Removes an immediately repeated word when the repeat is a common
/// speech stutter. A line break is never treated as a stutter adjacency;
/// pure-punctuation tokens break the adjacency. The duplicated word and
/// one adjacent space are removed together so no double space remains.
pub fn remove_duplicate_words(t: &str) -> String {
    if t.is_empty() {
        return t.to_string();
    }
    // Flat token stream: word, separator, word, separator, … (like the
    // verified JS implementation). When a stuttered word is skipped, the
    // single space separator before it is popped from the output so the
    // remaining words stay separated by exactly one space.
    let mut out = String::with_capacity(t.len());
    let mut last_bare: Option<String> = None;

    for tok in flat_tokens(t) {
        match tok {
            FlatToken::Sep(s) => {
                if s.contains('\n') {
                    last_bare = None; // a new line is not a stutter
                }
                out.push_str(s);
            }
            FlatToken::Word(w) => {
                let bare = bare_token(w).to_lowercase();
                if !bare.is_empty() && bare.chars().any(is_word_char) {
                    let stutter = last_bare.as_deref() == Some(bare.as_str())
                        && !DUPLICATE_KEEP_LIST.contains(&bare.as_str());
                    if stutter {
                        // drop one adjacent space together with the stutter
                        if out.ends_with(' ') {
                            out.pop();
                        }
                        continue;
                    }
                    last_bare = Some(bare);
                } else {
                    last_bare = None; // pure-punctuation token breaks adjacency
                }
                out.push_str(w);
            }
        }
    }
    out
}

enum FlatToken<'a> {
    Word(&'a str),
    Sep(&'a str),
}

/// Splits `t` into an alternating stream of word and separator slices.
fn flat_tokens(t: &str) -> Vec<FlatToken<'_>> {
    let mut tokens = Vec::new();
    let bytes = t.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if (bytes[i] as char).is_whitespace() {
            let start = i;
            while i < bytes.len() && (bytes[i] as char).is_whitespace() {
                i += 1;
            }
            tokens.push(FlatToken::Sep(&t[start..i]));
        } else {
            let start = i;
            while i < bytes.len() && !(bytes[i] as char).is_whitespace() {
                i += 1;
            }
            tokens.push(FlatToken::Word(&t[start..i]));
        }
    }
    tokens
}

/// TXT-003 — conservative punctuation normalization.
pub fn normalize_punctuation(t: &str) -> String {
    if t.is_empty() {
        return t.to_string();
    }
    let mut s = remove_space_before_list_punctuation(t);
    s = normalize_dot_runs(&s);
    s = collapse_repeated_marks(&s);
    s = ensure_space_after_list_punctuation(&s);
    s = trim_trailing_spaces_per_line(&s);
    s = drop_orphan_list_punctuation(&s);
    s
}

fn remove_space_before_list_punctuation(t: &str) -> String {
    // "word ," -> "word,"  and  "word ." -> "word."
    let chars: Vec<char> = t.chars().collect();
    let mut out = String::with_capacity(t.len());
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == ' ' && i + 1 < chars.len() {
            let n = chars[i + 1];
            let prev_word = i > 0 && is_word_char(chars[i - 1]);
            let is_list = matches!(n, ',' | ';' | ':' | '!' | '?');
            if (prev_word && is_list) || (prev_word && n == '.') {
                i += 1; // drop the space
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

fn normalize_dot_runs(t: &str) -> String {
    // a stammered ".." collapses to one period; a real ellipsis stays "..."
    let mut out = String::with_capacity(t.len());
    let mut i = 0usize;
    let chars: Vec<char> = t.chars().collect();
    while i < chars.len() {
        if chars[i] == '.' {
            let mut run = 0usize;
            while i + run < chars.len() && chars[i + run] == '.' {
                run += 1;
            }
            if run >= 3 {
                out.push_str("...");
            } else {
                out.push('.');
            }
            i += run;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn collapse_repeated_marks(t: &str) -> String {
    // ",," -> ","  ";;" -> ";"  "!!" -> "!"  "??" -> "?"
    let mut out = String::with_capacity(t.len());
    let mut prev: Option<char> = None;
    for c in t.chars() {
        let is_dup_kind = matches!(c, ',' | ';' | '!' | '?');
        if is_dup_kind && prev == Some(c) {
            continue;
        }
        out.push(c);
        prev = Some(c);
    }
    out
}

fn ensure_space_after_list_punctuation(t: &str) -> String {
    // "a,b" -> "a, b"  (list punctuation glued to a following word)
    let chars: Vec<char> = t.chars().collect();
    let mut out = String::with_capacity(t.len());
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        out.push(c);
        if matches!(c, ',' | ';' | ':') && i + 1 < chars.len() && is_word_char(chars[i + 1]) {
            out.push(' ');
        }
        i += 1;
    }
    out
}

fn trim_trailing_spaces_per_line(t: &str) -> String {
    let lines: Vec<&str> = t.split('\n').map(|l| l.trim_end_matches(' ')).collect();
    lines.join("\n")
}

fn drop_orphan_list_punctuation(t: &str) -> String {
    let lines: Vec<&str> = t
        .split('\n')
        .map(|l| l.trim_end_matches(|c| c == ',' || c == ';'))
        .collect();
    lines.join("\n")
}

/// TXT-002 — capitalization & sentence-boundary normalization.
///
/// Capitalizes sentence starts (and the very beginning), uppercases the
/// standalone pronoun "i", and adds a final period to a complete
/// sentence. Single-letter abbreviations such as "e.g." do not end a
/// sentence. Nothing is ever lowercased.
pub fn normalize_capitalization(t: &str) -> String {
    if t.is_empty() {
        return t.to_string();
    }
    let standalone_i = uppercase_standalone_i(t);
    let chars: Vec<char> = standalone_i.chars().collect();
    let mut out = String::with_capacity(standalone_i.len());
    let mut cap_next = true;
    let mut idx = 0usize;
    while idx < chars.len() {
        let c = chars[idx];
        if cap_next && c.is_ascii_lowercase() {
            out.push(c.to_ascii_uppercase());
            cap_next = false;
            idx += 1;
            continue;
        }
        match c {
            '\n' => {
                out.push(c);
                cap_next = true;
            }
            '.' => {
                // measure the word before the dot BEFORE appending it,
                // so single-letter abbreviations ("e.g.") don't end a sentence
                let wlen = last_word_len(&out);
                out.push(c);
                if wlen != 1 {
                    cap_next = true;
                }
            }
            '!' | '?' => {
                out.push(c);
                cap_next = true;
            }
            c if c.is_whitespace() => out.push(c),
            c => {
                out.push(c);
                cap_next = false;
            }
        }
        idx += 1;
    }
    // final period for a complete sentence (>= 2 words) ending in a letter/digit
    if out.ends_with(|c: char| c.is_ascii_alphanumeric()) && word_count(&out) >= 2 {
        out.push('.');
    }
    out
}

fn last_word_len(out: &str) -> usize {
    let word: String = out
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    word.chars().count()
}

fn uppercase_standalone_i(t: &str) -> String {
    let chars: Vec<char> = t.chars().collect();
    let mut out = String::with_capacity(t.len());
    for (i, c) in chars.iter().enumerate() {
        if *c == 'i'
            && (i == 0 || !chars[i - 1].is_ascii_alphabetic())
            && (i + 1 >= chars.len() || !chars[i + 1].is_ascii_alphabetic())
        {
            out.push('I');
        } else {
            out.push(*c);
        }
    }
    out
}

pub fn word_count(t: &str) -> usize {
    t.split_whitespace().count()
}

/* ---------------------------------------------------------------------- */
/* Pipeline runner                                                        */
/* ---------------------------------------------------------------------- */

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct StageConfig {
    pub whitespace: bool,
    pub duplicates: bool,
    pub punctuation: bool,
    pub capitalization: bool,
    pub vocabulary: bool,
}

impl Default for StageConfig {
    fn default() -> Self {
        Self {
            whitespace: true,
            duplicates: true,
            punctuation: true,
            capitalization: true,
            vocabulary: true,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct StepResult {
    pub id: &'static str,
    pub name: &'static str,
    pub before: String,
    pub after: String,
    pub on: bool,
    pub changed: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct PipelineResult {
    pub original: String,
    pub final_text: String,
    pub steps: Vec<StepResult>,
}

/// Runs raw recognizer text through the enabled stages in the documented
/// order. `vocab_rules` are only consulted when the vocabulary stage is on.
pub fn run(raw: &str, config: &StageConfig, vocab_rules: &[crate::vocab::Rule]) -> PipelineResult {
    let mut cur = raw.to_string();
    let original = raw.to_string();
    let mut steps: Vec<StepResult> = Vec::new();

    macro_rules! stage {
        ($id:expr, $name:expr, $fn:expr, on: $on:expr, vocab: $vocab:expr) => {{
            let before = cur.clone();
            if $on {
                if $vocab {
                    cur = crate::vocab::apply(&cur, vocab_rules).0;
                } else {
                    cur = $fn(&cur);
                }
            }
            let changed = before != cur;
            steps.push(StepResult {
                id: $id,
                name: $name,
                before,
                after: cur.clone(),
                on: $on,
                changed,
            });
        }};
    }

    stage!("whitespace", "Whitespace normalization", normalize_whitespace, on: config.whitespace, vocab: false);
    stage!("duplicates", "Duplicate-word cleanup", remove_duplicate_words, on: config.duplicates, vocab: false);
    stage!("punctuation", "Punctuation normalization", normalize_punctuation, on: config.punctuation, vocab: false);
    stage!("capitalization", "Capitalization & sentence boundaries", normalize_capitalization, on: config.capitalization, vocab: false);
    stage!("vocabulary", "Vocabulary correction", normalize_whitespace, on: config.vocabulary, vocab: true);

    PipelineResult {
        original,
        final_text: cur,
        steps,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vocab::Rule;

    fn rule(term: &str, replacement: &str, exact: bool) -> Rule {
        Rule {
            id: None,
            term: term.to_string(),
            replacement: replacement.to_string(),
            category: "Test".to_string(),
            pronunciation: String::new(),
            match_mode: if exact {
                crate::vocab::MatchMode::Exact
            } else {
                crate::vocab::MatchMode::Ci
            },
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn txt001_whitespace_normalization() {
        assert_eq!(
            normalize_whitespace("  hello    world\n\n\n  again  "),
            "hello world\n\nagain"
        );
    }

    #[test]
    fn txt004_duplicate_word_removal() {
        assert_eq!(
            remove_duplicate_words("the the report is is ready"),
            "the report is ready"
        );
    }

    #[test]
    fn txt004_stutter_across_separators() {
        assert_eq!(remove_duplicate_words("i i think"), "i think");
        assert_eq!(remove_duplicate_words("word word word"), "word");
    }

    #[test]
    fn txt004_legitimate_repetition_is_kept() {
        assert_eq!(
            remove_duplicate_words("she had had enough"),
            "she had had enough"
        );
    }

    #[test]
    fn txt004_line_break_is_not_a_stutter() {
        assert_eq!(
            remove_duplicate_words("end\nend of section"),
            "end\nend of section"
        );
    }

    #[test]
    fn txt003_punctuation_spacing_and_orphan_comma() {
        assert_eq!(normalize_punctuation("hello , world ,  "), "hello, world");
    }

    #[test]
    fn txt003_stammered_dots_collapse_ellipsis_kept() {
        assert_eq!(
            normalize_punctuation("it works well .. really well ... ok"),
            "it works well. really well... ok"
        );
    }

    #[test]
    fn txt002_capitalization_and_sentence_boundaries() {
        assert_eq!(
            normalize_capitalization("hello world. this is fine. i think it works"),
            "Hello world. This is fine. I think it works."
        );
    }

    #[test]
    fn txt002_abbreviation_guard() {
        assert_eq!(
            normalize_capitalization("use tools e.g. dictation and speech"),
            "Use tools e.g. dictation and speech."
        );
    }

    #[test]
    fn txt002_final_period_added_once() {
        assert_eq!(normalize_capitalization("it works"), "It works.");
        assert_eq!(
            normalize_capitalization("really? yes. ok!"),
            "Really? Yes. Ok!"
        );
    }

    #[test]
    fn txt002_standalone_i() {
        assert_eq!(normalize_capitalization("i think i can"), "I think I can.");
    }

    #[test]
    fn pipeline_full_order() {
        let cfg = StageConfig::default();
        let rules = vec![rule("prepflow", "PrepFlow", false)];
        let r = run(
            "  i   think prepflow  is is really   great ,  ",
            &cfg,
            &rules,
        );
        assert_eq!(r.final_text, "I think PrepFlow is really great.");
        assert_eq!(r.original, "  i   think prepflow  is is really   great ,  ");
        assert_eq!(r.steps.len(), 5);
        assert!(r.steps.iter().all(|s| s.on));
        assert!(
            r.steps[0].changed && r.steps[1].changed && r.steps[2].changed && r.steps[3].changed
        );
    }

    #[test]
    fn pipeline_disabled_stages_are_skipped() {
        let cfg = StageConfig {
            duplicates: false,
            punctuation: false,
            capitalization: false,
            vocabulary: false,
            whitespace: true,
        };
        let r = run("the the   ready", &cfg, &[]);
        assert_eq!(r.final_text, "the the ready");
        assert!(r.steps[1].changed == false);
    }

    #[test]
    fn pipeline_sample_utterance() {
        let rules = vec![rule("prepflow", "PrepFlow", false)];
        let r = run(
            "  hi   team   this is   prepflow  ,  it works really   well ..  i i think its great  ",
            &StageConfig::default(),
            &rules,
        );
        assert_eq!(
            r.final_text,
            "Hi team this is PrepFlow, it works really well. I think its great."
        );
    }

    #[test]
    fn pipeline_never_loses_the_original() {
        let rules = vec![rule("prepflow", "PrepFlow", false)];
        let raw = "  messy   input ";
        let r = run(raw, &StageConfig::default(), &rules);
        assert_eq!(r.original, raw);
    }
}
