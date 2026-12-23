/* PrepFlow — Model manager (§6.8, §10.6), Settings (§6.9), License (§6.10) */
"use strict";

/* ================= Model registry ================= */
PF.Models = {
  _installed: null,

  META: [
    { id: "browser-speech", name: "Browser speech service", version: "built-in", sizeBytes: 0, langs: "Browser-dependent", hw: "—", license: "Browser vendor terms", builtIn: true,
      desc: "Recognition delegated to the browser's speech service where available. Privacy depends on the browser — see the engine note." },
    { id: "whisper-tiny-wasm", name: "Whisper tiny — WASM (on-device)", version: "v1 · quantized ONNX", sizeBytes: 0, langs: "Multilingual", hw: "WebAssembly Worker · ~1 GB RAM", license: "MIT (Apache-2.0 runtime)",
      desc: "True on-device inference in this browser: Whisper tiny (ONNX, quantized) on onnxruntime-web, run in a Web Worker. Downloads once (≈ 64 MB incl. runtime), SHA-256 pinned, then works offline." },
    { id: "silero-vad", name: "Silero VAD", version: "v5", sizeBytes: 2 * 1024 * 1024, langs: "—", hw: "Any", license: "MIT", notBundled: true,
      desc: "Voice-activity detection — trims silence and noise before recognition (roadmap; the desktop app ships energy VAD today)." },
  ],

  async loadInstalled() {
    this._installed = await PF.store.all("models");
    return this._installed;
  },

  record(id) { return (this._installed || []).find((m) => m.id === id) || null; },
  get(id) {
    const meta = this.META.find((m) => m.id === id);
    if (!meta) return null;
    const rec = this.record(id);
    return { ...meta, installed: meta.builtIn || !!rec, record: rec || null };
  },
  activeId() { return PF.settings.activeModel; },

  async download(id, onProgress) {
    if (id === "whisper-tiny-wasm") {
      // real transfer: every file is fetched, SHA-256-verified against the
      // pinned digest and only then stored (see 25b-wasm.js)
      const rec = await PF.WasmWhisper.install(onProgress);
      return rec;
    }
    const meta = this.META.find((m) => m.id === id);
    if (!meta || meta.builtIn || meta.notBundled) throw new Error("This model cannot be downloaded here.");
    throw new Error("No download source is configured for this model.");
  },

  async setActive(id) {
    const m = this.get(id);
    if (!m || !m.installed) { PF.toast("Download the model first", "warn"); return; }
    PF.setSetting("activeModel", id);
    if (id === "whisper-tiny-wasm") PF.setSetting("engine", "wasm");
    PF.toast(`Active model: ${m.name}`, "ok");
  },

  async remove(id) {
    if (id === "whisper-tiny-wasm") {
      await PF.WasmWhisper.uninstall();
    } else {
      await PF.store.del("models", id);
      this._installed = (this._installed || []).filter((m) => m.id !== id);
    }
    if (PF.settings.activeModel === id) PF.setSetting("activeModel", "browser-speech");
    if (PF.settings.engine === "wasm") PF.setSetting("engine", "sim");
    PF.logEvent("model", "deleted " + id);
  },

  async storageEstimate() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        return { usage: e.usage || 0, quota: e.quota || 0, available: true };
      }
    } catch (e) {}
    return { available: false };
  },
};

