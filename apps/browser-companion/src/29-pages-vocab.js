/* PrepFlow — Vocabulary (§10.5), Snippets (lifetime), Writing Profiles (subscription) */
"use strict";

PF.pages.vocabulary = {
  title: "Vocabulary",
  state: { query: "", cat: "" },

  async render(el) { this.el = el; await this.refresh(); },

  async refresh() {
    const el = this.el;
    if (!el) return;
    const rules = await PF.Vocab.load(true);
    const cats = [...new Set(rules.map((r) => r.category))].sort();
    let list = rules.filter((r) => {
      if (this.state.query && !(r.term + " " + r.replacement).toLowerCase().includes(this.state.query.toLowerCase())) return false;
      if (this.state.cat && r.category !== this.state.cat) return false;
      return true;
    });

    el.innerHTML = `
      <p class="page-desc">Custom terms and replacements applied deterministically during cleanup — whole-term matching only, so short terms never corrupt neighboring words. Included in the lifetime core.</p>
      <div class="toolbar">
        <input class="input" id="vQuery" placeholder="Search terms…" value="${PF.esc(this.state.query)}" style="width:220px">
        <select class="select" id="vCat" style="width:150px"><option value="">All categories</option>
          ${cats.map((c) => `<option ${this.state.cat === c ? "selected" : ""}>${PF.esc(c)}</option>`).join("")}
        </select>
        <span class="chip chip-ok"><span class="dot"></span> Lifetime feature</span>
        <div class="spacer"></div>
        <button class="btn btn-primary" id="vAdd">${PF.icon("plus")} Add term</button>
      </div>
      <div class="card" style="margin-bottom:14px">
        ${list.length ? `
        <div class="table-wrap"><table class="table">
          <thead><tr><th>Term</th><th>Replacement</th><th>Category</th><th>Pronunciation</th><th>Matching</th><th></th></tr></thead>
          <tbody>${list.map((r) => `
            <tr>
              <td><b>${PF.esc(r.term)}</b></td>
              <td>${r.replacement ? PF.esc(r.replacement) : '<span class="dim">(remove term)</span>'}</td>
              <td><span class="chip">${PF.esc(r.category)}</span></td>
              <td class="muted">${PF.esc(r.pronunciation || "—")}</td>
              <td>${r.match_mode === "exact" ? "case-sensitive" : "case-insensitive"}</td>
              <td style="white-space:nowrap">
                <button class="btn btn-ghost btn-sm btn-icon" data-edit="${r.id}" title="Edit">${PF.icon("edit")}</button>
                <button class="btn btn-ghost btn-sm btn-icon" data-vdel="${r.id}" title="Delete">${PF.icon("trash")}</button>
              </td>
            </tr>`).join("")}</tbody>
        </table></div>` : `<div class="empty">${PF.icon("book")}<b>No vocabulary yet</b><p>Add terms the recognizer keeps getting wrong — names, jargon, abbreviations — with the exact replacement you want.</p></div>`}
      </div>
      <div class="card">
        <div class="card-head">${PF.icon("play")}<h3>Test area</h3></div>
        <div class="card-body">
          <textarea class="input" id="vTestIn" rows="3" placeholder="Paste text to preview how vocabulary rules apply…">i use prepflow with kubernetes and vs code every day</textarea>
          <div class="row" style="margin-top:10px"><button class="btn btn-sm" id="vTestRun">${PF.icon("play")} Apply rules</button>
            <span class="hint">Hover highlights to see which rule matched.</span></div>
          <div id="vTestOut" style="margin-top:12px"></div>
        </div>
      </div>`;

    // wire
    const rerender = () => this.refresh();
    let qT;
    PF.$("#vQuery", el).addEventListener("input", (e) => { clearTimeout(qT); qT = setTimeout(() => { this.state.query = e.target.value; rerender(); }, 220); });
    PF.$("#vCat", el).addEventListener("change", (e) => { this.state.cat = e.target.value; rerender(); });
    PF.$("#vAdd", el).addEventListener("click", () => this._editor());
    el.querySelectorAll("[data-edit]").forEach((b) => b.addEventListener("click", async () => {
      const r = rules.find((x) => x.id === Number(b.dataset.edit));
      if (r) this._editor(r);
    }));
    el.querySelectorAll("[data-vdel]").forEach((b) => b.addEventListener("click", async () => {
      const r = rules.find((x) => x.id === Number(b.dataset.vdel));
      const yes = await PF.confirm({ title: `Delete “${r.term}”?`, message: "The term and its replacement will be removed.", confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await PF.Vocab.remove(r.id);
      PF.toast("Term deleted", "ok");
      rerender();
    }));
    PF.$("#vTestRun", el).addEventListener("click", () => {
      const text = PF.$("#vTestIn").value;
      const { html, result, matches } = PF.Vocab.highlight(text, rules);
      PF.$("#vTestOut", el).innerHTML = `
        <div class="compare-grid">
          <div><div class="compare-label">Input — ${matches.length} match${matches.length === 1 ? "" : "es"}</div>
            <div class="compare-box diff-plain">${html || PF.esc(text) || '<span class="dim">(empty)</span>'}</div></div>
          <div><div class="compare-label">${PF.icon("check")} After rules</div>
            <div class="compare-box">${PF.esc(result)}</div></div>
        </div>`;
    });

    // import / export
    const addImportExport = () => {};
    const impExp = document.createElement("div");
    impExp.className = "row";
    impExp.style.marginTop = "12px";
    impExp.innerHTML = `
      <button class="btn btn-sm" id="vImport">${PF.icon("upload")} Import CSV</button>
      <button class="btn btn-sm" id="vExport" ${rules.length ? "" : "disabled"}>${PF.icon("download")} Export CSV</button>
      <span class="hint">CSV columns: term, replacement, category, pronunciation, match_mode (ci | exact)</span>`;
    PF.$(".toolbar", el).appendChild(impExp);
    impExp.querySelector("#vExport").addEventListener("click", () => {
      PF.downloadFile("prepflow-vocabulary.csv", PF.Vocab.toCSV(rules), "text/csv");
      PF.toast("Vocabulary CSV exported", "ok");
    });
    impExp.querySelector("#vImport").addEventListener("click", () => this._import(rules.length));
  },

  _editor(rule) {
    const isNew = !rule;
    const body = document.createElement("div");
    body.innerHTML = `
      <div class="grid grid-2">
        <div class="field"><label>Term (as it appears in transcripts)</label>
          <input class="input" id="veTerm" value="${PF.esc(rule?.term || "")}" placeholder="e.g. prepflow, dr martinez, sql"></div>
        <div class="field"><label>Replacement</label>
          <input class="input" id="veRep" value="${PF.esc(rule?.replacement ?? "")}" placeholder="e.g. PrepFlow — leave empty to remove the term"></div>
        <div class="field"><label>Category</label>
          <input class="input" id="veCat" value="${PF.esc(rule?.category || "General")}" placeholder="People, Technical, Medical…"></div>
        <div class="field"><label>Pronunciation hint <span class="dim">(optional, informational)</span></label>
          <input class="input" id="vePron" value="${PF.esc(rule?.pronunciation || "")}" placeholder="e.g. “sequel” for SQL"></div>
      </div>
      <div class="field" style="margin-top:12px"><label>Matching</label>
        <div class="radio-row" id="veMode">
          <label class="radio-pill"><input type="radio" name="mode" value="ci" ${(!rule || rule.match_mode !== "exact") ? "checked" : ""}><span>Case-insensitive (whole term)</span></label>
          <label class="radio-pill"><input type="radio" name="mode" value="exact" ${rule?.match_mode === "exact" ? "checked" : ""}><span>Case-sensitive (whole term)</span></label>
        </div>
        <div class="hint">Whole-term matching with word boundaries — the term “art” will never alter “start”.</div>
      </div>`;
    PF.modal.open({
      title: isNew ? "Add vocabulary term" : "Edit vocabulary term", body,
      actions: [
        { label: "Cancel" },
        {
          label: isNew ? "Add term" : "Save", kind: "primary", icon: "check",
          onClick: async () => {
            const term = PF.$("#veTerm").value.trim();
            if (!term) { PF.toast("Term is required", "warn"); return false; }
            const mode = body.querySelector('input[name="mode"]:checked').value;
            try {
              await PF.Vocab.save({
                id: rule?.id, term,
                replacement: PF.$("#veRep").value,
                category: PF.$("#veCat").value.trim() || "General",
                pronunciation: PF.$("#vePron").value.trim(),
                match_mode: mode,
                created_at: rule?.created_at,
              });
              PF.toast(isNew ? "Term added" : "Term saved", "ok");
              this.refresh();
            } catch (e) { PF.toast(e.message, "danger"); return false; }
          },
        },
      ],
    });
  },

  _import(existingCount) {
    const body = document.createElement("div");
    body.innerHTML = `
      <p class="muted" style="margin:0 0 10px;font-size:13px">Import rules from a CSV file. Existing terms with the same text and matching mode are skipped. ${existingCount} rule${existingCount === 1 ? "" : "s"} currently active.</p>
      <input type="file" id="vFile" accept=".csv,text/csv" class="input" style="padding:6px">
      <div class="hint" style="margin:8px 0 10px">…or paste CSV content:</div>
      <textarea class="input" id="vPaste" rows="5" placeholder="term,replacement,category,pronunciation,match_mode&#10;prepflow,PrepFlow,Product,,ci"></textarea>`;
    PF.modal.open({
      title: "Import vocabulary from CSV", body,
      actions: [
        { label: "Cancel" },
        {
          label: "Import", kind: "primary", icon: "upload",
          onClick: async () => {
            let text = PF.$("#vPaste").value;
            const f = PF.$("#vFile").files[0];
            if (f) text = await f.text();
            if (!text.trim()) { PF.toast("Nothing to import", "warn"); return false; }
            const { rules, error } = PF.Vocab.rulesFromCSV(text);
            if (error) { PF.toast(error, "danger"); return false; }
            const rep = await PF.Vocab.addMany(rules);
            PF.toast(`Imported ${rep.added} term${rep.added === 1 ? "" : "s"}${rep.skipped ? `, skipped ${rep.skipped} (duplicates or invalid)` : ""}`, rep.added ? "ok" : "warn");
            this.refresh();
          },
        },
      ],
    });
  },
};

/* ================= Snippets (lifetime core) ================= */
PF.pages.snippets = {
  title: "Snippets",

  async render(el) { this.el = el; await this.refresh(); },

  async refresh() {
    const el = this.el;
    if (!el) return;
    const list = (await PF.store.all("snippets")).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    el.innerHTML = `
      <p class="page-desc">Reusable text blocks with typing triggers. Type a trigger in the Notes app (or any text field in the production app) and it expands automatically. Included in the lifetime core.</p>
      <div class="toolbar">
        <button class="btn btn-primary" id="sAdd">${PF.icon("plus")} Add snippet</button>
        <span class="chip chip-ok"><span class="dot"></span> Lifetime feature</span>
      </div>
      <div class="card">
        ${list.length ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Name</th><th>Trigger</th><th>Content</th><th></th></tr></thead>
          <tbody>${list.map((s) => `
            <tr>
              <td><b>${PF.esc(s.name)}</b></td>
              <td><span class="kbd">${PF.esc(s.trigger)}</span></td>
              <td class="muted" style="max-width:320px">${PF.esc((s.content || "").replace(/\n/g, " ⏎ ").slice(0, 90))}</td>
              <td style="white-space:nowrap">
                <button class="btn btn-ghost btn-sm btn-icon" data-sins="${s.id}" title="Insert into Notes now">${PF.icon("target")}</button>
                <button class="btn btn-ghost btn-sm btn-icon" data-sedit="${s.id}" title="Edit">${PF.icon("edit")}</button>
                <button class="btn btn-ghost btn-sm btn-icon" data-sdel="${s.id}" title="Delete">${PF.icon("trash")}</button>
              </td>
            </tr>`).join("")}</tbody>
        </table></div>` : `<div class="empty">${PF.icon("snippet")}<b>No snippets yet</b><p>Add a trigger like <span class="kbd">sig</span> that expands into your sign-off.</p></div>`}
      </div>`;
    const rerender = () => this.refresh();
    PF.$("#sAdd", el).addEventListener("click", () => this._editor());
    el.querySelectorAll("[data-sedit]").forEach((b) => b.addEventListener("click", () => {
      this._editor(list.find((s) => s.id === Number(b.dataset.sedit)));
    }));
    el.querySelectorAll("[data-sdel]").forEach((b) => b.addEventListener("click", async () => {
      const yes = await PF.confirm({ title: "Delete snippet?", message: "The trigger will stop expanding.", confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await PF.store.del("snippets", Number(b.dataset.sdel));
      PF.toast("Snippet deleted", "ok");
      rerender();
    }));
    el.querySelectorAll("[data-sins]").forEach((b) => b.addEventListener("click", async () => {
      const s = list.find((x) => x.id === Number(b.dataset.sins));
      const ok = PF.Notepad.insertAtCursor(s.content);
      if (ok) PF.toast(`Inserted “${s.name}” into Notes`, "ok");
      else {
        const c = await PF.copyText(s.content);
        PF.toast(c ? "Notes not focused — copied to clipboard instead" : "Notes not focused and clipboard blocked", "warn");
      }
    }));
  },

  _editor(sn) {
    const isNew = !sn;
    const body = document.createElement("div");
    body.innerHTML = `
      <div class="field"><label>Name</label><input class="input" id="seName" value="${PF.esc(sn?.name || "")}" placeholder="Sign-off"></div>
      <div class="field" style="margin-top:10px"><label>Trigger (letters/numbers)</label>
        <input class="input" id="seTrig" value="${PF.esc(sn?.trigger || "")}" placeholder="sig"></div>
      <div class="field" style="margin-top:10px"><label>Content</label>
        <textarea class="input" id="seContent" rows="5" placeholder="Best regards,&#10;Alex">${PF.esc(sn?.content || "")}</textarea></div>`;
    PF.modal.open({
      title: isNew ? "Add snippet" : "Edit snippet", body,
      actions: [
        { label: "Cancel" },
        {
          label: isNew ? "Add" : "Save", kind: "primary", icon: "check",
          onClick: async () => {
            const name = PF.$("#seName").value.trim();
            const trigger = PF.$("#seTrig").value.trim().toLowerCase();
            const content = PF.$("#seContent").value;
            if (!name || !trigger || !content.trim()) { PF.toast("Name, trigger and content are required", "warn"); return false; }
            if (!/^[a-z0-9_]+$/.test(trigger)) { PF.toast("Trigger may only contain letters, numbers and underscore", "warn"); return false; }
            const sn2 = { name, trigger, content, created_at: sn?.created_at || Date.now(), updated_at: Date.now() };
            if (sn?.id != null) sn2.id = sn.id; // undefined ids are invalid IDB keys
            await PF.store.put("snippets", sn2);
            PF.toast(isNew ? "Snippet added" : "Snippet saved", "ok");
            this.refresh();
          },
        },
      ],
    });
  },
};

/* ================= Writing profiles (AI subscription) ================= */
PF.pages.profiles = {
  title: "Writing Profiles",

  async render(el) { this.el = el; await this.refresh(); },

  async refresh() {
    const el = this.el;
    if (!el) return;
    const list = await PF.Profiles.load();
    const sub = PF.Licensing.subState();

    const gate = !sub.allowed ? `
      <div class="callout warn" style="margin:14px 0">${PF.icon("key")}
        <div class="c-body"><b>Writing profiles are part of the AI writing subscription.</b>
        They carry the instructions applied by AI refinement actions. Your dictation, cleanup, vocabulary, snippets and history are unaffected.
        <div style="margin-top:8px"><button class="btn btn-sm" data-golicense>${PF.icon("key")} Manage subscription</button></div></div>
      </div>` : "";

    el.innerHTML = `
      <p class="page-desc">Named instruction sets for AI refinement — e.g. “Consultant: formal, concise, no contractions”. Subscription entitlement; viewing stays available if a subscription expires.</p>
      ${gate}
      <div class="row" style="margin-bottom:12px">
        <button class="btn btn-primary" id="pAdd" ${sub.allowed ? "" : "disabled"}>${PF.icon("plus")} Add profile</button>
        <span class="chip ${sub.allowed ? "chip-accent" : "chip-warn"}"><span class="dot"></span> ${sub.allowed ? "Subscription active" : "Subscription feature"}</span>
      </div>
      <div class="card">
        ${list.length ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Profile</th><th>Instructions</th><th>Default</th><th></th></tr></thead>
          <tbody>${list.map((p) => `
            <tr>
              <td><b>${PF.esc(p.name)}</b></td>
              <td class="muted" style="max-width:380px">${PF.esc(p.instructions.slice(0, 110))}</td>
              <td>${p.is_default ? '<span class="chip chip-ok">default</span>' : ""}</td>
              <td style="white-space:nowrap">
                <button class="btn btn-ghost btn-sm btn-icon" data-pedit="${p.id}" title="${sub.allowed ? "Edit" : "Editing requires an active subscription"}" ${sub.allowed ? "" : "disabled"}>${PF.icon("edit")}</button>
                <button class="btn btn-ghost btn-sm btn-icon" data-pdel="${p.id}" title="${sub.allowed ? "Delete" : "Deleting requires an active subscription"}" ${sub.allowed ? "" : "disabled"}>${PF.icon("trash")}</button>
              </td>
            </tr>`).join("")}</tbody>
        </table></div>` : `<div class="empty">${PF.icon("snippet")}<b>No writing profiles</b><p>${sub.allowed ? "Create one to reuse your favorite refinement instructions." : "Profiles appear here once created while a subscription is active."}</p></div>`}
      </div>`;
    PF.$("#pAdd", el).addEventListener("click", () => this._editor());
    el.querySelectorAll("[data-pedit]").forEach((b) => b.addEventListener("click", () => {
      this._editor(list.find((p) => p.id === Number(b.dataset.pedit)));
    }));
    el.querySelectorAll("[data-pdel]").forEach((b) => b.addEventListener("click", async () => {
      const yes = await PF.confirm({ title: "Delete this profile?", message: "AI refinement will lose these instructions.", confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await PF.Profiles.remove(Number(b.dataset.pdel));
      PF.toast("Profile deleted", "ok");
      this.refresh();
    }));
    el.querySelectorAll("[data-golicense]").forEach((b) => b.addEventListener("click", () => PF.router.go("license")));
  },

  _editor(profile) {
    const isNew = !profile;
    const body = document.createElement("div");
    body.innerHTML = `
      <div class="field"><label>Profile name</label><input class="input" id="peName" value="${PF.esc(profile?.name || "")}" placeholder="Consultant"></div>
      <div class="field" style="margin-top:10px"><label>Instructions (applied by AI refinement)</label>
        <textarea class="input" id="peIns" rows="4" placeholder="formal, concise, no contractions, professional tone">${PF.esc(profile?.instructions || "")}</textarea>
        <div class="hint">This prototype recognizes intents like: uppercase, lowercase, formal, casual, concise, bullets, no contractions.</div></div>
      <label class="row row-tight" style="margin-top:10px;font-size:13px">
        <input type="checkbox" id="peDefault" ${profile?.is_default ? "checked" : ""}> Use as default profile
      </label>`;
    PF.modal.open({
      title: isNew ? "Add writing profile" : "Edit writing profile", body,
      actions: [
        { label: "Cancel" },
        {
          label: isNew ? "Add" : "Save", kind: "primary", icon: "check",
          onClick: async () => {
            try {
              await PF.Profiles.save({
                id: profile?.id, name: PF.$("#peName").value,
                instructions: PF.$("#peIns").value,
                is_default: PF.$("#peDefault").checked,
                created_at: profile?.created_at,
              });
              PF.toast(isNew ? "Profile added" : "Profile saved", "ok");
              this.refresh();
            } catch (e) { PF.toast(e.message, "danger"); return false; }
          },
        },
      ],
    });
  },
};
