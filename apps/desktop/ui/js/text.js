/* PrepFlow — deterministic text cleanup pipeline (lifetime core, no subscription) */
"use strict";

const TextStages = {};

/* TXT-001 — whitespace & line-break normalization */
TextStages.normalizeWhitespace = (t) => {
  if (!t) return t;
  return t
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .split("\n")
    .map((l) => l.replace(/ +$/g, "").replace(/^ +/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
};

/* TXT-004 — safe duplicate-word removal.
   Only removes an immediately repeated word when the repeat is a common
   speech stutter. Words where adjacent repetition is legitimate English
   are protected. */
TextStages._dupAllowlist = new Set([
  "had", "that", "no", "so", "very", "ha", "blah", "boo", "hip", "tsk",
  "pom", "chin", "yum", "bye", "night", "wow",
]);
TextStages.removeDuplicateWords = (t) => {
  if (!t) return t;
  const parts = t.split(/(\s+)/); // words + separators preserved
  const out = [];
  let lastBare = null; // previous *word* context; separators with line breaks reset it
  for (const p of parts) {
    if (!p || /\s+/.test(p)) {
      if (/\n/.test(p)) lastBare = null; // a new line is not a stutter
      out.push(p);
      continue;
    }
    const bare = p.toLowerCase().replace(/^[^\w]+|[^\w]+$/g, "");
    if (bare && /[a-z0-9]/i.test(bare)) {
      if (!TextStages._dupAllowlist.has(bare) && bare === lastBare) {
        // drop the stutter plus one adjacent space so no double space remains
        if (out.length && /^[ ]+$/.test(out[out.length - 1])) out.pop();
        continue;
      }
      lastBare = bare;
    } else {
      lastBare = null; // pure-punctuation token breaks the adjacency
    }
    out.push(p);
  }
  return out.join("");
};

/* TXT-003 — conservative punctuation normalization */
TextStages.normalizePunctuation = (t) => {
  if (!t) return t;
  return t
    // remove space before list/terminal punctuation after a word
    .replace(/([A-Za-z0-9]) +([,;:!?])/g, "$1$2")
    // remove space before dot-runs ("l .." -> "l.."), then normalize:
    // a stammered ".." collapses to one period, a real ellipsis stays "..."
    .replace(/([A-Za-z0-9]) +(\.+)(?=\s|$)/g, "$1$2")
    .replace(/\.+/g, (m) => (m.length >= 3 ? "..." : "."))
    // repeated identical marks: ,, ; ; !! ??
    .replace(/,{2,}/g, ",")
    .replace(/;{2,}/g, ";")
    .replace(/!{2,}/g, "!")
    .replace(/\?{2,}/g, "?")
    // ensure a space after list punctuation when glued to a word: "a,b" -> "a, b"
    .replace(/([,;:])(?=[A-Za-z0-9])/g, "$1 ")
    // trim trailing spaces at line ends before orphan detection
    .replace(/[ ]+(?=\n|$)/g, "")
    // orphan commas / semicolons at the very end of the text or a line
    .replace(/[,;]+(?=\n|$)/g, "");
};

/* TXT-002 — capitalization & sentence-boundary normalization */
TextStages.normalizeCapitalization = (t) => {
  if (!t) return t;
  // standalone "i" -> "I"
  t = t.replace(/(^|[^A-Za-z])i([^A-Za-z]|$)/g, (m, a, b) => a + "I" + b);
  let out = "";
  let capNext = true;
  const wordBefore = () => {
    const m = /[A-Za-z]+$/.exec(out);
    return m ? m[0].length : 0;
  };
  for (const ch of t) {
    if (capNext && /[a-z]/.test(ch)) { out += ch.toUpperCase(); capNext = false; continue; }
    if (ch === "\n") { out += ch; capNext = true; continue; }
    if (ch === ".") {
      const wlen = wordBefore(); // measure before appending the dot
      out += ch;
      if (wlen !== 1) capNext = true; // single-letter abbreviations like "e.g." don't end a sentence
      continue;
    }
    if (ch === "!" || ch === "?") { out += ch; capNext = true; continue; }
    if (/\s/.test(ch)) { out += ch; continue; }
    out += ch;
    capNext = false;
  }
  // final period for a complete sentence (>= 2 words) that ends in a letter/digit
  if (/[A-Za-z0-9]$/.test(out) && PF.wordCount(out) >= 2) out += ".";
  return out;
};

/* ---------- pipeline runner ---------- */
PF.Pipeline = {
  stages: [
    { id: "whitespace", name: "Whitespace normalization", fn: TextStages.normalizeWhitespace,
      desc: "Collapses doubled spaces, trims lines, normalizes line breaks." },
    { id: "duplicates", name: "Duplicate-word cleanup", fn: TextStages.removeDuplicateWords,
      desc: "Removes stammered repeated words; protected words are left alone." },
    { id: "punctuation", name: "Punctuation normalization", fn: TextStages.normalizePunctuation,
      desc: "Fixes spacing around punctuation, collapses repeated marks, drops orphan commas." },
    { id: "capitalization", name: "Capitalization & sentence boundaries", fn: TextStages.normalizeCapitalization,
      desc: "Capitalizes sentence starts and standalone “I”, adds a final period." },
    { id: "vocabulary", name: "Vocabulary correction", fn: null /* bound by the vocabulary module */,
      desc: "Applies your custom terms and user-defined replacements." },
  ],
  byId(id) { return this.stages.find((s) => s.id === id); },

  /* Runs raw ASR text through the enabled stages in the documented order.
     `overrides` may force stages on/off for this run (result re-run UI). */
  async run(raw, overrides) {
    const vocabRules = (overrides && overrides.vocabularyRules) || null;
    const steps = [];
    let cur = String(raw == null ? "" : raw);
    const orig = cur;
    for (const stage of this.stages) {
      // PF.activeSettings is injected by backend.js (Tauri settings or mock defaults)
      const on = overrides && stage.id in overrides ? overrides[stage.id] : (PF.activeSettings && PF.activeSettings.cleanup ? PF.activeSettings.cleanup[stage.id] !== false : true);
      const before = cur;
      if (on) {
        if (stage.id === "vocabulary") cur = await PF.Vocab.apply(cur, vocabRules);
        else cur = stage.fn(cur);
      }
      steps.push({ id: stage.id, name: stage.name, desc: stage.desc, on, before, after: cur, changed: before !== cur });
    }
    return { original: orig, final: cur, steps };
  },
};

/* ---------- word-level diff (LCS) for trace & compare views ---------- */
PF.diffWords = (a, b) => {
  const tok = (s) => String(s == null ? "" : s).match(/\s+|\S+/g) || [];
  const A = tok(a), B = tok(b);
  const n = A.length, m = B.length;
  if (n * m > 250000) { // very long inputs: fall back to whole-block compare
    return [{ t: "del", v: a }, { t: "ins", v: b }];
  }
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { ops.push({ t: "eq", v: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "del", v: A[i] }); i++; }
    else { ops.push({ t: "ins", v: B[j] }); j++; }
  }
  while (i < n) { ops.push({ t: "del", v: A[i] }); i++; }
  while (j < m) { ops.push({ t: "ins", v: B[j] }); j++; }
  return ops;
};

PF.renderDiffHtml = (a, b) => {
  const ops = PF.diffWords(a, b);
  return ops.map((o) =>
    o.t === "eq" ? PF.esc(o.v) :
    o.t === "ins" ? `<ins>${PF.esc(o.v)}</ins>` :
    `<del>${PF.esc(o.v)}</del>`
  ).join("");
};

PF.diffCounts = (a, b) => {
  const ops = PF.diffWords(a, b);
  let ins = 0, del = 0;
  for (const o of ops) { if (o.t === "ins") ins++; else if (o.t === "del") del++; }
  return { ins, del };
};