/* ================= Models page ================= */
PF.pages.models = {
  title: "Models",

  async render(el) { this.el = el; await this.refresh(); },

  async refresh() {
    const el = this.el;
    if (!el) return;
    await PF.Models.loadInstalled();
    const est = await PF.Models.storageEstimate();

    const wasmReady = PF.WasmWhisper.installedCache;
    el.innerHTML = `
      <p class="page-desc">Explicit downloads with pinned checksum verification — nothing is fetched silently. Model storage stays inside this app's browser data, and a downloaded model keeps working offline.</p>
      ${wasmReady
        ? `<div class="callout ok" style="margin-bottom:14px">${PF.icon("check")}<div class="c-body"><b>Whisper WASM installed.</b> On-device inference is ready — pick the <b>Whisper WASM</b> engine on the Dictation page. Every file was verified against its pinned SHA-256 before being stored.</div></div>`
        : `<div class="callout info" style="margin-bottom:14px">${PF.icon("cpu")}<div class="c-body"><b>On-device engine:</b> download <b>Whisper tiny — WASM</b> below to run real speech recognition in this browser (≈ ${PF.fmtBytes(PF.WasmWhisper.totalBytes())}, one-time). The download is pinned: every file's SHA-256 must match before it is stored; a mismatch discards it. After installation the engine works fully offline.</div></div>`}
      <div class="card" style="margin-bottom:14px">
        ${PF.Models.META.map((m) => {
          const inst = PF.Models.get(m.id);
          const active = PF.Models.activeId() === m.id;
          return `
          <div class="model-card" data-model="${m.id}">
            <div class="m-main">
              <div class="m-name">${PF.esc(m.name)}
                ${active ? '<span class="chip chip-ok"><span class="dot"></span> active</span>' : ""}
                ${m.builtIn ? '<span class="chip">built-in</span>' : ""}
                ${m.notBundled ? '<span class="chip">roadmap</span>' : ""}
              </div>
              <div class="m-desc">${PF.esc(m.desc)}</div>
              <div class="m-meta">
                ${m.sizeBytes ? `<span class="chip">${PF.icon("download")} ${PF.fmtBytes(m.sizeBytes)}</span>` : (m.id === "whisper-tiny-wasm" ? `<span class="chip">${PF.icon("download")} ${PF.fmtBytes(PF.WasmWhisper.totalBytes())}</span>` : "")}
                <span class="chip">${PF.icon("text")} ${PF.esc(m.langs)}</span>
                <span class="chip">${PF.icon("cpu")} ${PF.esc(m.hw)}</span>
                <span class="chip">${PF.icon("shield")} ${PF.esc(m.license)}</span>
              </div>
              ${inst.record ? `<div class="hint" style="margin-top:6px">${PF.icon("check")} Installed ${PF.fmtDateOnly(inst.record.installed_at)} · checksum <span class="mono">${PF.esc(inst.record.checksum.slice(0, 16))}…</span> verified</div>` : ""}
            </div>
            <div class="m-actions">
              ${!m.builtIn && !m.notBundled && !inst.installed ? `<button class="btn btn-sm btn-primary" data-dl="${m.id}">${PF.icon("download")} Download</button>` : ""}
              ${!m.notBundled && inst.installed && !active ? `<button class="btn btn-sm" data-activate="${m.id}">${PF.icon("check")} Set active</button>` : ""}
              ${!m.builtIn && !m.notBundled && inst.installed ? `<button class="btn btn-sm btn-danger" data-mdel="${m.id}">${PF.icon("trash")} Delete</button>` : ""}
              ${m.notBundled ? `<span class="hint">WASM runtime planned — see disclosure above</span>` : ""}
            </div>
            <div class="dl-area" data-progress="${m.id}" style="width:100%"></div>
          </div>`;
        }).join("")}
      </div>
      <div class="card card-pad">
        <div class="row">
          <div>
            <b style="font-size:13px">Browser storage</b>
            <div class="hint">${est.available
              ? `Used ${PF.fmtBytes(est.usage)} of ${PF.fmtBytes(est.quota)} available — transcripts, vocabulary, snippets and model records live here.`
              : "Storage estimate unavailable in this browser."} Browser storage can be cleared by the browser or OS — export important transcripts from History.</div>
          </div>
          <div class="spacer"></div>
          <button class="btn btn-sm" data-est-refresh>${PF.icon("refresh")} Refresh</button>
        </div>
      </div>`;

    el.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", async () => {
      const id = b.dataset.dl;
      const area = el.querySelector(`[data-progress="${id}"]`);
      area.innerHTML = `<div class="progress"><div class="progress-fill" data-bar></div></div>
        <div class="hint" data-status style="margin-top:5px">Starting download… (never automatic — you clicked)</div>`;
      const bar = area.querySelector("[data-bar]"), status = area.querySelector("[data-status]");
      b.disabled = true;
      try {
        const total = id === "whisper-tiny-wasm" ? PF.WasmWhisper.totalBytes() : (PF.Models.META.find((m) => m.id === id) || {}).sizeBytes;
        await PF.Models.download(id, (p) => {
          bar.style.width = p + "%";
          status.textContent = `Downloading ${p}% of ${PF.fmtBytes(total)} — verifying SHA-256 per file…`;
        });
        area.innerHTML = `<div class="hint" style="color:var(--ok-strong)">${PF.icon("check")} Download complete — checksum verified.</div>`;
        PF.toast(`${PF.Models.get(id).name} installed`, "ok");
        setTimeout(() => this.refresh(), 800);
      } catch (err) {
        area.innerHTML = `<div class="hint" style="color:var(--danger-strong)">${PF.icon("alert")} ${PF.esc(err.message)}</div>`;
        b.disabled = false;
      }
    }));
    el.querySelectorAll("[data-activate]").forEach((b) => b.addEventListener("click", async () => {
      await PF.Models.setActive(b.dataset.activate);
      this.refresh();
    }));
    el.querySelectorAll("[data-mdel]").forEach((b) => b.addEventListener("click", async () => {
      const m = PF.Models.get(b.dataset.mdel);
      const yes = await PF.confirm({ title: `Delete ${m.name}?`, message: b.dataset.mdel === "whisper-tiny-wasm" ? "The model files are removed from browser storage. You can download them again later." : "The model record is removed from storage. You can download it again later.", confirmLabel: "Delete model", danger: true });
      if (!yes) return;
      await PF.Models.remove(b.dataset.mdel);
      PF.toast("Model deleted", "ok");
      this.refresh();
    }));
    el.querySelectorAll("[data-est-refresh]").forEach((b) => b.addEventListener("click", () => this.refresh()));
  },
};

/* ================= Settings page ================= */
PF.pages.settings = {
  title: "Settings",

  _section(title, icon, inner) {
    return `<div class="card"><div class="card-head">${PF.icon(icon)}<h3>${title}</h3></div><div class="card-body">${inner}</div></div>`;
  },
  _row(lbl, sub, control) {
    return `<div class="setting-row"><div><div class="lbl">${lbl}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div><div class="right">${control}</div></div>`;
  },
  _switch(path, checked, id, extra) {
    return `<label class="switch"><input type="checkbox" data-setting="${path}" ${checked ? "checked" : ""} ${id ? `id="${id}"` : ""} ${extra || ""}><span class="track"></span><span class="thumb"></span></label>`;
  },

  async render(el, opts) { this.el = el; await this.refresh(opts); },

  async refresh(opts) {
    const el = this.el;
    if (!el) return;
    const s = PF.settings;
    const micDevices = await PF.Mic.list();
    const est = await PF.Models.storageEstimate();

    el.innerHTML = `
      <p class="page-desc">Everything persists in this browser. Reset returns to defaults with confirmation.</p>
      <div class="stack">

      ${this._section("General", "settings", `
        ${this._row("Theme", "Follows system by default", `
          <div class="seg" data-seg="theme">
            <button data-v="auto" class="${s.theme === "auto" ? "on" : ""}">Auto</button>
            <button data-v="light" class="${s.theme === "light" ? "on" : ""}">Light</button>
            <button data-v="dark" class="${s.theme === "dark" ? "on" : ""}">Dark</button>
          </div>`)}
        ${this._row("Animations", "Reduced motion respects your OS setting", `
          <div class="seg" data-seg="motion">
            <button data-v="auto" class="${s.motion === "auto" ? "on" : ""}">Auto</button>
            <button data-v="off" class="${s.motion === "off" ? "on" : ""}">Off</button>
          </div>`)}
        ${this._row("Recognition language", "Used by the browser speech service and stored with transcripts", `
          <select class="select" data-select="language" style="max-width:190px">
            ${PF.LANGUAGES.map((l) => `<option value="${l[0]}" ${s.language === l[0] ? "selected" : ""}>${l[1]}</option>`).join("")}
          </select>`)}
        ${this._row("Reset to defaults", "Restores all settings; transcripts and vocabulary are kept", `<button class="btn btn-sm btn-danger" data-act="reset">${PF.icon("refresh")} Reset</button>`)}
      `)}

      ${this._section("Audio & microphone", "mic", `
        ${this._row("Input device", micDevices.length ? "Device names appear after microphone permission is granted" : "Grant microphone access to list devices", `
          <select class="select" data-select="audioDeviceId" style="max-width:230px">
            <option value="">System default</option>
            ${micDevices.map((d) => `<option value="${PF.esc(d.deviceId)}" ${s.audioDeviceId === d.deviceId ? "selected" : ""}>${PF.esc(d.label || "Microphone (name hidden until granted)")}</option>`).join("")}
          </select>`)}
        ${this._row("Microphone test", "Shows a live input level meter", `
          <div class="row row-tight">
            <button class="btn btn-sm" id="micTestBtn">${PF.icon("play")} Test</button>
            <button class="btn btn-sm btn-ghost" id="micPermBtn" style="display:none">${PF.icon("mic")} Grant</button>
          </div>`)}
        <div id="meterArea" style="padding-top:6px"></div>
      `)}

      ${this._section("Dictation", "mic", `
        ${this._row("Auto-insert into the focused target", "When off, results stay in the widget for review and manual copy", this._switch("autoInsert", s.autoInsert))}
        ${this._row("Default engine", "", `
          <select class="select" data-select="engine" style="max-width:230px">
            ${PF.Engines.list().map((e) => `<option value="${e.id}" ${s.engine === e.id ? "selected" : ""} ${e.available() ? "" : "disabled"}>${PF.esc(e.name)}${e.available() ? "" : " (unavailable)"}</option>`).join("")}
          </select>`)}
      `)}

      ${this._section("Text cleanup", "bolt", `
        ${PF.Pipeline.stages.map((st) => this._row(PF.esc(st.name), PF.esc(st.desc), this._switch("cleanup." + st.id, s.cleanup[st.id] !== false))).join("")}
        <div class="hint" style="margin-top:8px">Deterministic cleanup never rewrites meaning — when unsure it preserves the original output.</div>
      `)}

      ${this._section("Shortcuts", "keyboard", `
        ${this._row("Start / stop dictation", "Works anywhere in this app. Browser-reserved combos (like plain Ctrl+T) can't be captured", `
          <button class="btn btn-sm" data-rec="dictate"><span class="kbd">${PF.esc(s.shortcuts.dictate)}</span> Change</button>`)}
        ${this._row("Cancel dictation", "Discards the recording; nothing is inserted", `
          <button class="btn btn-sm" data-rec="cancel"><span class="kbd">${PF.esc(s.shortcuts.cancel)}</span> Change</button>`)}
        <div id="recArea" class="hint" style="padding-top:6px"></div>
      `)}

      ${this._section("AI writing", "spark", `
        ${this._row("Confirm before AI processing", "Shows the remote-processing disclosure before each refinement batch", this._switch("confirmAiSend", s.confirmAiSend))}
        ${this._row("Provider", "Text-only — raw audio is never sent to AI providers", `<span class="chip">${PF.esc(PF.AI.providerLabel)}</span>`)}
        <div class="hint" style="margin-top:6px">AI refinement never blocks dictation: if the provider fails, your cleaned local transcript is still inserted.</div>
      `)}

      ${this._section("Licensing service", "key", `
        ${this._row("Service URL", "Where redemption, device seats and subscription state are served. Change it only if you run your own deployment.", `
          <input class="input" id="licApiBase" value="${PF.esc(s.licensing.apiBase)}" placeholder="https://your-licensing-service" style="max-width:280px">`)}
        ${this._row("Demo mode", "Offline simulated service for evaluation: redemption, device limits and the demo subscription run against local data. Real Ed25519 signatures, but demo tokens never pass production verification.", this._switch("licensing.demoMode", s.licensing.demoMode))}
        <div class="hint" style="margin-top:6px">Demo mode off (default) = live service: codes are redeemed over HTTP and entitlement tokens are verified against the pinned service key.</div>
      `)}

      ${this._section("Privacy & storage", "shield", `
        ${this._row("Save transcript history", "Stores transcripts locally in this browser", this._switch("historyEnabled", s.historyEnabled))}
        ${this._row("Retention", "Automatically delete transcripts older than this", `
          <select class="select" data-select="retentionDays" style="max-width:170px">
            <option value="0" ${!s.retentionDays ? "selected" : ""}>Keep forever</option>
            <option value="30" ${s.retentionDays === 30 ? "selected" : ""}>30 days</option>
            <option value="90" ${s.retentionDays === 90 ? "selected" : ""}>90 days</option>
            <option value="365" ${s.retentionDays === 365 ? "selected" : ""}>1 year</option>
          </select>`)}
        ${this._row("Target app (Notes)", "The safe-insertion sandbox panel", this._switch("notepadVisible", s.notepadVisible))}
        ${this._row("Temporary audio", "Never retained after processing — the simulated engine takes text; the browser speech service streams to the vendor", `<span class="chip chip-ok">${PF.icon("check")} off by default</span>`)}
        ${this._row("Storage used", est.available ? `${PF.fmtBytes(est.usage)} of ${PF.fmtBytes(est.quota)}` : "Estimate unavailable", `<button class="btn btn-sm btn-ghost" data-act="est-refresh">${PF.icon("refresh")}</button>`)}
        ${this._row("Delete all app data", "Removes transcripts, vocabulary, snippets, profiles, models and settings from this browser. Export transcripts first!", `<button class="btn btn-sm btn-danger" data-act="wipe">${PF.icon("trash")} Delete everything…</button>`)}
      `)}

      ${this._section("Diagnostics", "monitor", `
        ${this._row("Run self-tests", "Pipeline fixtures, vocabulary safety, licensing validation, storage round-trip", `<button class="btn btn-sm btn-primary" data-act="selftest">${PF.icon("play")} Run tests</button>`)}
        <div id="testOut" style="padding-top:6px"></div>
        ${this._row("Event log", "Recent in-app events (kept in memory only)", `<button class="btn btn-sm" data-act="showlog">${PF.icon("text")} View log</button>`)}
        <div class="setting-row"><div><div class="lbl">Failure simulations</div><div class="sub">Exercise error paths the QA matrix requires: provider outage, download failure, licensing network failure</div></div>
          <div class="right"></div></div>
        <div class="row row-tight" style="padding:0 0 4px">
          ${this._row("Simulate AI provider outage", "", this._switch("sim.outage", s.sim.outage))}
          ${this._row("Simulate model download failure", "", this._switch("sim.downloadFail", s.sim.downloadFail))}
          ${this._row("Simulate licensing network failure", "", this._switch("sim.licenseNetFail", s.sim.licenseNetFail))}
        </div>
        <dl class="kv" style="margin-top:8px">
          <dt>Browser</dt><dd>${PF.esc((navigator.userAgent.match(/(Chrome|Firefox|Safari|Edg)\/[\d.]+/g) || [navigator.userAgent]).join(", "))}</dd>
          <dt>Web Speech API</dt><dd>${PF.WebSpeech.supported() ? "available" : "not available"}</dd>
          <dt>IndexedDB</dt><dd>${PF.db.available() ? "available" : "unavailable (memory fallback)"}</dd>
          <dt>Clipboard</dt><dd>${navigator.clipboard ? "async API" : "fallback method"}</dd>
          <dt>App version</dt><dd class="mono">1.0.0-prototype</dd>
        </dl>
      `)}
      </div>`;

    // ---- wiring ----
    el.querySelectorAll("[data-setting]").forEach((c) => c.addEventListener("change", async () => {
      const path = c.dataset.setting;
      PF.setSetting(path, c.checked);
      if (path === "notepadVisible") c.checked ? PF.Notepad.show() : PF.Notepad.hide();
      if (path === "historyEnabled") PF.toast(c.checked ? "History enabled" : "History disabled — new dictations won't be saved", "info");
      if (path === "licensing.demoMode") PF.toast(c.checked ? "Demo mode on — simulated licensing service" : "Live licensing service — real redemption over HTTP", "info");
    }));

    // licensing service URL
    const apiBaseInput = el.querySelector("#licApiBase");
    if (apiBaseInput) apiBaseInput.addEventListener("change", () => {
      const v = apiBaseInput.value.trim().replace(/\/+$/, "");
      PF.setSetting("licensing.apiBase", v);
      PF.toast(v ? `Licensing service: ${v}` : "Licensing service URL cleared", "ok");
    });
    el.querySelectorAll("[data-seg]").forEach((seg) => seg.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
      PF.setSetting(seg.dataset.seg, b.dataset.v);
      PF.applyTheme();
      this.refresh();
    })));
    el.querySelectorAll("[data-select]").forEach((sel) => sel.addEventListener("change", () => {
      const path = sel.dataset.select;
      PF.setSetting(path, path === "retentionDays" ? Number(sel.value) : sel.value);
      if (path === "engine") PF.toast("Default engine updated", "ok");
    }));
    el.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", async () => {
      const a = b.dataset.act;
      if (a === "reset") {
        const yes = await PF.confirm({ title: "Reset all settings?", message: "Settings return to defaults. Transcripts, vocabulary and snippets are kept.", confirmLabel: "Reset", danger: true });
        if (yes) {
          localStorage.removeItem("pf.settings.v1");
          PF.loadSettings();
          PF.applyTheme();
          PF.toast("Settings reset", "ok");
          this.refresh();
        }
      } else if (a === "est-refresh") this.refresh();
      else if (a === "selftest") {
        const out = el.querySelector("#testOut");
        out.innerHTML = `<div class="hint">Running…</div>`;
        const results = await PF.Tests.runAll();
        out.innerHTML = `
          <div class="row" style="margin-bottom:6px">
            <span class="chip ${results.failed ? "chip-danger" : "chip-ok"}"><span class="dot"></span> ${results.passed} passed · ${results.failed} failed</span>
            <span class="hint">${results.ms} ms</span>
          </div>
          ${results.list.map((r) => `<div class="test-result">
            <span class="t-badge ${r.ok ? "pass" : "fail"}">${r.ok ? "PASS" : "FAIL"}</span>
            <div><div class="t-name">${PF.esc(r.name)}</div>${r.msg ? `<div class="t-msg">${PF.esc(r.msg)}</div>` : ""}</div>
          </div>`).join("")}`;
      } else if (a === "showlog") {
        const txt = PF.logs.slice().reverse().map((l) => `${new Date(l.t).toISOString()}  ${l.type.padEnd(10)} ${l.detail}`).join("\n") || "No events yet.";
        PF.modal.open({
          title: "Event log (this session)", wide: true,
          body: `<div class="log-view">${PF.esc(txt)}</div>`,
          actions: [{ label: "Copy", onClick: async () => { await PF.copyText(txt); PF.toast("Log copied", "ok"); } }, { label: "Close", kind: "primary" }],
        });
      } else if (a === "wipe") {
        const wipeModal = PF.confirm({
          title: "Delete all app data?",
          message: "This removes <b>all transcripts, vocabulary, snippets, profiles, model records, license data and settings</b> from this browser. This cannot be undone.",
          confirmLabel: "Delete everything", danger: true,
          extra: `<div style="margin-top:10px"><button class="btn btn-sm" id="wipeExport">${PF.icon("download")} Export transcripts first</button></div>`,
        });
        // the confirm modal renders synchronously, so the export button
        // exists by now — bind it here, not at page render time
        const we = document.getElementById("wipeExport");
        if (we) we.addEventListener("click", async () => {
          const all = (await PF.store.all("transcriptions")).sort((a, b) => b.created_at - a.created_at);
          PF.pages.history._export(all);
        });
        const yes = await wipeModal;
        if (!yes) return;
        for (const store of ["transcriptions", "vocabulary", "snippets", "profiles", "models"]) await PF.store.clear(store);
        Object.keys(localStorage).filter((k) => k.startsWith("pf.")).forEach((k) => localStorage.removeItem(k));
        PF.toast("All data deleted — reloading…", "ok");
        setTimeout(() => location.reload(), 900);
      }
    }));

    // shortcut recorder
    el.querySelectorAll("[data-rec]").forEach((b) => b.addEventListener("click", () => {
      const which = b.dataset.rec;
      const area = el.querySelector("#recArea");
      area.innerHTML = `<span style="color:var(--warn-strong)">Press the new shortcut for “${which === "dictate" ? "start/stop dictation" : "cancel dictation"}”… (Esc keeps the current one)</span>`;
      PF.recordingShortcut = true;
      const onKey = (e) => {
        e.preventDefault(); e.stopPropagation();
        window.removeEventListener("keydown", onKey, true);
        PF.recordingShortcut = false;
        if (e.key === "Escape") { area.innerHTML = `<span class="hint">Unchanged.</span>`; return; }
        const combo = PF.comboFromEvent(e);
        // keep listening after an invalid attempt — one typo shouldn't force
        // the user to click "Change" again
        if (!combo || ["Control", "Meta", "Alt", "Shift"].includes(e.key)) { area.innerHTML = `<span class="error-text">Include a normal key with the modifier — try again.</span>`; PF.recordingShortcut = true; window.addEventListener("keydown", onKey, true); return; }
        const other = which === "dictate" ? s.shortcuts.cancel : s.shortcuts.dictate;
        if (combo.toLowerCase() === other.toLowerCase()) { area.innerHTML = `<span class="error-text">Already used by the other shortcut — try again.</span>`; PF.recordingShortcut = true; window.addEventListener("keydown", onKey, true); return; }
        PF.setSetting("shortcuts." + which, combo);
        const kbd = b.querySelector(".kbd");
        if (kbd) kbd.textContent = combo;
        area.innerHTML = `<span class="hint">Saved <span class="kbd">${PF.esc(combo)}</span>. Conflicts with browser-reserved combinations still go to the browser itself.</span>`;
        PF.toast(`Shortcut set to ${combo}`, "ok");
      };
      window.addEventListener("keydown", onKey, true);
    }));

    // mic test
    const testBtn = el.querySelector("#micTestBtn");
    testBtn.addEventListener("click", async () => {
      const area = el.querySelector("#meterArea");
      if (PF.Mic.stream) { PF.Mic.stop(); testBtn.innerHTML = `${PF.icon("play")} Test`; area.innerHTML = ""; return; }
      testBtn.innerHTML = `${PF.icon("stop")} Stop`;
      area.innerHTML = `<div class="meter" style="max-width:280px"><div class="meter-fill" id="lvlBar"></div></div><div class="hint" style="margin-top:4px">Speak at your normal volume — the bar should bounce. If nothing moves, check system input settings.</div>`;
      try {
        await PF.Mic.startMeter((v) => { const bar = el.querySelector("#lvlBar"); if (bar) bar.style.width = Math.round(v * 100) + "%"; }, PF.settings.audioDeviceId || undefined);
        PF.toast("Microphone is live — see the level meter", "ok");
        testBtn.innerHTML = `${PF.icon("stop")} Stop`;
      } catch (err) {
        PF.Mic.stop();
        testBtn.innerHTML = `${PF.icon("play")} Test`;
        area.innerHTML = `<div class="callout danger" style="margin-top:8px">${PF.icon("alert")}<div class="c-body"><b>Microphone unavailable:</b> ${PF.esc(err.message)} Allow microphone access for this page in the browser's site settings (usually an icon left of the address bar), then test again.</div></div>`;
      }
    });

    // open a section directly (e.g. from the widget "grant" action)
    if (opts && opts.focus === "audio") {
      el.querySelector("#meterArea")?.scrollIntoView({ behavior: "smooth", block: "center" });
      const head = [...el.querySelectorAll(".card-head h3")].find((h) => h.textContent.includes("Audio"));
      if (head) { const card = head.closest(".card"); card.style.outline = "2px solid var(--accent)"; setTimeout(() => card.style.outline = "", 2200); }
    }
  },
};

