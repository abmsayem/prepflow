/* PrepFlow — first-run onboarding (§5.1, §10.7).
   Never downloads a model without explicit action; every permission is explained. */
"use strict";

PF.Onboarding = {
  step: 0,
  _meterOn: false,
  _modelDlDone: false,
  _dictationOk: false,

  start() {
    this.step = PF.settings.onboardingStep || 0;
    this.render();
  },

  finish() {
    PF.setSetting("onboardingDone", true);
    PF.setSetting("onboardingStep", 0);
    PF.$("#onboardingRoot").innerHTML = "";
    PF.toast("Setup complete — press " + PF.settings.shortcuts.dictate + " whenever you're ready", "ok", 4200);
    PF.router.go("dashboard");
  },

  skip() {
    PF.setSetting("onboardingStep", 0);
    PF.$("#onboardingRoot").innerHTML = "";
    PF.router.go("dashboard");
  },

  render() {
    if (this.step >= 7) { this.finish(); return; }
    PF.setSetting("onboardingStep", this.step);
    const root = PF.$("#onboardingRoot");
    const titles = ["Welcome", "Microphone", "Engine & model", "Shortcuts", "Test dictation", "Storage & privacy", "Ready"];
    root.innerHTML = `
      <div class="ob-overlay">
        <div class="ob-wrap">
          <div class="ob-steps">${titles.map((_, i) => `<div class="s ${i < this.step ? "done" : i === this.step ? "cur" : ""}"></div>`).join("")}</div>
          <div class="ob-card" id="obCard"></div>
        </div>
      </div>`;
    const card = PF.$("#obCard");
    const views = [this._vWelcome, this._vMic, this._vEngine, this._vShortcuts, this._vTest, this._vStorage, this._vDone];
    views[this.step].call(this, card);
  },

  _foot(card, back, next, nextLabel, extraSkip) {
    const foot = document.createElement("div");
    foot.className = "ob-foot";
    foot.innerHTML = `
      ${back ? '<button class="btn" data-back>Back</button>' : '<span></span>'}
      ${extraSkip ? '<span class="spacer"></span><button class="btn btn-ghost btn-sm skip" data-skip>Skip for now</button>' : '<span class="spacer"></span>'}
      <button class="btn btn-primary" data-next>${nextLabel || "Next"}</button>`;
    card.appendChild(foot);
    const b = foot.querySelector("[data-back]");
    if (b) b.addEventListener("click", () => { this._cleanup(); this.step--; this.render(); });
    const skip = foot.querySelector("[data-skip]");
    if (skip) skip.addEventListener("click", () => { this._cleanup(); this.skip(); });
    foot.querySelector("[data-next]").addEventListener("click", () => { this._cleanup(); this.step++; this.render(); });
  },

  _cleanup() {
    if (this._meterOn) { PF.Mic.stop(); this._meterOn = false; }
  },

  /* ---- 1. welcome ---- */
  _vWelcome(card) {
    card.innerHTML = `
      <h1>Welcome to PrepFlow</h1>
      <p class="lead">A private voice-typing companion: speech in, clean text out — with the processing that matters happening on this device.</p>
      <div class="stack" style="gap:10px">
        <div class="callout ok">${PF.icon("shield")}<div class="c-body"><b>Local by default.</b> Cleanup, vocabulary, history and storage run in this browser. Nothing is uploaded for core dictation.</div></div>
        <div class="callout info">${PF.icon("key")}<div class="c-body"><b>Lifetime core, separate optional AI.</b> Dictation, deterministic cleanup, custom vocabulary, history and models are the lifetime product. Grammar, tone and rewriting are an optional subscription — the core never depends on it.</div></div>
        <div class="callout warn">${PF.icon("alert")}<div class="c-body"><b>Honest engine disclosure.</b> Where a browser's built-in speech service is used, its privacy terms apply and we say so — on-device WASM inference is the roadmap (see step 3).</div></div>
      </div>`;
    this._foot(card, false, true, "Let's set up");
  },

  /* ---- 2. microphone ---- */
  _vMic(card) {
    card.innerHTML = `
      <h1>Microphone</h1>
      <p class="lead">Grant access, pick your input device and verify the level. You can skip this — the simulated engine needs no microphone.</p>
      <div class="perm-box">
        <div class="big">${PF.icon("mic")}</div>
        <div id="obMicState">
          <button class="btn btn-primary" id="obGrant">${PF.icon("mic")} Grant microphone access</button>
        </div>
        <div class="hint" style="max-width:46ch">Used only for live dictation. Audio is never stored after processing.</div>
      </div>
      <div id="obMeter"></div>`;
    const state = PF.$("#obMicState");
    const grant = PF.$("#obGrant");
    grant.addEventListener("click", async () => {
      grant.disabled = true;
      try {
        await PF.Mic.startMeter((v) => { const bar = PF.$("#obLvl"); if (bar) bar.style.width = Math.round(v * 100) + "%"; });
        this._meterOn = true;
        const devices = await PF.Mic.list();
        state.innerHTML = `
          <div class="row row-tight" style="justify-content:center">
            <span class="chip chip-ok">${PF.icon("check")} permission granted</span>
            <select class="select" id="obDevice" style="max-width:250px">
              <option value="">System default</option>
              ${devices.map((d) => `<option value="${PF.esc(d.deviceId)}" ${PF.settings.audioDeviceId === d.deviceId ? "selected" : ""}>${PF.esc(d.label || "Microphone")}</option>`).join("")}
            </select>
          </div>`;
        PF.$("#obMeter").innerHTML = `
          <div class="meter" style="max-width:320px;margin:10px auto 0"><div class="meter-fill" id="obLvl"></div></div>
          <div class="hint" style="text-align:center;margin-top:5px">Speak — the bar should bounce with your voice.</div>`;
        PF.$("#obDevice").addEventListener("change", async (e) => {
          PF.setSetting("audioDeviceId", e.target.value);
          PF.Mic.stop();
          try { await PF.Mic.startMeter((v) => { const bar = PF.$("#obLvl"); if (bar) bar.style.width = Math.round(v * 100) + "%"; }, e.target.value || undefined); }
          catch (err) { PF.toast("Could not switch device: " + err.message, "warn"); }
        });
        PF.logEvent("onboarding", "mic permission granted");
      } catch (err) {
        state.innerHTML = `<div class="callout danger" style="max-width:44ch;margin:0 auto">${PF.icon("mic-off")}<div class="c-body"><b>Permission denied or unavailable.</b> ${PF.esc(err.message)}<div class="hint" style="margin-top:4px">Recovery: click the permissions icon in the address bar → allow microphone → retry. The simulated engine works without a mic meanwhile.</div></div></div>`;
        PF.logEvent("onboarding", "mic permission failed: " + err.message);
      }
    });
    this._foot(card, true, true, "Continue", true);
  },

  /* ---- 3. engine & model ---- */
  _vEngine(card) {
    const wsOk = PF.WebSpeech.supported();
    card.innerHTML = `
      <h1>Engine & model</h1>
      <p class="lead">Choose how speech becomes text. Nothing downloads without an explicit click — sizes are shown first.</p>
      <div class="stack" style="gap:10px">
        <div class="card card-pad" style="border-color:var(--accent)">
          <div class="row"><b>Simulated engine (recommended in this prototype)</b><span class="chip chip-accent">zero download</span></div>
          <div class="hint" style="margin-top:4px">Type or paste what you "said" and exercise the full pipeline — ideal for demos and QA.</div>
          <button class="btn btn-sm btn-primary" data-engine="sim" style="margin-top:8px">${PF.settings.engine === "sim" ? "Selected ✓" : "Select"}</button>
        </div>
        <div class="card card-pad">
          <div class="row"><b>Browser speech service ${wsOk ? "" : '<span class="chip">not in this browser</span>'}</b></div>
          <div class="hint" style="margin-top:4px">Live dictation via the browser's recognition. Privacy: depending on the browser, audio may be processed by the vendor's service under its terms — disclosed, not claimed as offline.</div>
          <button class="btn btn-sm ${wsOk ? "" : "disabled"}" data-engine="webspeech" style="margin-top:8px">${PF.settings.engine === "webspeech" ? "Selected ✓" : wsOk ? "Select" : "Unavailable"}</button>
        </div>
        <div class="card card-pad">
          <div class="row"><b>Whisper tiny (75 MB)</b><span class="chip">on-device model</span></div>
          <div class="hint" style="margin-top:4px">The production companion downloads a quantized model into browser storage and runs inference locally in a Worker. Here you can exercise the explicit-download + checksum flow with a metadata simulation.</div>
          <div class="row" style="margin-top:8px">
            <button class="btn btn-sm" id="obDl">${PF.icon("download")} Download (75 MB, simulated)</button>
            <span id="obDlStatus" class="hint"></span>
          </div>
          <div class="progress dl-area" id="obDlBar" style="display:none;margin-top:8px"><div class="progress-fill"></div></div>
        </div>
      </div>`;
    card.querySelectorAll("[data-engine]").forEach((b) => b.addEventListener("click", () => {
      const e = PF.Engines.get(b.dataset.engine);
      if (!e.available()) { PF.toast(e.unsupportedNote || "Unavailable", "warn", 4500); return; }
      PF.setSetting("engine", e.id);
      PF.toast(`Engine: ${e.name}`, "ok");
      this._vEngine(card);
    }));
    const dl = PF.$("#obDl");
    dl.addEventListener("click", async () => {
      dl.disabled = true;
      const bar = PF.$("#obDlBar");
      bar.style.display = "block";
      const status = PF.$("#obDlStatus");
      try {
        await PF.Models.download("whisper-tiny", (p) => { bar.firstElementChild.style.width = p + "%"; status.textContent = `downloading ${p}% — ${PF.fmtBytes(PF.Models.META.find((m) => m.id === "whisper-tiny").sizeBytes)}`; });
        status.textContent = "installed — checksum verified ✓";
        this._modelDlDone = true;
        PF.toast("Starter model installed (simulated)", "ok");
      } catch (err) {
        status.textContent = err.message;
        bar.style.display = "none";
        dl.disabled = false;
      }
    });
    this._foot(card, true, true, "Continue", true);
  },

  /* ---- 4. shortcuts ---- */
  _vShortcuts(card) {
    card.innerHTML = `
      <h1>Shortcuts</h1>
      <p class="lead">The desktop app registers OS-wide shortcuts. In the browser companion they work on this page — configurable below and in Settings.</p>
      <div class="row" style="gap:22px;flex-wrap:wrap">
        <div>
          <div class="hint" style="margin-bottom:4px">Start / stop dictation</div>
          <button class="btn" data-rec="dictate"><span class="kbd" style="font-size:14px;padding:4px 12px">${PF.esc(PF.settings.shortcuts.dictate)}</span></button>
        </div>
        <div>
          <div class="hint" style="margin-bottom:4px">Cancel recording</div>
          <button class="btn" data-rec="cancel"><span class="kbd" style="font-size:14px;padding:4px 12px">${PF.esc(PF.settings.shortcuts.cancel)}</span></button>
        </div>
      </div>
      <div id="obRecOut" class="hint" style="margin-top:10px">Click a shortcut to re-record it. Conflicts with the other shortcut are rejected; browser-reserved combinations stay with the browser.</div>`;
    card.querySelectorAll("[data-rec]").forEach((b) => b.addEventListener("click", () => {
      const which = b.dataset.rec;
      const out = PF.$("#obRecOut");
      out.textContent = "Press the new combination… (Esc cancels)";
      PF.recordingShortcut = true;
      const onKey = (e) => {
        e.preventDefault();
        window.removeEventListener("keydown", onKey, true);
        PF.recordingShortcut = false;
        if (e.key === "Escape") { out.textContent = "Unchanged."; return; }
        const combo = PF.comboFromEvent(e);
        // keep listening after an invalid attempt, same as the settings recorder
        if (!combo) { out.textContent = "Include a normal key — try again."; PF.recordingShortcut = true; window.addEventListener("keydown", onKey, true); return; }
        const other = which === "dictate" ? PF.settings.shortcuts.cancel : PF.settings.shortcuts.dictate;
        if (combo.toLowerCase() === other.toLowerCase()) { out.textContent = "Already used by the other shortcut."; PF.recordingShortcut = true; window.addEventListener("keydown", onKey, true); return; }
        PF.setSetting("shortcuts." + which, combo);
        out.innerHTML = `Saved <span class="kbd">${PF.esc(combo)}</span>`;
        this._vShortcuts(card);
      };
      window.addEventListener("keydown", onKey, true);
    }));
    this._foot(card, true, true, "Continue", true);
  },

  /* ---- 5. test dictation ---- */
  _vTest(card) {
    card.innerHTML = `
      <h1>Test dictation</h1>
      <p class="lead">A quick pass with the simulated engine so you can see the cleanup in action. Edit the "spoken" text if you like, then process it.</p>
      <textarea class="input" id="obTestIn" rows="3" style="min-height:84px">  hi   team   this is   prepflow  ,  it works really   well ..  i i think its great  </textarea>
      <div class="row" style="margin-top:10px">
        <button class="btn btn-primary" id="obTestRun">${PF.icon("bolt")} Process</button>
        <span class="hint">Runs the same pipeline as real dictation.</span>
      </div>
      <div id="obTestOut" style="margin-top:12px"></div>`;
    PF.$("#obTestRun").addEventListener("click", async () => {
      const out = PF.$("#obTestOut");
      out.innerHTML = `<div class="hint">Processing locally…</div>`;
      const raw = PF.$("#obTestIn").value;
      const result = await PF.Pipeline.run(raw);
      out.innerHTML = `
        <div class="compare-grid">
          <div><div class="compare-label">What you "said"</div><div class="compare-box">${PF.esc(result.original)}</div></div>
          <div><div class="compare-label">${PF.icon("check")} Cleaned</div><div class="compare-box" style="border-color:color-mix(in srgb,var(--ok-strong) 35%,var(--border))">${PF.esc(result.final)}</div></div>
        </div>
        <div class="callout ok" style="margin-top:10px">${PF.icon("check")}<div class="c-body"><b>That's the workflow.</b> Vocabulary rules and stage toggles are in Settings; every transformation is traceable on the Dictation page.</div></div>`;
      this._dictationOk = true;
    });
    this._foot(card, true, true, "Continue", true);
  },

  /* ---- 6. storage & privacy ---- */
  _vStorage(card) {
    card.innerHTML = `
      <h1>Storage & privacy</h1>
      <p class="lead">Where your data lives, and how to take it away or delete it.</p>
      <div class="stack" style="gap:10px">
        <div class="callout info">${PF.icon("shield")}<div class="c-body"><b>Local storage.</b> Transcripts, vocabulary, snippets and model records live in this browser's IndexedDB. Settings live in localStorage. There is no cloud sync and no account.</div></div>
        <div class="callout warn">${PF.icon("alert")}<div class="c-body"><b>Browser storage can be cleared.</b> By the browser itself, by you, or by storage-pressure eviction. Export transcripts (History → Export all) for anything important.</div></div>
        <div class="callout ok">${PF.icon("trash")}<div class="c-body"><b>You stay in control.</b> Delete individual transcripts or everything in History / Settings → Privacy. Retention can auto-delete after 30/90/365 days. Temporary audio is never kept.</div></div>
      </div>`;
    this._foot(card, true, true, "Continue");
  },

  /* ---- 7. done ---- */
  _vDone(card) {
    card.innerHTML = `
      <h1>You're ready</h1>
      <p class="lead">Press <span class="kbd">${PF.esc(PF.settings.shortcuts.dictate)}</span> to dictate anywhere in the app, or click the mic on the dashboard. The Notes panel is your safe-insertion sandbox.</p>
      <div class="row row-tight" style="flex-wrap:wrap">
        <span class="chip chip-accent">${PF.icon(PF.Engines.get(PF.settings.engine).icon)} ${PF.esc(PF.Engines.get(PF.settings.engine).name)}</span>
        <span class="chip">${PF.icon("cpu")} ${PF.esc(PF.Models.get(PF.settings.activeModel)?.name || "browser speech")}</span>
        <span class="chip">${PF.icon("keyboard")} ${PF.esc(PF.settings.shortcuts.dictate)}</span>
      </div>
      <div class="callout info" style="margin-top:12px">${PF.icon("info")}<div class="c-body">Redeem an AppSumo demo code on the License page to see tier activation, device limits and the signed entitlement token — and try the AI subscription flow while you're there.</div></div>`;
    this._foot(card, true, true, "Start using PrepFlow");
  },
};
