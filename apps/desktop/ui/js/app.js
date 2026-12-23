/* PrepFlow desktop main window — dashboard, history, vocabulary, snippets,
   models, license and settings. In Tauri mode every action goes through
   the Rust backend; in a browser it runs on the mock adapter. */
"use strict";

/* ------------------------------ router ------------------------------- */
const Pages = {};
const router = {
  current: null,
  go(name) {
    if (!Pages[name]) name = "dashboard";
    this.current = name;
    PF.$$("#nav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === name));
    PF.$("#pageTitle").textContent = Pages[name].title;
    const root = PF.$("#pageRoot");
    root.innerHTML = "";
    Pages[name].render(root);
  },
};

const NAV = [
  { label: "Workspace", items: [["dashboard", "Dashboard", "home"], ["history", "History", "history"]] },
  { label: "Library", items: [["vocabulary", "Vocabulary", "book"], ["snippets", "Snippets", "snippet"], ["profiles", "Profiles", "spark"]] },
  { label: "System", items: [["models", "Models", "cpu"], ["license", "License", "key"], ["settings", "Settings", "settings"]] },
];

/* ------------------------------ helpers ------------------------------ */
const el = {
  card: (inner) => `<div class="card">${inner}</div>`,
  callout: (kind, title, body) => `<div class="callout ${kind}">${PF.icon(kind === "info" ? "info" : kind === "ok" ? "check" : "alert")}<div class="c-body">${title ? `<b>${title}</b> ` : ""}${body || ""}</div></div>`,
  settingRow: (lbl, sub, control) => `<div class="setting-row"><div><div class="lbl">${lbl}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div><div class="right">${control}</div></div>`,
  switch: (id, checked) => `<label class="switch"><input type="checkbox" id="${id}" ${checked ? "checked" : ""}><span class="track"></span><span class="thumb"></span></label>`,
  kv: (pairs) => `<dl class="kv">${pairs.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>`,
};

function downloadFile(name, content, mime) {
  const blob = new Blob([content], { type: mime || "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch (e) { return false; }
}

/* ------------------------------ dashboard ---------------------------- */
Pages.dashboard = {
  title: "Dashboard",
  async render(root) {
    const info = await Backend.appInfo();
    const settings = await Backend.settings.get();
    const count = await Backend.transcripts.count();
    const lic = await Backend.license.status();
    const sub = await Backend.subscription.state();
    const last = (await Backend.transcripts.list({ limit: 5 })) || [];
    const inTauri = Backend.mode === "tauri";

    const facts = [
      ["Engine", info.features.local_asr ? "whisper.cpp (local)" : "not compiled in"],
      ["Insertion", info.features.insertion ? "safe typing · target-checked" : "not compiled in"],
      ["History", `${count} transcript${count === 1 ? "" : "s"} · ${settings.retention_days ? settings.retention_days + " days" : "kept forever"}`],
      ["Lifetime core", lic.licensed ? `Tier ${lic.tier}` : "unlicensed"],
      ["AI subscription", sub.gate.state || "none"],
    ];
    root.innerHTML = `
      <p class="page-desc">Press <span class="kbd">${PF.esc(settings.hotkey_start_stop)}</span> anywhere in the OS, speak, and press it again. Your text runs through local cleanup and is typed into the focused application — never pasted blind. The floating overlay shows every state.</p>

      ${inTauri ? "" : el.callout("info", "Browser mock mode.", "You are viewing the desktop UI outside the app — data lives in this browser's localStorage. Run the Tauri app for real microphone dictation.")}

      <div class="toolbar">
        <button class="btn btn-primary" id="dashDictate">${PF.icon("mic")} Dictate now</button>
        <span class="chip"><span class="kbd">${PF.esc(settings.hotkey_start_stop)}</span> global</span>
        <span class="chip chip-accent">${PF.icon("cpu")} ${PF.esc(settings.active_model)}</span>
        <span class="chip">${PF.esc(settings.language)}</span>
        <span class="chip ${settings.auto_insert ? "chip-ok" : ""}">${PF.icon("target")} auto-insert ${settings.auto_insert ? "on" : "off"}</span>
      </div>

      <div class="fact-strip">
        ${facts.map(([label, value]) => `<div class="fact"><div class="f-label">${label}</div><div class="f-value">${PF.esc(value)}</div></div>`).join("")}
      </div>

      <div class="grid grid-2">
        <div class="card">
          <div class="card-head"><h3>Pipeline test area</h3><div class="right"><span class="dim" style="font-size:11px">deterministic · always local</span></div></div>
          <div class="card-body" id="dashPreview"></div>
        </div>
        <div class="card">
          <div class="card-head"><h3>Recent transcripts</h3>
            <div class="right"><button class="btn btn-ghost btn-sm" id="dashAll">${PF.icon("history")} All history</button></div></div>
          ${last.length ? last.map((t) => `
            <div class="hist-item"><div class="h-main" data-open="${t.id}">
              <div class="h-text">${PF.esc((t.cleaned_text || t.original_text || "").slice(0, 160))}</div>
              <div class="h-meta"><span>${PF.fmtDate(t.created_at)}</span><span>·</span><span>${PF.plural(t.word_count ?? PF.wordCount(t.cleaned_text), "word")}</span>${t.refined_text ? '<span class="chip chip-accent" style="padding:0 7px">AI</span>' : ""}</div>
            </div></div>`).join("")
          : `<div class="empty">${PF.icon("history")}<b>No transcripts yet</b><p>Dictations are saved locally and never leave this device.</p></div>`}
        </div>
      </div>`;

    PF.$("#dashDictate", root).addEventListener("click", async () => {
      try {
        await Backend.dictation.start();
      } catch (e) { PF.toast(e.message || String(e), "warn", 4500); }
    });
    PF.$("#dashAll", root).addEventListener("click", () => router.go("history"));

    // pipeline preview / test area (deterministic, always local)
    PF.$("#dashPreview", root).innerHTML = `
      <textarea class="input" id="prevIn" rows="2" placeholder="Type messy text to preview the deterministic cleanup…">  hi   team   this is   prepflow  ,  it works really   well ..  i i think its great  </textarea>
      <div class="row" style="margin-top:8px"><button class="btn btn-sm" id="prevRun">${PF.icon("play")} Clean it up</button></div>
      <div id="prevOut" style="margin-top:10px"></div>`;
    PF.$("#prevRun", root).addEventListener("click", async () => {
      const raw = PF.$("#prevIn", root).value;
      const r = await Backend.pipelinePreview(raw);
      PF.$("#prevOut", root).innerHTML = `
        <div class="compare-grid">
          <div><div class="compare-label">Original</div><div class="compare-box">${PF.esc(r.original)}</div></div>
          <div><div class="compare-label">${PF.icon("check")} Cleaned</div><div class="compare-box" style="border-color:color-mix(in srgb,var(--ok-strong) 35%,var(--border))">${PF.esc(r.final_text ?? r.final ?? r.finalText ?? "")}</div></div>
        </div>`;
    });
    root.querySelectorAll("[data-open]").forEach((h) => h.addEventListener("click", () => {
      Pages.history.pendingOpen = Number(h.dataset.open);
      router.go("history");
    }));
  },
};

/* ------------------------------ history ------------------------------ */
Pages.history = {
  title: "History",
  async render(root) {
    const list = (await Backend.transcripts.list({})) || [];
    root.innerHTML = `
      <p class="page-desc">Transcripts stay in your app data. The original recognizer output is always preserved next to the cleaned text.</p>
      <div class="toolbar">
        <input class="input" id="hQuery" placeholder="Search transcripts…" style="max-width:280px">
        <button class="btn btn-sm" id="hExport">${PF.icon("download")} Export JSON</button>
        <button class="btn btn-sm btn-danger" id="hClear" ${list.length ? "" : "disabled"}>${PF.icon("trash")} Delete all</button>
      </div>
      <div class="card" id="hList"></div>`;

    const renderList = (items) => {
      PF.$("#hList", root).innerHTML = items.length ? items.map((t) => `
        <div class="hist-item" data-id="${t.id}">
          <div class="h-main" data-edit="${t.id}">
            <div class="h-text">${PF.esc((t.cleaned_text || t.original_text || "").slice(0, 180))}</div>
            <div class="h-meta"><span>${PF.fmtDate(t.created_at)}</span><span>·</span><span>${PF.plural(t.word_count ?? PF.wordCount(t.cleaned_text), "word")}</span>${t.refined_text ? '<span class="chip chip-accent" style="padding:0 7px">AI</span>' : ""}</div>
          </div>
          <div class="row row-tight">
            <button class="btn btn-ghost btn-sm btn-icon" data-copy="${t.id}" title="Copy cleaned text">${PF.icon("copy")}</button>
            <button class="btn btn-ghost btn-sm btn-danger btn-icon" data-del="${t.id}" title="Delete transcript">${PF.icon("trash")}</button>
          </div>
        </div>`).join("") : `<div class="empty">${PF.icon("history")}<b>No transcripts</b><p>Dictate something first.</p></div>`;
      root.querySelectorAll("[data-edit]").forEach((h) => h.addEventListener("click", () => openEditor(Number(h.dataset.edit))));
      root.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
        const t = items.find((x) => String(x.id) === String(b.dataset.copy));
        PF.toast(await copyText((t && (t.refined_text || t.cleaned_text)) || "") ? "Copied" : "Copy blocked", "ok");
      }));
      root.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
        const yes = await PF.confirm({ title: "Delete transcript?", message: "This removes the transcript and its AI refinement from this device. This cannot be undone.", confirmLabel: "Delete", danger: true });
        if (!yes) return;
        await Backend.transcripts.del(Number(b.dataset.del));
        PF.toast("Deleted", "ok");
        router.go("history");
      }));
    };
    renderList(list);
    // dashboard "recent transcript" click → open this transcript's editor
    if (this.pendingOpen != null) {
      const id = this.pendingOpen;
      this.pendingOpen = null;
      if (list.some((t) => Number(t.id) === Number(id))) openEditor(id);
    }

    let qT;
    PF.$("#hQuery", root).addEventListener("input", (e) => {
      clearTimeout(qT);
      qT = setTimeout(async () => {
        renderList(await Backend.transcripts.list({ query: e.target.value }));
      }, 220);
    });
    PF.$("#hExport", root).addEventListener("click", async () => {
      downloadFile(`prepflow-transcripts-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await Backend.transcripts.list({}), null, 2), "application/json");
      PF.toast("Exported", "ok");
    });
    PF.$("#hClear", root).addEventListener("click", async () => {
      const yes = await PF.confirm({ title: "Delete all transcripts?", message: "Every transcript on this device is removed, along with their AI refinements. This cannot be undone.", confirmLabel: "Delete all", danger: true });
      if (!yes) return;
      await Backend.transcripts.clear();
      PF.toast("History cleared", "ok");
      router.go("history");
    });

    async function openEditor(id) {
      const t = await Backend.transcripts.get(id);
      if (!t) return;
      const diff = PF.renderDiffHtml ? PF.renderDiffHtml(t.original_text, t.cleaned_text) : PF.esc(t.cleaned_text);
      PF.modal.open({
        title: "Transcript", wide: true,
        body: `
          <div class="compare-grid">
            <div><div class="compare-label">Original recognizer output</div><div class="compare-box">${PF.esc(t.original_text)}</div></div>
            <div><div class="compare-label">${PF.icon("check")} Cleaned (editable)</div>
              <textarea class="input" id="edText" rows="6">${PF.esc(t.cleaned_text || "")}</textarea></div>
          </div>
          <div class="compare-label" style="margin-top:10px">Deterministic changes</div>
          <div class="diff compare-box">${diff}</div>
          ${t.refined_text ? `<div class="compare-label" style="margin-top:10px">${PF.icon("spark")} AI refined</div><div class="compare-box">${PF.esc(t.refined_text)}</div>` : ""}`,
        actions: [
          { label: "Copy", onClick: async () => { await copyText(PF.$("#edText").value); PF.toast("Copied", "ok"); } },
          { label: "Save", kind: "primary", onClick: async () => { await Backend.transcripts.updateCleaned(t.id, PF.$("#edText").value); PF.toast("Saved", "ok"); router.go("history"); } },
        ],
      });
    }
  },
};

/* ------------------------------ vocabulary --------------------------- */
Pages.vocabulary = {
  title: "Vocabulary",
  async render(root) {
    const rules = (await Backend.vocab.list()) || [];
    root.innerHTML = `
      <p class="page-desc">Custom terms and replacements applied deterministically during cleanup — whole-term matching only, so short terms never corrupt neighboring words. Lifetime feature.</p>
      <div class="toolbar">
        <button class="btn btn-primary btn-sm" id="vAdd">${PF.icon("plus")} Add term</button>
        <span class="chip chip-ok">Lifetime feature</span>
      </div>
      <div class="card">
        ${rules.length ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Term</th><th>Replacement</th><th>Category</th><th>Matching</th><th></th></tr></thead>
          <tbody>${rules.map((r) => `
            <tr><td><b>${PF.esc(r.term)}</b></td>
                <td>${r.replacement ? PF.esc(r.replacement) : '<span class="dim">(remove)</span>'}</td>
                <td><span class="chip">${PF.esc(r.category || "General")}</span></td>
                <td>${r.match_mode === "Exact" || r.match_mode === "exact" ? "case-sensitive" : "case-insensitive"}</td>
                <td class="row row-tight">
                  <button class="btn btn-ghost btn-sm" data-vedit="${r.id}" title="Edit">${PF.icon("edit")}</button>
                  <button class="btn btn-ghost btn-sm btn-danger" data-vdel="${r.id}" title="Delete">${PF.icon("trash")}</button>
                </td></tr>`).join("")}
          </tbody></table></div>`
        : `<div class="empty">${PF.icon("book")}<b>No vocabulary yet</b><p>Add terms the recognizer keeps getting wrong.</p></div>`}
      </div>`;

    const openTermEditor = (existing) => {
      const body = document.createElement("div");
      body.innerHTML = `
        <div class="field"><label>Term</label><input class="input" id="veTerm" placeholder="prepflow" value="${PF.esc(existing ? existing.term : "")}"></div>
        <div class="field" style="margin-top:10px"><label>Replacement</label><input class="input" id="veRep" placeholder="PrepFlow — empty removes the term" value="${PF.esc(existing ? existing.replacement : "")}"></div>
        <div class="field" style="margin-top:10px"><label>Category</label><input class="input" id="veCat" value="${PF.esc(existing ? existing.category : "General")}"></div>
        <div class="field" style="margin-top:10px"><label>Pronunciation hint (optional, informational)</label><input class="input" id="vePron" value="${PF.esc(existing ? existing.pronunciation || "" : "")}"></div>
        <div class="field" style="margin-top:10px"><label>Matching</label>
          <select class="select" id="veMode">
            <option value="ci" ${existing && existing.match_mode === "exact" ? "" : "selected"}>Case-insensitive (whole term)</option>
            <option value="exact" ${existing && existing.match_mode === "exact" ? "selected" : ""}>Case-sensitive (whole term)</option>
          </select>
          <div class="hint" style="margin-top:4px">Whole-term matching only — short terms never corrupt neighboring words.</div></div>`;
      PF.modal.open({
        title: existing ? "Edit vocabulary term" : "Add vocabulary term", body,
        actions: [
          { label: "Cancel" },
          { label: existing ? "Save" : "Add", kind: "primary", onClick: async () => {
            const term = PF.$("#veTerm").value.trim();
            if (!term) { PF.toast("Term is required", "warn"); return false; }
            await Backend.vocab.upsert({
              id: existing ? existing.id : null, term, replacement: PF.$("#veRep").value,
              category: PF.$("#veCat").value.trim() || "General", pronunciation: PF.$("#vePron").value.trim(),
              match_mode: PF.$("#veMode").value, created_at: existing ? existing.created_at : Date.now(), updated_at: Date.now(),
            });
            PF.toast(existing ? "Term saved" : "Term added", "ok");
            router.go("vocabulary");
          } },
        ],
      });
    };
    PF.$("#vAdd", root).addEventListener("click", () => openTermEditor(null));
    root.querySelectorAll("[data-vedit]").forEach((b) => b.addEventListener("click", async () => {
      const rules = await Backend.vocab.list();
      openTermEditor(rules.find((r) => String(r.id) === String(b.dataset.vedit)) || null);
    }));
    root.querySelectorAll("[data-vdel]").forEach((b) => b.addEventListener("click", async () => {
      const rules = (await Backend.vocab.list()) || [];
      const r = rules.find((x) => String(x.id) === String(b.dataset.vdel));
      const yes = await PF.confirm({ title: "Delete vocabulary term?", message: `Delete “${PF.esc(r ? r.term : "this term")}”? Future transcriptions stop applying it.`, confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await Backend.vocab.del(Number(b.dataset.vdel));
      PF.toast("Deleted", "ok");
      router.go("vocabulary");
    }));
  },
};

/* ------------------------------ snippets ----------------------------- */
Pages.snippets = {
  title: "Snippets",
  async render(root) {
    const list = (await Backend.snippets.list()) || [];
    root.innerHTML = `
      <p class="page-desc">Reusable text blocks with triggers, expanded while dictating. Lifetime feature.</p>
      <div class="toolbar">
        <button class="btn btn-primary btn-sm" id="sAdd">${PF.icon("plus")} Add snippet</button>
        <span class="chip chip-ok">Lifetime feature</span>
      </div>
      <div class="card">
        ${list.length ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Name</th><th>Trigger</th><th>Content</th><th></th></tr></thead>
          <tbody>${list.map((s) => `
            <tr><td><b>${PF.esc(s.name)}</b></td><td><span class="kbd">${PF.esc(s.trigger)}</span></td>
                <td class="muted">${PF.esc((s.content || "").replace(/\n/g, " ⏎ ").slice(0, 80))}</td>
                <td class="row row-tight">
                  <button class="btn btn-ghost btn-sm" data-sedit="${s.id}" title="Edit">${PF.icon("edit")}</button>
                  <button class="btn btn-ghost btn-sm btn-danger" data-sdel="${s.id}" title="Delete">${PF.icon("trash")}</button>
                </td></tr>`).join("")}
          </tbody></table></div>`
        : `<div class="empty">${PF.icon("snippet")}<b>No snippets</b><p>Add a trigger like <span class="kbd">sig</span> that expands into your sign-off.</p></div>`}
      </div>`;
    const openSnippetEditor = (existing) => {
      const body = document.createElement("div");
      body.innerHTML = `
        <div class="field"><label>Name</label><input class="input" id="seName" value="${PF.esc(existing ? existing.name : "")}"></div>
        <div class="field" style="margin-top:10px"><label>Trigger (letters/numbers)</label><input class="input" id="seTrig" placeholder="sig" value="${PF.esc(existing ? existing.trigger : "")}"></div>
        <div class="field" style="margin-top:10px"><label>Content</label><textarea class="input" id="seContent" rows="4">${PF.esc(existing ? existing.content : "")}</textarea></div>`;
      PF.modal.open({
        title: existing ? "Edit snippet" : "Add snippet", body,
        actions: [
          { label: "Cancel" },
          { label: existing ? "Save" : "Add", kind: "primary", onClick: async () => {
            const name = PF.$("#seName").value.trim(), trigger = PF.$("#seTrig").value.trim().toLowerCase(), content = PF.$("#seContent").value;
            if (!name || !trigger || !content.trim()) { PF.toast("All fields are required", "warn"); return false; }
            if (!/^[a-z0-9_]+$/.test(trigger)) { PF.toast("Trigger may only contain letters, numbers and underscore", "warn"); return false; }
            await Backend.snippets.upsert({ id: existing ? existing.id : null, name, trigger, content, created_at: existing ? existing.created_at : Date.now(), updated_at: Date.now() });
            PF.toast(existing ? "Snippet saved" : "Snippet added", "ok");
            router.go("snippets");
          } },
        ],
      });
    };
    PF.$("#sAdd", root).addEventListener("click", () => openSnippetEditor(null));
    root.querySelectorAll("[data-sedit]").forEach((b) => b.addEventListener("click", async () => {
      const list = (await Backend.snippets.list()) || [];
      openSnippetEditor(list.find((s) => String(s.id) === String(b.dataset.sedit)) || null);
    }));
    root.querySelectorAll("[data-sdel]").forEach((b) => b.addEventListener("click", async () => {
      const list = (await Backend.snippets.list()) || [];
      const sn = list.find((x) => String(x.id) === String(b.dataset.sdel));
      const yes = await PF.confirm({ title: "Delete snippet?", message: `Delete “${PF.esc(sn ? sn.name : "this snippet")}”? Its trigger stops expanding.`, confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await Backend.snippets.del(Number(b.dataset.sdel));
      PF.toast("Snippet deleted", "ok");
      router.go("snippets");
    }));
  },
};

/* ------------------------------ profiles ------------------------------ */
Pages.profiles = {
  title: "Writing Profiles",
  pendingOpen: null,
  async render(root) {
    const list = (await Backend.profiles.list()) || [];
    root.innerHTML = `
      <p class="page-desc">Named instruction sets for AI refinement — e.g. “Consultant: formal, concise, no contractions”. Profiles are part of the AI writing subscription; viewing and editing stay available if a subscription expires (your data never locks).</p>
      <div class="toolbar">
        <button class="btn btn-primary btn-sm" id="pAdd">${PF.icon("plus")} Add profile</button>
        <span class="chip chip-accent">${PF.icon("spark")} AI subscription feature</span>
      </div>
      <div class="card">
        ${list.length ? `<div class="table-wrap"><table class="table">
          <thead><tr><th>Profile</th><th>Instructions</th><th></th></tr></thead>
          <tbody>${list.map((p) => `
            <tr><td><b>${PF.esc(p.name)}</b> ${p.is_default ? '<span class="chip chip-ok" style="margin-left:4px">default</span>' : ""}</td>
                <td class="muted">${PF.esc((p.instructions || "").replace(/\n/g, " ⏎ ").slice(0, 90))}</td>
                <td class="row row-tight">
                  <button class="btn btn-ghost btn-sm" data-pedit="${p.id}" title="Edit">${PF.icon("edit")}</button>
                  <button class="btn btn-ghost btn-sm btn-danger" data-pdel="${p.id}" title="Delete">${PF.icon("trash")}</button>
                </td></tr>`).join("")}
          </tbody></table></div>`
        : `<div class="empty">${PF.icon("spark")}<b>No writing profiles</b><p>Add one like “Consultant: formal, concise, no contractions”.</p></div>`}
      </div>`;

    const openEditor = (existing) => {
      const body = document.createElement("div");
      body.innerHTML = `
        <div class="field"><label>Name</label><input class="input" id="peName" placeholder="Consultant" value="${PF.esc(existing ? existing.name : "")}"></div>
        <div class="field" style="margin-top:10px"><label>Instructions</label>
          <textarea class="input" id="peIns" rows="4" placeholder="Formal, concise, no contractions. Keep technical terms.">${PF.esc(existing ? existing.instructions || "" : "")}</textarea></div>
        ${el.settingRow("Use as default", "Applied automatically to AI refinement actions", el.switch("peDefault", existing ? !!existing.is_default : false))}`;
      PF.modal.open({
        title: existing ? "Edit writing profile" : "Add writing profile", body,
        actions: [
          { label: "Cancel" },
          { label: existing ? "Save" : "Add", kind: "primary", onClick: async () => {
            const name = PF.$("#peName").value.trim();
            if (!name) { PF.toast("Name is required", "warn"); return false; }
            await Backend.profiles.upsert({
              id: existing ? existing.id : null, name,
              instructions: PF.$("#peIns").value.trim(),
              is_default: PF.$("#peDefault").checked,
              created_at: existing ? existing.created_at : Date.now(), updated_at: Date.now(),
            });
            PF.toast(existing ? "Profile saved" : "Profile added", "ok");
            router.go("profiles");
          } },
        ],
      });
    };

    PF.$("#pAdd", root).addEventListener("click", () => openEditor(null));
    root.querySelectorAll("[data-pedit]").forEach((b) => b.addEventListener("click", async () => {
      const list = (await Backend.profiles.list()) || [];
      openEditor(list.find((p) => String(p.id) === String(b.dataset.pedit)) || null);
    }));
    root.querySelectorAll("[data-pdel]").forEach((b) => b.addEventListener("click", async () => {
      const list = (await Backend.profiles.list()) || [];
      const p = list.find((x) => String(x.id) === String(b.dataset.pdel));
      if (!p) return;
      const yes = await PF.confirm({ title: "Delete writing profile?", message: `Delete “${p.name}”? The instructions are removed. Your other data is unaffected.`, confirmLabel: "Delete", danger: true });
      if (!yes) return;
      await Backend.profiles.del(p.id);
      PF.toast("Profile deleted", "ok");
      router.go("profiles");
    }));
  },
};

/* ------------------------------ models ------------------------------- */
Pages.models = {
  title: "Models",
  async render(root) {
    const models = (await Backend.models.status()) || [];
    const revealPath = await Backend.models.reveal();
    root.innerHTML = `
      <p class="page-desc">Explicit downloads with checksum verification — nothing is fetched silently. Sizes are shown before you click. Models live in your app data folder.</p>
      ${revealPath ? `<div class="hint" style="margin:-6px 0 12px">Models folder: <code class="mono">${PF.esc(revealPath)}</code></div>` : ""}
      <div class="card">
        ${models.map((m) => `
          <div class="card-pad" style="border-top:1px solid var(--border)" data-model="${m.id}">
            <div class="row">
              <div style="min-width:200px;flex:1">
                <b>${PF.esc(m.meta ? m.meta.name : m.name)}</b>
                ${m.active ? '<span class="chip chip-ok" style="margin-left:6px">active</span>' : ""}
                ${m.installed ? `<div class="hint" style="margin-top:4px">${PF.icon("check")} installed${m.installed.checksum ? ` · checksum ${PF.esc(String(m.installed.checksum).slice(0, 12))}… (${m.installed.checksum_kind})` : ""}</div>` : `<div class="hint" style="margin-top:4px">${PF.icon("download")} ${PF.fmtBytes(m.meta ? m.meta.size_bytes : m.size)}</div>`}
              </div>
              <div class="row row-tight">
                ${!m.installed ? `<button class="btn btn-sm btn-primary" data-dl="${m.id}">${PF.icon("download")} Download</button>` : ""}
                ${m.installed && !m.active ? `<button class="btn btn-sm" data-act="${m.id}">${PF.icon("check")} Set active</button>` : ""}
                ${m.installed ? `<button class="btn btn-sm" data-mver="${m.id}" title="Re-hash the file on disk and compare with the recorded checksum">${PF.icon("shield")} Verify</button>` : ""}
                ${m.installed ? `<button class="btn btn-sm btn-danger" data-mdel="${m.id}">${PF.icon("trash")} Delete</button>` : ""}
              </div>
            </div>
            <div data-progress="${m.id}" style="margin-top:10px"></div>
          </div>`).join("")}
      </div>`;

    root.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", async () => {
      const id = b.dataset.dl;
      const area = root.querySelector(`[data-progress="${id}"]`);
      area.innerHTML = `<div class="progress"><div class="progress-fill" data-bar></div></div><div class="hint" data-status style="margin-top:4px">downloading…</div>`;
      b.disabled = true;
      try {
        await Backend.models.download(id);
        area.innerHTML = `<div class="hint" style="color:var(--ok-strong)">${PF.icon("check")} installed — checksum recorded</div>`;
        PF.toast("Model installed", "ok");
        setTimeout(() => router.go("models"), 700);
      } catch (e) {
        area.innerHTML = `<div class="hint" style="color:var(--danger-strong)">${PF.esc(e.message || String(e))}</div>`;
        b.disabled = false;
      }
    }));
    root.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", async () => {
      await Backend.models.activate(b.dataset.act);
      PF.toast("Active model updated", "ok");
      router.go("models");
    }));
    root.querySelectorAll("[data-mver]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const ok = await Backend.models.verify(b.dataset.mver);
        if (ok) PF.toast("Checksum verified — the file on disk is intact", "ok");
        else PF.toast("Checksum MISMATCH — the file changed on disk. Delete it and download again.", "danger", 7000);
      } catch (e) {
        PF.toast(e.message || String(e), "danger", 7000);
      } finally {
        b.disabled = false;
      }
    }));
    root.querySelectorAll("[data-mdel]").forEach((b) => b.addEventListener("click", async () => {
      const card = b.closest("[data-model]");
      const name = card ? (card.querySelector("b")?.textContent || b.dataset.mdel) : b.dataset.mdel;
      const yes = await PF.confirm({ title: "Delete model?", message: `Remove “${PF.esc(name)}” from local storage? You can download it again at any time.`, confirmLabel: "Delete model", danger: true });
      if (!yes) return;
      await Backend.models.del(b.dataset.mdel);
      PF.toast("Model deleted", "ok");
      router.go("models");
    }));
  },
};

/* ------------------------------ license ------------------------------ */
Pages.license = {
  title: "License",
  async render(root) {
    const lic = await Backend.license.status();
    const sub = await Backend.subscription.state();
    // demo subscription activation exists only in dev/demo builds
    const appInfo = await Backend.appInfo();
    const demoLicensing = !!(appInfo && appInfo.features && appInfo.features.demo_licensing);
    const tiers = [["SUMO-T1", 1, "$39", 1], ["SUMO-T2", 2, "$59", 2], ["SUMO-T3", 3, "$79", 3], ["SUMO-T4", 4, "$99", 5]];
    // the purchase catalog comes from the licensing service (ten plans);
    // buying opens Whop's hosted checkout and only the verified webhook
    // activates the entitlement
    let plans = [];
    try { plans = await Backend.license.plans(); } catch (e) { plans = []; }
    const lifetimePlans = (plans || []).filter((p) => p.kind === "lifetime");
    const aiPlans = (plans || []).filter((p) => p.kind === "ai_premium");
    const plansCard = plans.length ? `
      <div class="card">
        <div class="card-head"><h3>Plans &amp; purchase (Whop)</h3><div class="right"><span class="chip">hosted checkout</span></div></div>
        <div class="card-body">
          <p class="muted" style="margin:0 0 10px;font-size:12.5px">Lifetime tiers are one-time purchases (a license code is issued with your checkout). AI Premium plans are subscriptions — monthly or yearly. Payment completes on Whop's page; access activates here once payment is confirmed.</p>
          <div class="row row-tight" style="margin-bottom:8px">
            ${lifetimePlans.map((p) => `<button class="btn btn-sm" data-buy-lt="${PF.esc(p.key)}">${PF.icon("key")} ${PF.esc(p.name)}</button>`).join(" ")}
          </div>
          <div class="row row-tight">
            ${aiPlans.map((p) => `<button class="btn btn-sm" data-buy-ai="${PF.esc(p.key)}"${lic.licensed ? "" : " disabled title=\"Activate a license first (a lifetime tier includes it)\""}>${PF.icon("spark")} ${PF.esc(p.name)}</button>`).join(" ")}
          </div>
          <div id="buyMsg" style="margin-top:10px"></div>
        </div>
      </div>` : "";
    root.innerHTML = `
      <p class="page-desc">The lifetime deal and the AI subscription are separate. Subscription expiry never disables dictation, cleanup, vocabulary, history or your saved data.</p>
      <div class="stack">
      <div class="card">
        <div class="card-head"><h3>Lifetime core — AppSumo deal</h3>
          <div class="right">${lic.licensed ? `<span class="chip chip-ok"><span class="dot"></span> Tier ${lic.tier} active</span>` : '<span class="chip chip-warn"><span class="dot"></span> not activated</span>'}</div></div>
        <div class="card-body">
          <ul class="ent-list">
            ${["Local speech-to-text transcription", "System-wide dictation", "Deterministic text cleanup", "Custom vocabulary & replacements", "Transcript history & search", "Local model management"].map((x) => `<li class="on">${PF.icon("check")} ${x}</li>`).join("")}
          </ul>
          <div class="row" style="margin-top:14px">
            <input class="input" id="licCode" placeholder="AppSumo code (e.g. SUMO-T2)" style="max-width:260px">
            <button class="btn btn-primary btn-sm" id="licRedeem">Redeem</button>
          </div>
          <div class="row row-tight" style="margin-top:8px">
            <span class="hint">Demo codes:</span>
            ${tiers.map(([c, t, p, d]) => `<span class="chip">${c} · Tier ${t} · ${p} · ${d} device${d > 1 ? "s" : ""}</span>`).join("")}
          </div>
        </div>
      </div>
      ${plansCard}
      <div class="card">
        <div class="card-head"><h3>AI writing subscription</h3>
          <div class="right"><span class="chip ${sub.gate.allowed ? "chip-ok" : ""}"><span class="dot"></span> ${PF.esc(sub.gate.state || "none")}</span></div></div>
        <div class="card-body">
          <p class="muted" style="margin:0 0 12px;font-size:12.5px">${PF.esc(sub.gate.message || "")}</p>
          <div class="row">
            ${!sub.gate.allowed
              ? (demoLicensing
                  ? `<button class="btn btn-primary btn-sm" id="subOn">Start 14-day demo subscription</button>`
                  : `<span class="hint">Subscriptions are created by your billing provider (Whop) and reflected here after purchase.</span>`)
              : `<button class="btn btn-sm" id="subOff">Cancel subscription</button>`}
          </div>
        </div>
      </div>
      </div>`;

    PF.$("#licRedeem", root).addEventListener("click", async () => {
      try {
        const tok = await Backend.license.redeem(PF.$("#licCode", root).value);
        PF.toast(`Tier ${tok.payload ? tok.payload.tier : tok.tier} lifetime activated`, "ok");
        router.go("license");
      } catch (e) { PF.toast(e.message || String(e), "danger", 5000); }
    });
    const buyMsg = PF.$("#buyMsg", root);
    const showBuy = (r) => {
      if (!r) return;
      if (r.purchase_url) {
        buyMsg.innerHTML = `
          <div class="row row-tight" style="align-items:center">
            <a class="btn btn-primary btn-sm" href="${PF.esc(r.purchase_url)}" target="_blank" rel="noopener">Open Whop checkout</a>
            <button class="btn btn-sm" id="copyUrl">Copy link</button>
            ${r.license_code ? `<span class="hint">License code: <b class="mono">${PF.esc(r.license_code)}</b> — redeem it above once checkout completes.</span>` : `<span class="hint">Access activates automatically once payment is confirmed.</span>`}
          </div>`;
        PF.$("#copyUrl", root)?.addEventListener("click", () => {
          navigator.clipboard?.writeText(r.purchase_url).then(() => PF.toast("Checkout link copied", "ok"));
        });
      }
    };
    root.querySelectorAll("[data-buy-lt]").forEach((b) =>
      b.addEventListener("click", async () => {
        try { showBuy(await Backend.license.lifetimeCheckout(b.dataset.buyLt)); }
        catch (e) { PF.toast(e.message || String(e), "danger", 5000); }
      })
    );
    root.querySelectorAll("[data-buy-ai]").forEach((b) =>
      b.addEventListener("click", async () => {
        try { showBuy(await Backend.license.checkout(b.dataset.buyAi)); }
        catch (e) { PF.toast(e.message || String(e), "danger", 5000); }
      })
    );
    PF.$("#subOn", root)?.addEventListener("click", async () => {
      try {
        await Backend.subscription.activateDemo();
        PF.toast("Demo subscription active", "ok");
      } catch (e) { PF.toast(e.message || String(e), "danger", 5000); }
      router.go("license");
    });
    PF.$("#subOff", root)?.addEventListener("click", async () => { await Backend.subscription.cancelDemo(); PF.toast("Cancelled — runs to period end", "info"); router.go("license"); });
  },
};

/* ------------------------------ settings ----------------------------- */
Pages.settings = {
  title: "Settings",
  async render(root) {
    const s = await Backend.settings.get();
    const stages = [
      ["whitespace", "Whitespace normalization", "Collapses doubled spaces, trims lines"],
      ["duplicates", "Duplicate-word cleanup", "Removes stammered repeats; protected words kept"],
      ["punctuation", "Punctuation normalization", "Fixes spacing around punctuation, orphan commas"],
      ["capitalization", "Capitalization & sentence boundaries", "Sentence starts, standalone I, final period"],
      ["vocabulary", "Vocabulary correction", "Applies your custom terms and replacements"],
    ];
    root.innerHTML = `
      <p class="page-desc">Everything persists in your app data folder and stays on this device.</p>
      <div class="stack">

      <div class="card"><div class="card-head">${PF.icon("mic")}<h3>Dictation</h3></div><div class="card-body">
        ${el.settingRow("Auto-insert into the focused app", "When off, results stay in the overlay for review and manual copy", el.switch("setAutoInsert", s.auto_insert))}
        ${el.settingRow("Recognition language", "Used by whisper and stored with transcripts", `<input class="input" id="setLang" value="${PF.esc(s.language)}" style="max-width:140px">`)}
        ${el.settingRow("Microphone", "Input device used for dictation", `<select class="select" id="setAudioDevice" style="max-width:280px"></select>`)}
        ${el.settingRow("Licensing service", "Redemption, device seats and subscription state", `<input class="input" id="setLicUrl" value="${PF.esc(s.licensing_api_url || "")}" placeholder="default: built-in release URL" style="max-width:280px">`)}
        ${el.settingRow("Global shortcut", "Works in any application — change it here", `<button class="btn btn-sm" id="setHotkey"><span class="kbd">${PF.esc(s.hotkey_start_stop)}</span> Change</button><span class="hint" id="hotkeyOut"></span>`)}
      </div></div>

      <div class="card"><div class="card-head">${PF.icon("bolt")}<h3>Text cleanup stages</h3></div><div class="card-body">
        ${stages.map(([id, name, sub]) => el.settingRow(name, sub, el.switch("st-" + id, s.cleanup[id] !== false))).join("")}
        <div class="hint" style="margin-top:8px">Deterministic cleanup never rewrites meaning — when in doubt it preserves the original.</div>
      </div></div>

      <div class="card"><div class="card-head">${PF.icon("shield")}<h3>Privacy & storage</h3></div><div class="card-body">
        ${el.settingRow("Save transcript history", "Stores transcripts in local SQLite", el.switch("setHistory", s.history_enabled))}
        ${el.settingRow("Retention", "Auto-delete transcripts older than this", `
          <select class="select" id="setRetention" style="max-width:150px">
            <option value="0" ${!s.retention_days ? "selected" : ""}>Keep forever</option>
            <option value="30" ${s.retention_days === 30 ? "selected" : ""}>30 days</option>
            <option value="90" ${s.retention_days === 90 ? "selected" : ""}>90 days</option>
            <option value="365" ${s.retention_days === 365 ? "selected" : ""}>1 year</option>
          </select>`)}
        ${el.settingRow("Temporary audio", "Never stored — audio is discarded after inference", `<span class="chip chip-ok">${PF.icon("check")} off</span>`)}
      </div></div>

      <div class="card"><div class="card-head">${PF.icon("spark")}<h3>AI writing</h3></div><div class="card-body">
        ${el.settingRow("Provider endpoint", "OpenAI-compatible URL; sends transcript text only, never audio", `<input class="input" id="setAi" value="${PF.esc(s.ai_provider_url || "")}" placeholder="https://…" style="max-width:280px">`)}
        <div class="hint" style="margin-top:8px">AI refinement never blocks dictation: provider failures leave your cleaned local text untouched.</div>
      </div></div>

      </div>`;

    // microphone device picker: real device list under Tauri
    (async () => {
      const sel = PF.$("#setAudioDevice", root);
      if (!sel) return;
      const dev = s.audio_input_device || "";
      let names = [];
      try { names = (await Backend.audio.devices()) || []; }
      catch (e) { names = []; }
      sel.innerHTML = `<option value="__default" ${!dev ? "selected" : ""}>System default input</option>` +
        names.map((n) => `<option value="${PF.esc(n)}" ${n === dev ? "selected" : ""}>${PF.esc(n)}</option>`).join("");
      if (dev && !names.includes(dev)) {
        sel.innerHTML += `<option value="${PF.esc(dev)}" selected>${PF.esc(dev)} (disconnected)</option>`;
      }
    })();

    // collect + save on any change
    const collect = async () => {
      const next = { ...s };
      next.auto_insert = PF.$("#setAutoInsert", root).checked;
      next.history_enabled = PF.$("#setHistory", root).checked;
      next.retention_days = Number(PF.$("#setRetention", root).value);
      next.language = PF.$("#setLang", root).value.trim() || "en-US";
      next.ai_provider_url = PF.$("#setAi", root).value.trim();
      const devSel = PF.$("#setAudioDevice", root);
      if (devSel) next.audio_input_device = devSel.value === "__default" ? "" : devSel.value;
      const licUrl = PF.$("#setLicUrl", root);
      if (licUrl) next.licensing_api_url = licUrl.value.trim();
      stages.forEach(([id]) => { next.cleanup[id] = PF.$("#st-" + id, root).checked; });
      await Backend.settings.save(next);
      PF.activeSettings = next;
    };
    root.querySelectorAll("input[type=checkbox], select, .input").forEach((c) =>
      c.addEventListener("change", async () => { await collect(); PF.toast("Saved", "ok", 1400); }));

    // hotkey recorder
    PF.$("#setHotkey", root).addEventListener("click", () => {
      const out = PF.$("#hotkeyOut", root);
      out.textContent = "press the new combination…";
      const onKey = async (e) => {
        e.preventDefault();
        if (e.key === "Escape") { window.removeEventListener("keydown", onKey, true); out.textContent = "unchanged"; return; }
        // wait for the full combo: bare modifier keydowns are not a shortcut
        if (["Control", "Meta", "Alt", "Shift"].includes(e.key)) return;
        if (!(e.ctrlKey || e.metaKey || e.altKey)) {
          out.textContent = "include Ctrl, Alt or Cmd — try again";
          return;
        }
        window.removeEventListener("keydown", onKey, true);
        const parts = [];
        if (e.ctrlKey || e.metaKey) parts.push(e.metaKey ? "Cmd" : "Ctrl");
        if (e.altKey) parts.push("Alt");
        if (e.shiftKey) parts.push("Shift");
        const k = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
        parts.push(k);
        const combo = parts.join("+");
        const next = { ...(await Backend.settings.get()), hotkey_start_stop: combo };
        await Backend.settings.save(next);
        const kbd = PF.$("#setHotkey .kbd", root);
        if (kbd) kbd.textContent = combo;
        out.innerHTML = `saved <span class="kbd">${PF.esc(combo)}</span> — the global hotkey is re-registered immediately`;
        PF.toast("Shortcut saved: " + combo, "ok");
      };
      window.addEventListener("keydown", onKey, true);
    });
  },
};

/* ------------------------------ boot --------------------------------- */
(async function boot() {
  // settings -> theme + active pipeline defaults
  const settings = await Backend.settings.get();
  await Backend.vocab.list(); // triggers the first-run example seeds in mock mode
  PF.activeSettings = settings;
  const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = settings.theme === "dark" || (settings.theme !== "light" && dark) ? "dark" : "light";

  PF.$("#backendMode").textContent = Backend.mode === "tauri" ? "desktop" : "browser mock";
  PF.$("#nav").innerHTML = NAV.map((g) => `
    <div class="nav-group" role="group" aria-label="${g.label}">
      <div class="nav-label">${g.label}</div>
      ${g.items.map(([id, label, icon]) =>
        `<button class="nav-item" data-page="${id}">${PF.icon(icon)}<span>${label}</span></button>`).join("")}
    </div>`).join("");
  PF.$$("#nav .nav-item").forEach((b) => b.addEventListener("click", () => router.go(b.dataset.page)));

  PF.$("#themeToggle").addEventListener("click", async () => {
    const cur = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = cur;
    const s = await Backend.settings.get();
    await Backend.settings.save({ ...s, theme: cur });
  });
  PF.$("#dictateNow").addEventListener("click", () => PF.$("#dashDictate") ? PF.$("#dashDictate").click() : router.go("dashboard"));

  router.go("dashboard");
})();