/* ================= License page ================= */
PF.pages.license = {
  title: "License",

  async render(el) { this.el = el; await this.refresh(); },

  async refresh() {
    const el = this.el;
    if (!el) return;
    const L = PF.Licensing;
    await L.refreshDevices();  // live mode: real device list from the service
    const lic = L.summary();
    const sub = L.subState();
    const demo = L.demoMode();
    const devices = L.devicesForCurrent();
    const subActive = sub.allowed;

    const lifetimeCard = `
      <div class="card" style="margin-bottom:14px">
        <div class="card-head">${PF.icon("key")}<h3>Lifetime core — AppSumo deal</h3>
          <div class="right">${lic.licensed
            ? `<span class="chip chip-ok"><span class="dot"></span> Tier ${lic.tier} active</span>`
            : `<span class="chip chip-warn"><span class="dot"></span> ${demo ? "Demo mode" : "Not activated"}</span>`}
            ${demo ? '<span class="chip">demo service</span>' : '<span class="chip">live service</span>'}</div></div>
        <div class="card-body">
          ${lic.licensed ? `
          <dl class="kv" style="margin-bottom:12px">
            <dt>Tier</dt><dd>Tier ${lic.tier} — $${lic.price} lifetime</dd>
            <dt>Devices</dt><dd>${lic.devices_used} of ${lic.device_limit} activated</dd>
            <dt>Activated</dt><dd>${PF.fmtDate(Date.parse(lic.activated_at))}</dd>
            <dt>License ID</dt><dd class="mono">${PF.esc(lic.license_id)}</dd>
            <dt>Last verified</dt><dd>${PF.fmtDate(Date.parse(lic.last_verified_at))}</dd>
          </dl>` : `
          <p class="muted" style="margin:0 0 12px;font-size:13px">No lifetime license is activated on this device. ${demo
            ? "Demo mode is on: redemption runs against the built-in simulated service, so you can exercise the full flow offline. Turn it off in Settings → Licensing service to use a real deployment."
            : "Redeem your AppSumo code — it activates against the licensing service and the signed entitlement is verified locally against the pinned key."}</p>
          ${demo ? `<div class="row row-tight" style="margin-bottom:12px">
            ${Object.entries(L.TIERS).map(([code, t]) => `<span class="chip">Tier ${t.tier} · $${t.price} · ${t.device_limit} device${t.device_limit > 1 ? "s" : ""} · <span class="mono">${code}</span></span>`).join("")}
          </div>` : ""}`}
          <div class="ent-list">
            ${L.LIFETIME_ENTITLEMENTS.map((e) => `<li class="on">${PF.icon("check")} ${PF.esc(L.ENTITLEMENT_LABELS[e])}</li>`).join("")}
          </div>
          <div class="row" style="margin-top:14px">
            <input class="input" id="licCode" placeholder="Enter AppSumo code (e.g. SUMO-T2)" style="max-width:280px">
            <button class="btn btn-primary" id="licRedeem">${PF.icon("key")} Redeem</button>
          </div>
          <div id="licMsg" style="margin-top:8px"></div>
        </div>
      </div>`;

    const deviceCard = lic.licensed ? `
      <div class="card" style="margin-bottom:14px">
        <div class="card-head">${PF.icon("monitor")}<h3>Devices (${devices.length}/${lic.device_limit})</h3>
          <div class="right">${demo ? '<button class="btn btn-sm" id="licAddFake">Simulate another device</button>' : ""}</div></div>
        <div class="card-body">
          ${devices.map((d) => `
            <div class="row" style="padding:7px 0;border-top:1px solid var(--border)">
              ${PF.icon("monitor")} <b style="font-size:13px">${PF.esc(d.name)}</b>
              ${d.current ? '<span class="chip chip-ok">this device</span>' : ""}
              <span class="hint">${PF.fmtDate(Date.parse(d.activated_at))}</span>
              <div class="spacer"></div>
              <button class="btn btn-sm ${d.current ? "btn-danger" : ""}" data-dev-del="${PF.esc(d.id)}">${d.current ? "Deactivate (this device)" : "Deactivate"}</button>
            </div>`).join("")}
          <div class="hint" style="margin-top:8px">Deactivating frees a seat you can use on another machine. Deactivating <b>this</b> device returns the app to demo mode here.</div>
        </div>
      </div>` : "";

    const tokenCard = lic.licensed ? `
      <details class="expand">
        <summary>${PF.icon("shield")} Entitlement token (signed, non-expiring) — verify locally</summary>
        <div class="x-body">
          <pre class="log-view" id="tokenJson" style="max-height:180px"></pre>
          <div class="row row-tight" style="margin-top:8px">
            <button class="btn btn-sm" id="tokenVerify">${PF.icon("shield")} Verify signature locally</button>
            <button class="btn btn-sm" id="tokenTamper">Tamper test (flip the tier)</button>
            <span id="tokenMsg" class="hint"></span>
          </div>
          <div class="hint" style="margin-top:6px">${demo
            ? "Demo mode signs with a locally generated Ed25519 demo key — real signatures, but demo tokens never pass production verification (and vice versa)."
            : "Signed by the licensing service's Ed25519 key; verified locally in this browser against the pinned public key — no network call involved."}</div>
        </div>
      </details>` : "";

    // purchase buttons: demo gets its simulated activation; live mode
    // opens Whop's hosted checkout (membership webhook activates access)
    const startButtons = (sub.state === "none" || sub.state === "expired" && demo)
      ? (demo
        ? `<button class="btn btn-primary btn-sm" id="subActivate">${PF.icon("spark")} Start 14-day demo subscription</button>`
        : "")
      : "";

    // purchase plans come from the service catalog (GET /v1/plans):
    // four lifetime one-time tiers + six AI Premium plans. Buying opens
    // Whop's hosted checkout; the verified webhook — never the redirect
    // — activates the entitlement.
    const plans = await L.plans();
    const lifetimePlans = plans.filter((p) => p.kind === "lifetime");
    const aiPlans = plans.filter((p) => p.kind === "ai_premium");
    const pending = demo ? null : L.pendingLifetimeCode();
    const plansCard = (plans.length && !demo) ? `
      <div class="card" style="margin-bottom:14px">
        <div class="card-head">${PF.icon("cart")}<h3>Plans &amp; purchase (Whop)</h3>
          <div class="right"><span class="chip">hosted checkout</span></div></div>
        <div class="card-body">
          <div class="hint" style="margin-bottom:10px">Lifetime tiers are one-time purchases (a license code is issued with your checkout). AI Premium plans are subscriptions — monthly or yearly.</div>
          <dl class="kv" style="margin-bottom:8px">
            <dt>Lifetime</dt><dd class="row row-tight">${lifetimePlans.map((p) => `<button class="btn btn-sm" data-buy-lifetime="${PF.esc(p.key)}">${PF.icon("key")} ${PF.esc(p.name)}</button>`).join(" ")}</dd>
            <dt>AI Premium</dt><dd class="row row-tight">${aiPlans.map((p) => `<button class="btn btn-sm ${p.premium_level === "essential" && p.interval === "monthly" ? "btn-primary" : ""}" data-buy-ai="${PF.esc(p.key)}"${lic.licensed ? "" : " disabled title=\"Activate a license first — lifetime tiers include the core; AI Premium extends it\""}>${PF.icon("spark")} ${PF.esc(p.name)}</button>`).join(" ")}</dd>
          </dl>
          ${pending ? `<div class="callout" style="margin-top:6px">${PF.icon("info")}<div class="c-body">Pending lifetime purchase — code <span class="mono">${PF.esc(pending.code)}</span>. Redeem it below once checkout is complete; it activates the moment Whop confirms payment.</div></div>` : ""}
          <div id="buyMsg" style="margin-top:8px"></div>
        </div>
      </div>` : "";

    const subCard = `
      <div class="card" style="margin-bottom:14px">
        <div class="card-head">${PF.icon("spark")}<h3>AI writing subscription</h3>
          <div class="right"><span class="chip ${subActive ? (sub.state === "active" ? "chip-ok" : "chip-warn") : ""}"><span class="dot"></span> ${sub.state === "active" ? "Active" : sub.state === "grace" ? "Grace period" : sub.state === "cancelled" ? "Cancelled" : sub.state === "expired" ? "Expired" : "None"}</span></div></div>
        <div class="card-body">
          ${sub.state === "grace" ? `<div class="callout warn" style="margin-bottom:10px">${PF.icon("alert")}<div class="c-body">${PF.esc(sub.message)}</div></div>` : ""}
          <p class="muted" style="font-size:12.5px;margin:0 0 10px">${PF.esc(sub.message)}</p>
          <div class="ent-list">
            ${L.SUBSCRIPTION_ENTITLEMENTS.map((e) => `<li class="${subActive ? "on" : "off"}">${PF.icon(subActive ? "check" : "x")} ${PF.esc(L.ENTITLEMENT_LABELS[e])}</li>`).join("")}
          </div>
          <div class="row" style="margin-top:12px">
            ${startButtons}
            ${sub.state !== "none" ? `<button class="btn btn-sm" id="subVerify">Verify with service</button>` : ""}
            ${sub.state === "active" ? `<button class="btn btn-sm" id="subCancel">Cancel subscription</button>` : ""}
            ${demo && sub.state !== "none" && sub.state !== "expired" ? `<button class="btn btn-sm btn-danger" id="subExpire">Simulate expiry now</button>` : ""}
            ${sub.state === "expired" ? `<span class="hint">Expiry never locks your transcripts or core dictation — only the AI actions above pause.</span>` : ""}
          </div>
          <div id="subBuyMsg" style="margin-top:8px"></div>
          <div class="hint" style="margin-top:10px">${demo
            ? "Demo mode activates the subscription locally. Production billing runs through Whop (webhooks driving the licensing service)."
            : "In production, subscribing opens Whop's hosted checkout; the membership webhook activates access here. The checkout redirect alone grants nothing — this app only verifies state and cancels at period end."}</div>
        </div>
      </div>`;

    el.innerHTML = `
      <p class="page-desc">The lifetime deal and the AI subscription are separate. Subscription expiry never disables dictation, cleanup, vocabulary, history or your saved data.</p>
      ${sub.state === "expired" ? `<div class="callout warn" style="margin-bottom:14px">${PF.icon("info")}<div class="c-body"><b>Subscription expired.</b> AI actions are paused. Core dictation keeps working offline — verify it on the Dictation page.</div></div>` : ""}
      ${lifetimeCard}
      ${plansCard}
      ${deviceCard}
      ${tokenCard}
      ${subCard}`;

    // redeem
    const msg = el.querySelector("#licMsg");
    el.querySelector("#licRedeem").addEventListener("click", async () => {
      const code = el.querySelector("#licCode").value;
      const res = await L.redeem(code);
      if (res.ok) { PF.toast(`Tier ${res.token.tier} lifetime activated`, "ok"); this.refresh(); }
      else {
        msg.innerHTML = `<div class="callout danger" style="margin-top:2px">${PF.icon("alert")}
          <div class="c-body"><b>${res.code === "network" ? "Network failure" : res.code === "invalid" ? "Invalid code" : res.code === "redeemed" ? "Already redeemed" : res.code === "device-limit" ? "Device limit reached" : res.code === "already-active" ? "Already active here" : "Error"}:</b> ${PF.esc(res.message)}
          ${res.code === "network" ? '<div class="hint" style="margin-top:4px">A temporary verification failure is distinct from an invalid code — nothing was changed and you can retry.</div>' : ""}</div></div>`;
      }
    });
    el.querySelector("#licCode").addEventListener("keydown", (e) => { if (e.key === "Enter") el.querySelector("#licRedeem").click(); });

    // devices
    const addFake = el.querySelector("#licAddFake");
    if (addFake) addFake.addEventListener("click", async () => {
      const res = await L.simulateSecondDevice();
      if (res.ok) { PF.toast("Simulated device activated", "ok"); }
      else PF.toast(res.message, "danger", 5000);
      this.refresh();
    });
    el.querySelectorAll("[data-dev-del]").forEach((b) => b.addEventListener("click", async () => {
      const dev = devices.find((d) => d.id === b.dataset.devDel);
      const yes = await PF.confirm({
        title: "Deactivate this device?",
        message: dev.current ? "This device returns to demo mode; another machine can then activate with the same code." : `“${dev.name}” loses access. You can re-activate it later with the original code.`,
        confirmLabel: "Deactivate", danger: true,
      });
      if (!yes) return;
      await L.deactivateDevice(b.dataset.devDel);
      PF.toast("Device deactivated", "ok");
      this.refresh();
    }));

    // token
    const tokenJson = el.querySelector("#tokenJson");
    if (tokenJson) {
      const licFull = L.license();
      tokenJson.textContent = JSON.stringify(licFull.token, null, 2);
      const show = (ok, text) => { el.querySelector("#tokenMsg").innerHTML = `<span style="color:${ok ? "var(--ok-strong)" : "var(--danger-strong)"}">${PF.esc(text)}</span>`; };
      const verifier = (tok) => (licFull.mode === "demo" ? L.demoVerifyToken(tok) : L.verifyToken(tok));
      el.querySelector("#tokenVerify").addEventListener("click", async () => {
        const v = await verifier(licFull.token);
        show(v.ok, v.ok ? "Signature valid — verified locally without any network call." : "INVALID: " + v.reason);
      });
      el.querySelector("#tokenTamper").addEventListener("click", async () => {
        const tampered = { ...licFull.token, tier: licFull.token.tier === 4 ? 1 : licFull.token.tier + 1 };
        const v = await verifier(tampered);
        show(v.ok, v.ok ? "PROBLEM: tampered token passed!" : "Tampered token rejected (" + v.reason + ") — exactly as intended.");
      });
    }

    // plan purchases open Whop's hosted checkout; the verified webhook
    // (never the redirect) activates the entitlement
    const buyMsg = el.querySelector("#buyMsg");
    const showBuyResult = (r, kindLabel) => {
      if (r.ok) {
        buyMsg.innerHTML = `<div class="callout" style="margin-top:2px">${PF.icon("info")}<div class="c-body">Opening Whop's secure checkout…${r.license_code ? ` Your license code is <span class="mono">${PF.esc(r.license_code)}</span> — redeem it below once checkout completes.` : ""}<div class="hint" style="margin-top:4px">Payment completes on Whop's page. ${kindLabel} activates here automatically once payment is confirmed — the redirect alone changes nothing.</div></div></div>`;
        window.open(r.purchase_url, "_blank", "noopener");
        this.refresh();
      } else {
        buyMsg.innerHTML = `<div class="callout danger" style="margin-top:2px">${PF.icon("alert")}<div class="c-body"><b>Checkout failed (${PF.esc(r.code)}):</b> ${PF.esc(r.message || "unknown error")}</div></div>`;
      }
    };
    el.querySelectorAll("[data-buy-lifetime]").forEach((b) =>
      b.addEventListener("click", async () => showBuyResult(await L.buyLifetime(b.dataset.buyLifetime), "The license"))
    );
    el.querySelectorAll("[data-buy-ai]").forEach((b) =>
      b.addEventListener("click", async () => showBuyResult(await L.startCheckout(b.dataset.buyAi), "Access"))
    );
    const act = el.querySelector("#subActivate");
    if (act) act.addEventListener("click", async () => {
      const r = await L.activateSubscription();
      if (r.ok) PF.toast(L.demoMode() ? "Demo subscription active for 14 days" : "Subscription activated", "ok");
      else PF.toast(r.message || "Activation failed", "danger", 5000);
      this.refresh();
    });
    const ver = el.querySelector("#subVerify");
    if (ver) ver.addEventListener("click", async () => {
      const r = await L.subscriptionFetch();
      if (r === null) PF.toast("Could not reach the licensing service — cached state kept (grace applies)", "warn", 5000);
      else { PF.toast("Subscription state verified with the service", "ok"); this.refresh(); }
    });
    const can = el.querySelector("#subCancel");
    if (can) can.addEventListener("click", async () => {
      const yes = await PF.confirm({ title: "Cancel subscription?", message: "Access continues until the paid period ends, then AI actions pause. Core features are never affected.", confirmLabel: "Cancel subscription", danger: true });
      if (yes) {
        const r = await L.cancelSubscription();
        if (r.ok) PF.toast("Subscription cancelled — runs to period end", "info");
        else PF.toast(r.message || "Cancellation failed", "danger", 5000);
        this.refresh();
      }
    });
    const exp = el.querySelector("#subExpire");
    if (exp) exp.addEventListener("click", () => { L.simulateExpiry(); PF.toast("Subscription expired (simulated) — core dictation unaffected", "warn"); this.refresh(); });
  },
};
