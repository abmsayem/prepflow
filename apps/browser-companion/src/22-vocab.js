/* PrepFlow — custom vocabulary engine (lifetime core, no subscription).
   Deterministic, whole-term matching with word boundaries so short terms
   never corrupt unrelated words (e.g. "art" does not touch "start"). */
"use strict";

PF.Vocab = {
  _cache: null,

  async load(force) {
    if (!force && this._cache) return this._cache;
    const rows = await PF.store.all("vocabulary");
    rows.sort((a, b) => b.term.length - a.term.length);
    this._cache = rows;
    return rows;
  },
  invalidate() { this._cache = null; },

  async save(rule) {
    const now = Date.now();
    const clean = {
      term: String(rule.term || "").trim(),
      replacement: String(rule.replacement ?? ""),
      pronunciation: String(rule.pronunciation || "").trim(),
      category: String(rule.category || "General").trim() || "General",
      match_mode: rule.match_mode === "exact" ? "exact" : "ci",
      term_lower: String(rule.term || "").trim().toLowerCase(),
    };
    if (!clean.term) throw new Error("Term is required");
    if (rule.id) { clean.id = rule.id; clean.updated_at = now; clean.created_at = rule.created_at || now; }
    else clean.created_at = now;
    await PF.store.put("vocabulary", clean);
    this.invalidate();
    return clean;
  },

  async remove(id) { await PF.store.del("vocabulary", id); this.invalidate(); },

  async addMany(rules) {
    const existing = await this.load(true);
    const report = { added: 0, skipped: 0, errors: [] };
    for (const r of rules) {
      try {
        if (!r.term) { report.skipped++; report.errors.push("Row without a term was skipped"); continue; }
        const dup = existing.some((x) => x.term_lower === r.term.toLowerCase() && x.match_mode === r.match_mode);
        if (dup) { report.skipped++; continue; }
        const saved = await this.save(r);
        existing.push(saved);
        report.added++;
      } catch (e) { report.skipped++; report.errors.push(e.message); }
    }
    return report;
  },

  _escapeRegex: (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),

  /* Build a regex for a rule. Whole-term boundaries are applied only on
     edges that are word characters, so terms like "#tag" or "Dr. Martinez"
     match naturally while "art" can never match inside "start". */
  _regex(rule) {
    const t = rule.term;
    const startB = /^[A-Za-z0-9_]/.test(t) ? "(?:^|[^A-Za-z0-9_])" : "";
    const endB = /[A-Za-z0-9_]$/.test(t) ? "(?![A-Za-z0-9_])" : "";
    const body = "(" + this._escapeRegex(t) + ")";
    return new RegExp(startB + body + endB, rule.match_mode === "exact" ? "g" : "gi");
  },

  /* Case-shape preservation: ALL-CAPS matches keep an all-caps replacement,
     Capitalized matches get a capitalized replacement. */
  _shape(matched, replacement) {
    if (!replacement) return "";
    if (/^[^a-z]*[A-Z][^a-z]*$/.test(matched) && /[a-z]/.test(replacement)) return replacement.toUpperCase();
    if (/^[A-Z][^A-Z]*$/.test(matched)) return replacement.charAt(0).toUpperCase() + replacement.slice(1);
    return replacement;
  },

  /* All non-overlapping matches of all rules, longest-first at each position. */
  findMatches(text, rules) {
    const ranges = [];
    for (const rule of rules) {
      if (!rule.term) continue;
      const re = this._regex(rule);
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        // m[1] is the captured term; m.index may include a leading boundary char
        const leadLen = m[0].length - m[1].length;
        const start = m.index + leadLen;
        ranges.push({ start, end: start + m[1].length, matched: m[1], rule });
        if (m.index === re.lastIndex) re.lastIndex++; // zero-length safety
      }
    }
    ranges.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
    const accepted = [];
    let lastEnd = -1;
    for (const r of ranges) {
      if (r.start >= lastEnd) { accepted.push(r); lastEnd = r.end; }
    }
    return accepted;
  },

  applyTo(text, rules) {
    if (!rules || !rules.length || !text) return { text, matches: [] };
    const matches = this.findMatches(text, rules);
    if (!matches.length) return { text, matches };
    let out = "";
    let pos = 0;
    let removed = false;
    for (const m of matches) {
      const rep = this._shape(m.matched, m.rule.replacement);
      if (!rep) removed = true; // empty replacement = remove the term
      out += text.slice(pos, m.start) + rep;
      pos = m.end;
    }
    out += text.slice(pos);
    if (removed) out = out.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+(?=\n|$)/gm, "");
    return { text: out, matches };
  },

  async apply(text, rules) {
    if (rules === null || rules === undefined) rules = await this.load();
    return this.applyTo(String(text), rules || []).text;
  },

  /* Preview for the test area: highlighted original + replaced result. */
  highlight(text, rules) {
    const { text: result, matches } = this.applyTo(text, rules || []);
    let html = "";
    let pos = 0;
    for (const m of matches) {
      html += PF.esc(text.slice(pos, m.start));
      const tip = `${PF.esc(m.rule.term)} → ${PF.esc(m.rule.replacement || "(remove)")} · ${PF.esc(m.rule.match_mode === "exact" ? "case-sensitive" : "case-insensitive")}`;
      html += `<span class="hl-vocab" title="${tip}">${PF.esc(m.matched)}</span>`;
      pos = m.end;
    }
    html += PF.esc(text.slice(pos));
    return { html, result, matches };
  },

  /* ---------- CSV ---------- */
  toCSV(rules) {
    const q = (v) => {
      v = String(v == null ? "" : v);
      return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    };
    const lines = ["term,replacement,category,pronunciation,match_mode"];
    for (const r of rules) lines.push([r.term, r.replacement, r.category, r.pronunciation, r.match_mode].map(q).join(","));
    return lines.join("\n");
  },

  parseCSV(text) {
    const rows = [];
    let row = [], field = "", inQ = false, i = 0;
    const s = String(text || "");
    while (i < s.length) {
      const c = s[i];
      if (inQ) {
        if (c === '"') {
          if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQ = false; i++; continue;
        }
        field += c; i++; continue;
      }
      if (c === '"') { inQ = true; i++; continue; }
      if (c === ",") { row.push(field); field = ""; i++; continue; }
      if (c === "\n" || c === "\r") {
        if (c === "\r" && s[i + 1] === "\n") i++;
        row.push(field); field = "";
        rows.push(row); row = [];
        i++; continue;
      }
      field += c; i++;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((f) => String(f).trim() !== ""));
  },

  rulesFromCSV(text) {
    const rows = this.parseCSV(text);
    if (!rows.length) return { rules: [], error: "The file appears to be empty." };
    const header = rows[0].map((h) => h.trim().toLowerCase());
    const hasHeader = header.includes("term") && header.includes("replacement");
    const idx = hasHeader
      ? {
          term: header.indexOf("term"), replacement: header.indexOf("replacement"),
          category: header.indexOf("category"), pronunciation: header.indexOf("pronunciation"),
          match_mode: header.indexOf("match_mode"),
        }
      : { term: 0, replacement: 1, category: 2, pronunciation: 3, match_mode: 4 };
    const pick = (r, i) => (i >= 0 && i < r.length ? r[i] : "");
    const rules = [];
    for (const r of (hasHeader ? rows.slice(1) : rows)) {
      const term = String(pick(r, idx.term)).trim();
      if (!term) continue;
      const modeRaw = String(pick(r, idx.match_mode)).trim().toLowerCase();
      rules.push({
        term,
        replacement: String(pick(r, idx.replacement)),
        category: String(pick(r, idx.category)).trim() || "Imported",
        pronunciation: String(pick(r, idx.pronunciation)).trim(),
        match_mode: modeRaw === "exact" || modeRaw === "case-sensitive" ? "exact" : "ci",
      });
    }
    return { rules, error: rules.length ? null : "No valid rows found. Expected columns: term, replacement, category, pronunciation, match_mode." };
  },
};
