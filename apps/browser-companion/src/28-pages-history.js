/* PrepFlow — transcript history (HIS-001..008, §10.4) */
"use strict";

PF.pages.history = {
  title: "History",
  state: { query: "", lang: "", sort: "new", range: "all", sel: new Set() },

  async applyRetention() {
    const days = PF.settings.retentionDays;
    if (!days) return 0;
    const cutoff = Date.now() - days * 86400000;
    const all = await PF.store.all("transcriptions");
    const old = all.filter((t) => t.created_at < cutoff);
    for (const t of old) await PF.store.del("transcriptions", t.id);
    return old.length;
  },

  async render(el, opts) {
    this.el = el;
    if (opts && opts.openId != null) {
      await this.refresh();
      this._openEditor(opts.openId);
    } else await this.refresh();
  },

  async refresh() {
    const el = this.el;
    if (!el) return;
    el.innerHTML = ""; // full re-render on every refresh
    const swept = await this.applyRetention();
    if (swept) PF.toast(`Retention: removed ${PF.plural(swept, "transcript")} older than ${PF.settings.retentionDays} days`, "info");

    if (!PF.settings.historyEnabled) {
      el.innerHTML = `
        <div class="callout warn" style="margin-bottom:14px">${PF.icon("info")}
          <div class="c-body"><b>History is turned off.</b> New dictations are not saved. Existing transcripts below remain until deleted.
          <div style="margin-top:6px"><a href="#settings" data-goto="settings">Turn it back on in Settings → Privacy & storage</a></div></div>
        </div>`;
    }

    let all = (await PF.store.all("transcriptions")).sort((a, b) => b.created_at - a.created_at);
    // filters
    const st = this.state;
    let list = all.filter((t) => {
      if (st.query) {
        const q = st.query.toLowerCase();
        if (!(t.cleaned_text || "").toLowerCase().includes(q) && !(t.original_text || "").toLowerCase().includes(q) && !(t.refined_text || "").toLowerCase().includes(q)) return false;
      }
      if (st.lang && t.language !== st.lang) return false;
      if (st.range !== "all") {
        const days = st.range === "today" ? 0 : Number(st.range);
        const cutoff = new Date(); cutoff.setHours(0, 0, 0, 0); cutoff.setDate(cutoff.getDate() - days);
        if (t.created_at < cutoff.getTime()) return false;
      }
      return true;
    });
    if (st.sort === "old") list = list.slice().reverse();
    const langs = [...new Set(all.map((t) => t.language).filter(Boolean))].sort();

    const toolbar = `
      <div class="card card-pad" style="margin-bottom:14px">
        <div class="row">
          <div class="field" style="flex:2;min-width:180px">
            <label>Search</label>
            <input class="input" id="hQuery" placeholder="Search transcripts…" value="${PF.esc(st.query)}">
          </div>
          <div class="field"><label>Language</label>
            <select class="select" id="hLang"><option value="">All</option>
              ${langs.map((l) => `<option value="${PF.esc(l)}" ${st.lang === l ? "selected" : ""}>${PF.esc(PF.LANGUAGES.find((x) => x[0] === l)?.[1] || l)}</option>`).join("")}
            </select></div>
          <div class="field"><label>Date</label>
            <select class="select" id="hRange">
              <option value="all" ${st.range === "all" ? "selected" : ""}>All time</option>
              <option value="today" ${st.range === "today" ? "selected" : ""}>Today</option>
              <option value="7" ${st.range === "7" ? "selected" : ""}>Last 7 days</option>
              <option value="30" ${st.range === "30" ? "selected" : ""}>Last 30 days</option>
            </select></div>
          <div class="field"><label>Sort</label>
            <select class="select" id="hSort">
              <option value="new" ${st.sort === "new" ? "selected" : ""}>Newest first</option>
              <option value="old" ${st.sort === "old" ? "selected" : ""}>Oldest first</option>
            </select></div>
        </div>
        <div class="row" style="margin-top:12px">
          <button class="btn btn-sm" id="hSelectAll">${list.length ? "Select all" : "Select all"}</button>
          <span class="chip" id="hSelCount" ${st.sel.size ? "" : 'style="display:none"'}>${st.sel.size} selected</span>
          <button class="btn btn-sm" id="hExportSel" ${st.sel.size ? "" : "disabled"}>${PF.icon("download")} Export selected</button>
          <button class="btn btn-sm btn-danger" id="hDelSel" ${st.sel.size ? "" : "disabled"}>${PF.icon("trash")} Delete selected</button>
          <div class="spacer"></div>
          <button class="btn btn-sm" id="hExportAll" ${list.length ? "" : "disabled"}>${PF.icon("download")} Export all</button>
          <button class="btn btn-sm btn-danger" id="hClearAll" ${all.length ? "" : "disabled"}>${PF.icon("trash")} Delete all history</button>
        </div>
      </div>`;

    let listHtml;
    if (!all.length) {
      listHtml = `<div class="card"><div class="empty">${PF.icon("history")}<b>No transcripts yet</b><p>Dictate something and it will be saved here — with the original recognizer output preserved alongside the cleaned text.</p></div></div>`;
    } else if (!list.length) {
      listHtml = `<div class="card"><div class="empty">${PF.icon("search")}<b>Nothing matches your filters</b><p>Try clearing the search or date filters.</p></div></div>`;
    } else {
      listHtml = `<div class="card">${list.map((t) => `
        <div class="hist-item" data-id="${t.id}">
          <div class="h-check"><input type="checkbox" data-sel="${t.id}" ${st.sel.has(t.id) ? "checked" : ""} aria-label="Select transcript"></div>
          <div class="h-main" data-open="${t.id}">
            <div class="h-text">${PF.esc((t.cleaned_text || t.original_text || "").slice(0, 180))}</div>
            <div class="h-meta">
              <span>${PF.fmtDate(t.created_at)}</span><span>·</span>
              <span>${PF.plural(t.word_count ?? PF.wordCount(t.cleaned_text), "word")}</span><span>·</span>
              <span>${PF.esc(PF.LANGUAGES.find((x) => x[0] === t.language)?.[1] || t.language || "—")}</span>
              ${t.original_text !== t.cleaned_text ? '<span class="chip" style="padding:0 7px">cleaned</span>' : ""}
              ${t.refined_text ? '<span class="chip chip-accent" style="padding:0 7px">AI refined</span>' : ""}
            </div>
          </div>
          <div class="h-actions">
            <button class="btn btn-ghost btn-sm btn-icon" data-copy="${t.id}" title="Copy">${PF.icon("copy")}</button>
            <button class="btn btn-ghost btn-sm btn-icon" data-del="${t.id}" title="Delete">${PF.icon("trash")}</button>
          </div>
        </div>`).join("")}</div>`;
    }

    el.insertAdjacentHTML("beforeend", toolbar + listHtml);

    // wire
    const rerender = () => this.refresh();
    const q = PF.$("#hQuery", el);
    let qT;
    q.addEventListener("input", () => { clearTimeout(qT); qT = setTimeout(() => { st.query = q.value; rerender(); }, 220); });
    PF.$("#hLang", el).addEventListener("change", (e) => { st.lang = e.target.value; rerender(); });
    PF.$("#hRange", el).addEventListener("change", (e) => { st.range = e.target.value; rerender(); });
    PF.$("#hSort", el).addEventListener("change", (e) => { st.sort = e.target.value; rerender(); });
    PF.$("#hSelectAll", el).addEventListener("click", () => {
      if (st.sel.size >= list.length) st.sel.clear();
      else list.forEach((t) => st.sel.add(t.id));
      rerender();
    });
    el.querySelectorAll("[data-sel]").forEach((c) => c.addEventListener("change", () => {
      const id = Number(c.dataset.sel);
      c.checked ? st.sel.add(id) : st.sel.delete(id);
      rerender();
    }));
    PF.$("#hExportSel", el).addEventListener("click", () => this._export(list.filter((t) => st.sel.has(t.id))));
    PF.$("#hDelSel", el).addEventListener("click", async () => {
      const yes = await PF.confirm({ title: `Delete ${PF.plural(st.sel.size, "transcript")}?`, message: "This permanently removes the selected transcripts from local storage. Export first if you need a copy.", confirmLabel: "Delete", danger: true });
      if (!yes) return;
      for (const id of st.sel) await PF.store.del("transcriptions", id);
      st.sel.clear();
      PF.toast("Deleted", "ok");
      rerender();
    });
    PF.$("#hExportAll", el).addEventListener("click", () => this._export(list));
    PF.$("#hClearAll", el).addEventListener("click", async () => {
      const yes = await PF.confirm({
        title: "Delete all transcript history?",
        message: `This permanently removes <b>${PF.plural(all.length, "transcript")}</b> from this browser's local storage. Consider exporting first.`,
        confirmLabel: "Delete everything", danger: true,
        extra: `<div style="margin-top:10px"><button class="btn btn-sm" id="exportFirst">${PF.icon("download")} Export first</button></div>`,
      });
      if (!yes) return;
      await PF.store.clear("transcriptions");
      st.sel.clear();
      PF.toast("All transcripts deleted", "ok");
      rerender();
    });
    const exportFirst = () => { this._export(list); };
    setTimeout(() => { const b = PF.$("#exportFirst"); if (b) b.addEventListener("click", exportFirst); }, 0);

    el.querySelectorAll("[data-open]").forEach((r) => r.addEventListener("click", () => this._openEditor(Number(r.dataset.open))));
    el.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
      const t = list.find((x) => x.id === Number(b.dataset.copy));
      const ok = await PF.copyText((t && (t.refined_text || t.cleaned_text)) || "");
      PF.toast(ok ? "Copied" : "Clipboard blocked", ok ? "ok" : "warn");
    }));
    el.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      const yes = await PF.confirm({ title: "Delete this transcript?", message: "The original and cleaned text will be removed permanently.", confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await PF.store.del("transcriptions", Number(b.dataset.del));
      st.sel.delete(Number(b.dataset.del));
      PF.toast("Deleted", "ok");
      rerender();
    }));
    el.querySelectorAll("[data-goto]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); PF.router.go(a.dataset.goto); }));
  },

  _export(list) {
    if (!list.length) { PF.toast("Nothing to export", "warn"); return; }
    const stamp = new Date().toISOString().slice(0, 10);
    PF.modal.open({
      title: "Export transcripts",
      body: `<p class="muted" style="margin:0 0 4px;font-size:13px">${PF.plural(list.length, "transcript")} will be exported. Documents live only in this browser — this is the documented way to take them elsewhere.</p>`,
      actions: [
        { label: "Plain text (.txt)", onClick: () => { PF.downloadFile(`prepflow-transcripts-${stamp}.txt`, this._toTxt(list)); PF.toast("TXT exported", "ok"); } },
        { label: "CSV (.csv)", onClick: () => { PF.downloadFile(`prepflow-transcripts-${stamp}.csv`, this._toCsv(list), "text/csv"); PF.toast("CSV exported", "ok"); } },
        { label: "JSON (.json)", kind: "primary", onClick: () => { PF.downloadFile(`prepflow-transcripts-${stamp}.json`, JSON.stringify(list.map((t) => ({
          id: t.id, original_text: t.original_text, cleaned_text: t.cleaned_text, refined_text: t.refined_text || null,
          language: t.language, model_id: t.model_id, engine_id: t.engine_id, duration_ms: t.duration_ms,
          word_count: t.word_count, created_at: new Date(t.created_at).toISOString(), updated_at: new Date(t.updated_at).toISOString(),
        })), null, 2), "application/json"); PF.toast("JSON exported", "ok"); } },
      ],
    });
  },

  _toTxt(list) {
    return list.map((t) =>
      `[${new Date(t.created_at).toISOString()} · ${t.language || "—"} · ${PF.plural(t.word_count ?? PF.wordCount(t.cleaned_text), "word")}]
ORIGINAL: ${t.original_text}
CLEANED:  ${t.cleaned_text}${t.refined_text ? `\nREFINED:  ${t.refined_text}` : ""}
`).join("\n");
  },

  _toCsv(list) {
    const q = (v) => { v = String(v == null ? "" : v); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    const rows = [["created_at", "language", "word_count", "original_text", "cleaned_text", "refined_text", "model_id", "engine_id", "duration_ms"]];
    for (const t of list) rows.push([
      new Date(t.created_at).toISOString(), t.language, t.word_count ?? PF.wordCount(t.cleaned_text),
      t.original_text, t.cleaned_text, t.refined_text || "", t.model_id, t.engine_id, t.duration_ms,
    ]);
    return rows.map((r) => r.map(q).join(",")).join("\n");
  },

  async _openEditor(id) {
    const t = await PF.store.get("transcriptions", id).catch(() => null);
    if (!t) { PF.toast("Transcript not found", "warn"); return; }
    const body = document.createElement("div");
    body.innerHTML = `
      <div class="tabbar" data-tabs>
        <button class="on" data-tab="edit">Edit transcript</button>
        <button data-tab="original">Original vs. cleaned</button>
        ${t.refined_text ? '<button data-tab="refined">AI refinement</button>' : ""}
      </div>
      <div data-pane="edit">
        <label class="compare-label" style="margin-top:2px">Cleaned text (editable)</label>
        <textarea class="input" id="edText" rows="6">${PF.esc(t.cleaned_text || "")}</textarea>
        <div class="hint">Edits update this copy only — the original recognizer output below stays untouched.</div>
      </div>
      <div data-pane="original" class="hidden">
        <div class="compare-grid">
          <div><div class="compare-label">Original recognizer output</div><div class="compare-box">${PF.esc(t.original_text)}</div></div>
          <div><div class="compare-label">Cleaned result</div><div class="compare-box">${PF.esc(t.cleaned_text)}</div></div>
        </div>
        <div class="compare-label" style="margin-top:10px">Deterministic changes</div>
        <div class="diff compare-box">${PF.renderDiffHtml(t.original_text, t.cleaned_text)}</div>
      </div>
      ${t.refined_text ? `
      <div data-pane="refined" class="hidden">
        <div class="compare-grid">
          <div><div class="compare-label">Cleaned local transcript</div><div class="compare-box">${PF.esc(t.cleaned_text)}</div></div>
          <div><div class="compare-label">${PF.icon("spark")} AI refined</div><div class="compare-box">${PF.esc(t.refined_text)}</div></div>
        </div>
      </div>` : ""}
      <div class="row row-tight" style="margin-top:10px">
        <span class="chip">${PF.fmtDate(t.created_at)}</span>
        <span class="chip">${PF.esc(t.language || "—")}</span>
        <span class="chip">${PF.esc(PF.Models.get(t.model_id)?.name || t.model_id || "—")}</span>
        <span class="chip">${PF.esc(t.engine_id || "—")}</span>
        <span class="chip">${PF.plural(t.word_count ?? PF.wordCount(t.cleaned_text), "word")}</span>
      </div>`;
    body.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => {
      body.querySelectorAll("[data-tab]").forEach((x) => x.classList.toggle("on", x === b));
      body.querySelectorAll("[data-pane]").forEach((p) => p.classList.toggle("hidden", p.dataset.pane !== b.dataset.tab));
    }));
    PF.modal.open({
      title: "Transcript", wide: true, body,
      actions: [
        { label: "Copy", onClick: async () => { await PF.copyText(PF.$("#edText").value); PF.toast("Copied", "ok"); } },
        {
          label: "Save changes", kind: "primary", icon: "check",
          onClick: async () => {
            const txt = PF.$("#edText").value;
            await PF.store.put("transcriptions", { ...t, cleaned_text: txt, word_count: PF.wordCount(txt), updated_at: Date.now() });
            PF.toast("Transcript updated", "ok");
            this.refresh();
          },
        },
      ],
    });
  },
};
