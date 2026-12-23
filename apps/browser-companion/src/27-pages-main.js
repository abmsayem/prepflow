/* PrepFlow — Dashboard & Dictation pages */
"use strict";

/* ================= Dashboard (§10.3) ================= */
PF.pages = PF.pages || {};

PF.pages.dashboard = {
  title: "Dashboard",
  async render(el) {
    this.el = el;
    await this.refresh();
  },
  async refresh() {
    const el = this.el;
    if (!el) return;
    const lic = PF.Licensing.summary();
    const sub = PF.Licensing.subState();
    const engine = PF.Engines.get(PF.settings.engine);
    const transcripts = (await PF.store.all("transcriptions"))
      .sort((a, b) => b.created_at - a.created_at).slice(0, 5);
    const micDevices = await PF.Mic.list();
    const micLabel = micDevices.length && micDevices.some((d) => d.label)
      ? (micDevices.find((d) => d.label) || {}).label
      : (micDevices.length ? `${micDevices.length} input device${micDevices.length > 1 ? "s" : ""} (labels need permission)` : "Permission not granted yet");
    const model = PF.Models.get(PF.settings.activeModel);

    const setupBanner = !PF.settings.onboardingDone ? `
      <div class="callout warn" style="margin-bottom:14px">
        ${PF.icon("info")}
        <div class="c-body"><div class="c-title">Finish setup</div>
        Run the short onboarding to pick an engine, test your microphone and try your first dictation.
        <div style="margin-top:8px"><button class="btn btn-sm" data-act="onboard">${PF.icon("play")} Start onboarding</button></div></div>
      </div>` : "";

    const subLabel = { active: "Active", grace: "Grace period", cancelled: "Runs to period end", expired: "Expired" }[sub.state] || "None";
    const facts = [
      ["Microphone", micLabel],
      ["Speech engine", engine.name],
      ["Active model", model ? model.name : "none"],
      ["Processing", engine.kind === "live" ? "Vendor service (disclosed)" : "Local — on-device"],
      ["Lifetime core", lic.licensed ? `Tier ${lic.tier} · ${lic.devices_used}/${lic.device_limit} devices` : "Demo mode"],
      ["AI subscription", subLabel],
    ];
    el.innerHTML = `
      ${setupBanner}
      <p class="page-desc">Press <span class="kbd">${PF.esc(PF.settings.shortcuts.dictate)}</span> anywhere in this app to start, speak (or type with the simulated engine), and press it again to process. Your text runs through local cleanup and vocabulary rules before it is inserted.</p>
      <div class="toolbar">
        <button class="rec-btn ${PF.Dictation.session?.status === "recording" ? "live" : ""}" data-act="toggle-dictation" id="dashStart">
          ${PF.icon(PF.Dictation.session?.status === "recording" ? "stop" : "mic")}
          <span data-dashlabel>${PF.Dictation.session?.status === "recording" ? "Stop" : "Start dictation"}</span>
        </button>
        <span class="chip chip-accent">${PF.icon(engine.icon)} ${PF.esc(engine.name)}</span>
        <span class="chip">${PF.icon("cpu")} ${PF.esc(model ? model.name : "no model")}</span>
        <button class="btn btn-sm btn-ghost" data-act="go-dictation">Open dictation →</button>
      </div>
      <div class="fact-strip">
        ${facts.map(([label, value]) => `<div class="fact"><div class="f-label">${label}</div><div class="f-value">${PF.esc(String(value))}</div></div>`).join("")}
      </div>
      <div class="grid grid-2">
        <div class="card">
          <div class="card-head">${PF.icon("history")}<h3>Recent transcripts</h3>
            <div class="right"><button class="btn btn-sm btn-ghost" data-act="go-history">All →</button></div></div>
          <div id="dashRecent"></div>
        </div>
        <div class="card">
          <div class="card-head"><h3>Lifetime core vs. AI subscription</h3></div>
          <div class="card-body">
          <p class="muted" style="margin:0 0 10px;font-size:12px">The lifetime core never depends on the subscription.</p>
          <ul class="ent-list">
            <li class="on">${PF.icon("check")} Dictation, deterministic cleanup & vocabulary — lifetime core</li>
            <li class="on">${PF.icon("check")} Transcript history, search, export — lifetime core</li>
            <li class="on">${PF.icon("check")} Snippets & model manager — lifetime core</li>
            <li class="${sub.allowed ? "on" : "off"}">${PF.icon(sub.allowed ? "check" : "x")} Grammar, tone, rewriting & restructuring — AI subscription</li>
            <li class="${sub.allowed ? "on" : "off"}">${PF.icon(sub.allowed ? "check" : "x")} Writing profiles & custom AI instructions — AI subscription</li>
          </ul>
          <div style="margin-top:12px">
            <button class="btn btn-sm" data-act="go-license">${PF.icon("key")} License & subscription</button>
          </div>
          </div>
        </div>
      </div>`;

    const recent = el.querySelector("#dashRecent");
    if (!transcripts.length) {
      recent.innerHTML = `<div class="empty">${PF.icon("history")}<b>No transcripts yet</b><p>Your dictations will appear here once you save history (enabled in Settings → Privacy).</p></div>`;
    } else {
      recent.innerHTML = transcripts.map((t) => `
        <div class="hist-item" data-open="${t.id}" style="cursor:pointer">
          <div class="h-main">
            <div class="h-text">${PF.esc((t.cleaned_text || t.original_text || "").slice(0, 140))}</div>
            <div class="h-meta">
              <span>${PF.fmtDate(t.created_at)}</span><span>·</span>
              <span>${PF.plural(t.word_count, "word")}</span>
              ${t.refined_text ? '<span class="chip chip-accent" style="padding:0 7px">AI</span>' : ""}
            </div>
          </div>
        </div>`).join("");
      recent.querySelectorAll("[data-open]").forEach((r) =>
        r.addEventListener("click", () => PF.router.go("history", { openId: Number(r.dataset.open) })));
    }

    el.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", () => {
      const a = b.dataset.act;
      if (a === "toggle-dictation") PF.Dictation.start();
      else if (a === "go-dictation") PF.router.go("dictation");
      else if (a === "go-history") PF.router.go("history");
      else if (a === "go-license") PF.router.go("license");
      else if (a === "onboard") PF.Onboarding.start();
    }));
  },
};

/* ================= Dictation (§5.2, §6.4) ================= */
PF.pages.dictation = {
  title: "Dictation",
  async render(el) {
    this.el = el;
    await this.refresh();
  },

  async refresh() {
    const el = this.el;
    if (!el) return;
    const s = PF.Dictation.session;
    const engine = PF.Engines.get(PF.settings.engine);

    if (!s) { el.innerHTML = this._idleView(engine); this._wire(el); return; }
    if (s.status === "recording") { el.innerHTML = this._recordingView(s, engine); this._wire(el); return; }
    if (s.status === "processing") {
      el.innerHTML = `
        <div class="card card-pad" style="display:flex;gap:12px;align-items:center">
          <svg class="ic ic-lg spin" style="color:var(--accent)"><use href="#i-bolt"/></svg>
          <div><b>Transcribing…</b><div class="muted" style="font-size:12.5px">Local pipeline: VAD → ASR → deterministic cleanup → vocabulary</div></div>
        </div>`;
      return;
    }
    el.innerHTML = this._resultView(s, engine);
    this._wire(el);
  },

  /* ---------- idle ---------- */
  _idleView(engine) {
    const engines = PF.Engines.list();
    return `
      <p class="page-desc">Speak or type, and PrepFlow cleans it up locally before inserting it into the focused target app.</p>
      <div class="card card-pad" style="margin-bottom:14px">
        <div class="row">
          <button class="rec-btn" data-act="start">${PF.icon("mic")} Start dictation <span class="kbd" style="background:rgba(255,255,255,.18);border-color:rgba(255,255,255,.3);color:#fff">${PF.esc(PF.settings.shortcuts.dictate)}</span></button>
          <div class="spacer"></div>
          <button class="btn btn-ghost btn-sm" data-act="notepad">Show target app</button>
        </div>
        <div class="row row-tight" style="margin-top:14px">
          ${engines.map((e) => `
            <button class="btn btn-sm ${e.id === PF.settings.engine ? "btn-primary" : ""}" data-engine="${e.id}" ${e.available() ? "" : 'title="' + PF.esc(e.unsupportedNote || "Unavailable") + '"'}>
              ${PF.icon(e.icon)} ${PF.esc(e.name)}${e.available() ? "" : " (unavailable)"}
            </button>`).join("")}
        </div>
        <div class="callout info" style="margin-top:12px">
          ${PF.icon("info")}
          <div class="c-body"><b>${PF.esc(engine.name)}:</b> ${PF.esc(engine.desc)}
          <div class="hint" style="margin-top:3px">${PF.icon("shield")} ${PF.esc(engine.privacy)}</div></div>
        </div>
      </div>
      <div class="grid grid-2">
        <div class="card card-pad">
          <h3 style="font-size:13px;margin-bottom:8px">How insertion stays safe</h3>
          <p class="muted" style="font-size:12.5px;margin:0 0 8px">Click into <b>Notes</b> (the simulated target app) before you dictate. If the target loses focus while you speak, PrepFlow refuses to paste into whatever else is focused — the result stays in the widget for review and manual copy, exactly like the desktop product.</p>
          <p class="muted" style="font-size:12.5px;margin:0">Insertion uses the simulated app's caret position. Clipboard copy is always available as the documented fallback.</p>
        </div>
        <div class="card card-pad">
          <h3 style="font-size:13px;margin-bottom:8px">Pipeline preview</h3>
          <ol class="ent-list" style="gap:4px">
            ${PF.Pipeline.stages.map((st, i) => `<li class="${PF.settings.cleanup[st.id] !== false ? "on" : "off"}" style="font-size:12px"><span class="num" style="min-width:17px;display:inline-block;color:var(--accent);font-weight:700">${i + 1}</span> ${PF.esc(st.name)}</li>`).join("")}
          </ol>
          <div class="hint">Toggle stages in Settings → Text cleanup; every step is traceable in the result view.</div>
        </div>
      </div>`;
  },

  /* ---------- recording ---------- */
  _recordingView(s, engine) {
    const samples = [
      ["  hi   team   this is   prepflow  ,  it works really   well ..  i i think its great  ",
        "hi   team …  (messy spacing, stutters)"],
      ["hey um i dont know if you got my last email but the the q3 report is is basically done , ill send it over uh today ",
        "casual email with fillers"],
      ["we need to find out what caused the delay and also we should look into the vendor issue as soon as possible and then we can move forward  ",
        "run-on sentence"],
    ];
    let body;
    if (s.engineId === "sim") {
      body = `
        <div class="callout info" style="margin-bottom:12px">${PF.icon("keyboard")}
          <div class="c-body">Simulated engine active. <b>Type or paste what you "said"</b> — typos, stutters and all. The pipeline will clean it up deterministically. Or load a sample utterance.</div>
        </div>
        <textarea class="input" id="simInput" rows="4" placeholder="i i think prepflow works really   great ,  " style="min-height:110px;font-size:14px">${PF.esc(s.rawText || "")}</textarea>
        <div class="row row-tight" style="margin-top:10px">
          <span class="muted" style="font-size:12px">Samples:</span>
          ${samples.map((sp, i) => `<button class="btn btn-sm" data-sample="${i}">${PF.esc(sp[1])}</button>`).join("")}
        </div>`;
    } else if (s.engineId === "wasm") {
      body = `
        <div class="callout info" style="margin-bottom:12px">${PF.icon("cpu")}
          <div class="c-body">Recording through your microphone. When you stop, Whisper runs <b>entirely on this device</b> (WebAssembly) — the audio never leaves the browser.</div>
        </div>
        <div style="max-width:340px">
          <div class="meter"><div class="meter-fill" id="wasmLevel" style="width:0%"></div></div>
          <div class="hint" style="margin-top:6px">Input level — speak at your normal volume.</div>
        </div>`;
    } else {
      body = `
        <div class="compare-box" id="liveText" style="min-height:70px">…listening</div>
        <div class="hint" style="margin-top:6px">Live partial results from the browser speech service. Nothing is stored until you stop.</div>`;
    }
    return `
      <div class="card card-pad">
        <div class="row" style="margin-bottom:12px">
          <span class="chip chip-danger"><span class="dot"></span> Recording · <span class="timer" id="recTimer">00:00</span></span>
          <span class="chip">${PF.icon(engine.icon)} ${PF.esc(engine.name)}</span>
          <div class="spacer"></div>
          <button class="btn" data-act="stop">${PF.icon("stop")} Stop & process</button>
          <button class="btn btn-danger" data-act="cancel">${PF.icon("x")} Cancel</button>
        </div>
        ${body}
      </div>`;
  },

  /* ---------- result ---------- */
  _resultView(s, engine) {
    const r = s.result;
    if (r.empty) {
      return `
        <div class="card card-pad">
          <div class="empty">${PF.icon("alert")}<b>Nothing was said</b>
          <p>The recording was empty or too short. Nothing was inserted and nothing was saved.</p>
          <button class="btn btn-sm" data-act="new">${PF.icon("mic")} Try again</button></div>
        </div>`;
    }
    const sub = PF.Licensing.subState();
    const changed = r.steps.filter((st) => st.changed && st.on).length;
    const stageItems = r.steps.map((st, i) => `
      <details class="stage-item" ${i === 0 ? "" : ""}>
        <summary class="stage-head">
          <span class="num">${i + 1}</span>
          <span class="name">${PF.esc(st.name)}</span>
          <span class="meta">
            ${st.on ? (st.changed ? `<span style="color:var(--ok-strong)">changed</span>` : "no change") : `<span style="color:var(--warn-strong)">skipped</span>`}
          </span>
          <label class="switch" onclick="event.stopPropagation()" title="Include this stage">
            <input type="checkbox" data-stage="${st.id}" ${st.on ? "checked" : ""}>
            <span class="track"></span><span class="thumb"></span>
          </label>
        </summary>
        <div class="stage-body">
          <div class="diff">${PF.renderDiffHtml(st.before, st.after)}</div>
          <div class="hint" style="margin-top:6px">${PF.esc(st.desc)}</div>
        </div>
      </details>`).join("");

    const aiCard = sub.allowed ? this._aiCard(s) : `
      <div class="card">
        <div class="card-head">${PF.icon("spark")}<h3>AI writing refinement</h3>
          <div class="right"><span class="chip chip-warn"><span class="dot"></span> Subscription feature</span></div></div>
        <div class="card-body">
          <p class="muted" style="margin:0 0 10px;font-size:13px">Grammar & fluency refinement, tone changes, rewriting and restructuring are part of the optional AI writing subscription. Your dictation, cleanup, vocabulary and history never require it.</p>
          <button class="btn btn-sm" data-act="go-license">${PF.icon("key")} License & subscription</button>
        </div>
      </div>`;

    return `
      <div class="card card-pad" style="margin-bottom:14px">
        <div class="row" style="margin-bottom:12px">
          <span class="chip chip-ok"><span class="dot"></span> Transcribed</span>
          <span class="chip">${PF.esc(PF.LANGUAGES.find((l) => l[0] === PF.settings.language)?.[1] || PF.settings.language)}</span>
          <span class="chip">${PF.esc(engine.name)}</span>
          <span class="chip">${PF.esc(PF.Models.get(PF.settings.activeModel)?.name || "")}</span>
          <span class="chip">${PF.fmtDuration(r.durationMs || s.durationMs || 0).replace(/^00:/, "")} spoken · ${PF.plural(PF.wordCount(r.final), "word")}</span>
          ${s.savedId != null ? '<span class="chip chip-ok">' + PF.icon("check") + ' saved to history</span>' : '<span class="chip">history off</span>'}
          <div class="spacer"></div>
          <button class="btn btn-sm" data-act="new">${PF.icon("mic")} New dictation</button>
        </div>
        <div class="compare-grid">
          <div>
            <div class="compare-label">${PF.icon("text")} Original recognizer output</div>
            <div class="compare-box" style="opacity:.85">${PF.esc(r.original)}</div>
          </div>
          <div>
            <div class="compare-label">${PF.icon("check")} Cleaned result ${changed ? `· ${changed} ${changed === 1 ? "stage" : "stages"} changed the text` : ""}</div>
            <div class="compare-box" style="border-color:color-mix(in srgb,var(--ok-strong) 35%,var(--border))">${PF.esc(r.final)}${s.refined ? `\n\n<span class="chip chip-accent" style="vertical-align:middle;margin-left:4px">refined copy saved</span>` : ""}</div>
          </div>
        </div>
        <div class="row" style="margin-top:14px">
          <button class="btn btn-primary" data-act="insert">${PF.icon("target")} Insert into target</button>
          <button class="btn" data-act="copy">${PF.icon("copy")} Copy</button>
          ${s.savedId == null && PF.settings.historyEnabled ? `<button class="btn" data-act="save-hist">${PF.icon("history")} Save to history</button>` : ""}
          <button class="btn btn-danger" data-act="discard">${PF.icon("trash")} Discard</button>
        </div>
      </div>
      <div class="card" style="margin-bottom:14px">
        <div class="card-head">${PF.icon("bolt")}<h3>Pipeline trace</h3>
          <div class="right"><button class="btn btn-sm btn-ghost" data-act="rerun">${PF.icon("refresh")} Re-run</button></div></div>
        <div class="card-body" style="padding-top:8px">
          <div class="stage-list">${stageItems}</div>
          <div class="hint" style="margin-top:10px">Toggle any stage and press Re-run to apply the pipeline again — the original recognizer output is always preserved (TXT-006).</div>
        </div>
      </div>
      ${aiCard}`;
  },

  _aiCard(s) {
    const profiles = s._profiles || [];
    return `
      <div class="card">
        <div class="card-head">${PF.icon("spark")}<h3>AI writing refinement</h3>
          <div class="right"><span class="chip chip-ok"><span class="dot"></span> Subscription active</span></div></div>
        <div class="card-body">
          <div class="ai-actions">
            ${PF.AI.actions.map((a) => `<button class="btn btn-sm" data-ai="${a.id}" title="${PF.esc(a.desc)}">${PF.icon(a.icon)} ${PF.esc(a.name)}</button>`).join("")}
          </div>
          <div class="row" style="margin-top:12px">
            <div class="field" style="flex:2;min-width:200px">
              <label>Custom instructions / writing profile</label>
              <div class="row row-tight" style="margin-top:4px">
                <select class="select" id="aiProfile" style="max-width:220px">
                  <option value="">— no profile —</option>
                  ${profiles.map((p) => `<option value="${p.id}">${PF.esc(p.name)}</option>`).join("")}
                </select>
                <input class="input" id="aiCustom" placeholder="e.g. formal, concise, no contractions" style="flex:1">
              </div>
            </div>
            <button class="btn btn-primary btn-sm" data-ai="custom" style="align-self:flex-end">${PF.icon("bolt")} Refine with instructions</button>
          </div>
          <div class="callout warn" style="margin-top:12px">${PF.icon("cloud-off")}
            <div class="c-body">Remote processing disclosure: in production, these actions send the <b>transcript text</b> (never raw audio) to the configured AI provider. This prototype runs a deterministic simulation locally instead, so nothing leaves your device.</div>
          </div>
        </div>
      </div>`;
  },

  /* ---------- wiring ---------- */
  async _wire(el) {
    const find = (a) => el.querySelectorAll(`[data-act="${a}"]`);
    find("start").forEach((b) => b.addEventListener("click", () => PF.Dictation.start()));
    find("stop").forEach((b) => b.addEventListener("click", () => PF.Dictation.stop()));
    find("cancel").forEach((b) => b.addEventListener("click", () => PF.Dictation.cancel()));
    find("new").forEach((b) => b.addEventListener("click", () => { PF.Dictation.session = null; this.refresh(); }));
    find("notepad").forEach((b) => b.addEventListener("click", () => { PF.settings.notepadVisible = true; PF.setSetting("notepadVisible", true); PF.Notepad.show(); }));
    find("go-license").forEach((b) => b.addEventListener("click", () => PF.router.go("license")));
    find("copy").forEach((b) => b.addEventListener("click", async () => {
      const ok = await PF.copyText(PF.Dictation.session?.result?.final || "");
      PF.toast(ok ? "Copied cleaned text" : "Clipboard blocked — select and copy manually", ok ? "ok" : "warn");
    }));
    find("insert").forEach((b) => b.addEventListener("click", async () => {
      const s = PF.Dictation.session;
      if (!s?.result?.final) return;
      const ok = PF.Notepad.insertAtCursor(s.result.final);
      if (!ok) PF.toast("The target app is not focused. Click into Notes, then insert again — this guard prevents pasting into an unintended field.", "warn", 5000);
      else { PF.Widget.setState("success", { sub: "inserted into Notes" }); }
    }));
    find("save-hist").forEach((b) => b.addEventListener("click", async () => {
      const s = PF.Dictation.session;
      if (!s) return;
      s.savedId = await PF.Dictation.saveHistory(s);
      PF.toast("Saved to history", "ok");
      this.refresh();
    }));
    find("discard").forEach((b) => b.addEventListener("click", async () => {
      const yes = await PF.confirm({ title: "Discard this dictation?", message: "The transcript will be removed from this page. If it was saved to history, the history copy remains.", confirmLabel: "Discard", danger: true });
      if (yes) { PF.Dictation.session = null; this.refresh(); }
    }));
    find("rerun").forEach((b) => b.addEventListener("click", async () => {
      const overrides = {};
      el.querySelectorAll("[data-stage]").forEach((c) => { overrides[c.dataset.stage] = c.checked; });
      await PF.Dictation.rerun(overrides);
    }));

    el.querySelectorAll("[data-engine]").forEach((b) => b.addEventListener("click", () => {
      const e = PF.Engines.get(b.dataset.engine);
      if (!e.available()) { PF.toast(e.unsupportedNote || "This engine is unavailable.", "warn", 5000); return; }
      PF.setSetting("engine", e.id);
      PF.toast(`Engine set to ${e.name}`, "ok");
      this.refresh();
    }));

    el.querySelectorAll("[data-sample]").forEach((b) => b.addEventListener("click", () => {
      const samples = [
        "  hi   team   this is   prepflow  ,  it works really   well ..  i i think its great  ",
        "hey um i dont know if you got my last email but the the q3 report is is basically done , ill send it over uh today ",
        "we need to find out what caused the delay and also we should look into the vendor issue as soon as possible and then we can move forward  ",
      ];
      const v = samples[Number(b.dataset.sample)];
      const ta = el.querySelector("#simInput");
      if (ta) { ta.value = v; PF.Dictation.setSimText(v); }
    }));

    const sim = el.querySelector("#simInput");
    if (sim) sim.addEventListener("input", () => PF.Dictation.setSimText(sim.value));

    const timer = el.querySelector("#recTimer");
    if (timer && PF.Dictation.session) {
      const t0 = PF.Dictation.session.startedAt;
      const upd = () => { const t = el.querySelector("#recTimer"); if (t) t.textContent = PF.fmtDuration(Date.now() - t0); };
      upd();
      const iv = setInterval(() => { if (!el.querySelector("#recTimer")) { clearInterval(iv); return; } upd(); }, 500);
    }

    // preload profiles for the AI card
    const s = PF.Dictation.session;
    if (s && s.status === "result" && PF.Licensing.subState().allowed && !s._profiles) {
      s._profiles = await PF.Profiles.load();
      const card = el.querySelector('[data-ai="grammar"]')?.closest(".card");
      if (card && !el.querySelector("#aiProfile")) { card.outerHTML = this._aiCard(s); this._wireAi(el); }
    }
    this._wireAi(el);
  },

  _wireAi(el) {
    el.querySelectorAll("[data-ai]").forEach((b) => {
      if (b.dataset.wired) return;
      b.dataset.wired = "1";
      b.addEventListener("click", async () => {
        const actionId = b.dataset.ai;
        let instructions = el.querySelector("#aiCustom")?.value || "";
        const profileId = el.querySelector("#aiProfile")?.value;
        if (profileId) {
          const p = (await PF.Profiles.load()).find((x) => String(x.id) === String(profileId));
          if (p) instructions = (instructions ? instructions + "; " : "") + p.instructions;
        }
        this._runAi(actionId, instructions);
      });
    });
  },

  async _runAi(actionId, instructions) {
    const s = PF.Dictation.session;
    if (!s || s.status !== "result" || !s.result) return;
    const action = actionId === "custom" ? { name: "Custom instructions" } : PF.AI.actions.find((a) => a.id === actionId);

    const doRefine = async () => {
      PF.Widget.setState("refining", { sub: action.name.toLowerCase() });
      this.el && (this.el.innerHTML = `
        <div class="card card-pad" style="display:flex;gap:12px;align-items:center">
          <svg class="ic ic-lg spin" style="color:var(--accent)"><use href="#i-spark"/></svg>
          <div><b>Refining with the simulated AI provider…</b>
          <div class="muted" style="font-size:12.5px">The cleaned local transcript always stays available, whatever happens here.</div></div>
        </div>`);
      try {
        const out = await PF.AI.refine(actionId, s.result.final, instructions);
        PF.Widget.setState("idle");
        this.refresh();
        this._showAiCompare(s, out, action.name);
      } catch (err) {
        PF.Widget.setState("idle");
        this.refresh();
        PF.toast(err.simulatedOutage ? "AI service unavailable (simulated outage). Your local transcript is untouched." : "Refinement failed: " + err.message, "danger", 5200);
      }
    };

    // disclosure before remote processing (§4.5) — governed by the privacy setting
    if (PF.settings.confirmAiSend && !PF.settings.aiDisclosureAccepted) {
      PF.modal.open({
        title: "Before text is sent for AI refinement",
        body: `
          <div class="callout warn">${PF.icon("cloud-off")}
            <div class="c-body">In the production build, “${PF.esc(action.name)}” processes your <b>transcript text</b> with the configured AI provider — the raw audio is never sent. This prototype simulates the provider locally, so <b>nothing leaves your device</b> in this demo.</div>
          </div>
          <p class="muted" style="font-size:12.5px;margin:10px 0 0">You can require this confirmation every time in Settings → AI writing, and the provider's data-handling terms are shown on the License page in production.</p>`,
        actions: [
          { label: "Cancel" },
          { label: "Continue", kind: "primary", onClick: () => { PF.settings.aiDisclosureAccepted = true; PF.saveSettings(); doRefine(); } },
        ],
      });
    } else doRefine();
  },

  _showAiCompare(s, out, actionName) {
    const before = s.result.final;
    const after = out.text;
    const applied = (out.applied || []).join(", ");
    const diffHtml = PF.renderDiffHtml(before, after);
    const body = document.createElement("div");
    body.innerHTML = `
      <div class="compare-grid">
        <div><div class="compare-label">Cleaned local transcript</div><div class="compare-box">${PF.esc(before)}</div></div>
        <div><div class="compare-label">${PF.icon("spark")} Refined (${PF.esc(actionName)})</div><div class="compare-box" style="border-color:color-mix(in srgb,var(--accent) 40%,var(--border))">${PF.esc(after)}</div></div>
      </div>
      <div style="margin-top:12px">
        <div class="compare-label">Change summary</div>
        <div class="diff compare-box">${diffHtml}</div>
      </div>
      <div class="hint" style="margin-top:8px">Applied: ${PF.esc(applied || "—")} · Provider: ${PF.esc(PF.AI.providerLabel)}</div>
      ${out.note ? `<div class="callout info" style="margin-top:10px">${PF.icon("info")}<div class="c-body">${PF.esc(out.note)}</div></div>` : ""}`;
    PF.modal.open({
      title: "AI refinement — review before using", wide: true, body,
      actions: [
        {
          label: "Use refined text", kind: "primary", icon: "check",
          onClick: async () => {
            s.refined = after;
            s.refinedAction = actionName;
            if (s.savedId != null) {
              const rec = await PF.store.get("transcriptions", s.savedId).catch(() => null);
              if (rec) { rec.refined_text = after; rec.updated_at = Date.now(); await PF.store.put("transcriptions", rec); }
            }
            PF.toast("Refined text saved — the original transcript remains in history", "ok");
            this.refresh();
          },
        },
        {
          label: "Copy refined", icon: "copy",
          onClick: async () => { await PF.copyText(after); PF.toast("Refined text copied", "ok"); },
        },
        { label: "Keep original" },
      ],
    });
  },
};
