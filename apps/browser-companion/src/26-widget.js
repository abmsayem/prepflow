/* PrepFlow — floating recording widget (UX-001..008), simulated target app
   with safe insertion (INS-001..005), and the dictation session controller. */
"use strict";

/* ================= Widget ================= */
PF.Widget = {
  el: null,
  _timer: null,
  _expanded: false,
  _dragInfo: null,

  STATES: {
    idle: { title: "Ready", icon: "mic" },
    recording: { title: "Recording", icon: "mic" },
    processing: { title: "Transcribing…", icon: "bolt" },
    refining: { title: "Refining…", icon: "spark" },
    inserting: { title: "Inserting…", icon: "target" },
    success: { title: "Done", icon: "check" },
    error: { title: "Error", icon: "alert" },
    cancelled: { title: "Cancelled", icon: "x" },
    permission: { title: "Microphone needed", icon: "mic-off" },
  },

  init() {
    this.el = PF.$("#widget");
    this._expanded = !!PF.settings.widgetExpanded;
    this.el.addEventListener("pointerdown", (e) => this._onPointerDown(e));
    window.addEventListener("resize", () => this._clamp());
    this.restorePosition();
  },

  setState(state, opts) {
    opts = opts || {};
    const meta = this.STATES[state] || this.STATES.idle;
    this.el.dataset.state = state;
    this.el.classList.remove("w-hidden");
    PF.$(".w-knob")?.classList.add("w-hidden");
    const parts = [];
    parts.push(`<div class="w-dot"></div>`);
    parts.push(`<div class="w-body">
        <div class="w-title">${PF.esc(meta.title)}</div>
        <div class="w-sub" data-sub>${PF.esc(opts.sub || this._defaultSub(state))}</div>
      </div>`);
    if (this._expanded && state === "idle") {
      parts.push(`<div class="w-body" style="min-width:120px">
        <div class="w-sub">${PF.icon(PF.Engines.get(PF.settings.engine)?.icon || "mic")} ${PF.esc(PF.Engines.get(PF.settings.engine)?.name || "")}</div>
      </div>`);
    }
    const acts = [];
    if (state === "idle") {
      acts.push(`<button class="w-btn" data-act="start" title="Start dictation">${PF.icon("mic")}</button>`);
      acts.push(`<button class="w-btn" data-act="expand" title="${this._expanded ? "Collapse" : "Expand"}">${PF.icon(this._expanded ? "x" : "text")}</button>`);
    }
    if (state === "recording") {
      acts.push(`<button class="w-btn rec" data-act="stop" title="Stop and process">${PF.icon("stop")}</button>`);
      acts.push(`<button class="w-btn" data-act="cancel" title="Cancel (Esc)">${PF.icon("x")}</button>`);
    }
    if (state === "permission") acts.push(`<button class="w-btn" data-act="grant" title="Grant microphone access">${PF.icon("mic")}</button>`);
    if (state === "success" && opts.lastResult) acts.push(`<button class="w-btn" data-act="copy" title="Copy last result">${PF.icon("copy")}</button>`);
    if (state === "error" || state === "cancelled") acts.push(`<button class="w-btn" data-act="dismiss" title="Dismiss">${PF.icon("x")}</button>`);
    parts.push(`<div class="w-actions">${acts.join("")}</div>`);
    this.el.innerHTML = parts.join("");

    this.el.querySelectorAll("[data-act]").forEach((b) => {
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        this._action(b.dataset.act);
      });
    });

    if (state === "recording") this._startTimer(opts.startedAt);
    else this._stopTimer();

    if (state === "success" || state === "cancelled") {
      clearTimeout(this._backT);
      this._backT = setTimeout(() => {
        if (this.el.dataset.state === "success" || this.el.dataset.state === "cancelled") this.setState("idle");
      }, 2000);
    }
    if (opts && opts.sticky) clearTimeout(this._backT);
  },

  _defaultSub(state) {
    const combo = PF.settings.shortcuts.dictate;
    switch (state) {
      case "idle": return `${combo} or click the mic`;
      case "processing": return "local pipeline";
      case "refining": return "simulated AI provider";
      case "inserting": return "into Notes (simulated)";
      case "cancelled": return "nothing was inserted";
      case "permission": return "click to grant access";
      default: return "";
    }
  },

  _action(act) {
    if (act === "start") PF.Dictation.start();
    else if (act === "stop") PF.Dictation.stop();
    else if (act === "cancel") PF.Dictation.cancel();
    else if (act === "grant") PF.router.go("settings", { focus: "audio" });
    else if (act === "copy") PF.copyText(this._lastResult || "").then((ok) => PF.toast(ok ? "Copied to clipboard" : "Copy failed — select the text manually", ok ? "ok" : "warn"));
    else if (act === "dismiss") this.setState("idle");
    else if (act === "expand") {
      this._expanded = !this._expanded;
      PF.setSetting("widgetExpanded", this._expanded);
      this.setState(this.el.dataset.state);
    }
  },

  notifyResult(text) { this._lastResult = text; },

  _startTimer(startedAt) {
    this._stopTimer();
    const sub = this.el.querySelector("[data-sub]");
    if (!sub) return;
    const t0 = startedAt || Date.now();
    const upd = () => { const s = this.el.querySelector("[data-sub]"); if (s) s.textContent = PF.fmtDuration(Date.now() - t0) + " · " + (PF.Engines.get(PF.Dictation.session?.engineId)?.name || ""); };
    upd();
    this._timer = setInterval(upd, 500);
  },
  _stopTimer() { if (this._timer) { clearInterval(this._timer); this._timer = null; } },

  /* ---------- drag & position ---------- */
  _onPointerDown(e) {
    if (e.target.closest("[data-act]")) return; // buttons are not drag handles
    const rect = this.el.getBoundingClientRect();
    this._dragInfo = { sx: e.clientX, sy: e.clientY, x: rect.left, y: rect.top, moved: false };
    this.el.setPointerCapture && (() => { try { this.el.setPointerCapture(e.pointerId); } catch (err) {} })();
    const move = (ev) => {
      if (!this._dragInfo) return;
      const dx = ev.clientX - this._dragInfo.sx, dy = ev.clientY - this._dragInfo.sy;
      if (Math.abs(dx) + Math.abs(dy) > 6) {
        this._dragInfo.moved = true;
        this.el.classList.add("dragging");
        this._apply(this._dragInfo.x + dx, this._dragInfo.y + dy);
      }
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      this.el.classList.remove("dragging");
      if (!this._dragInfo) return;
      const moved = this._dragInfo.moved;
      this._dragInfo = null;
      if (moved) {
        const r = this.el.getBoundingClientRect();
        PF.setSetting("widgetPos", { x: r.left, y: r.top });
      } else if (this.el.dataset.state === "idle") {
        // a plain click on the idle widget opens the dictation page
        if (PF.router.current !== "dictation") PF.router.go("dictation");
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  },

  _apply(x, y) {
    const w = this.el.offsetWidth || 200, h = this.el.offsetHeight || 40;
    const nx = Math.max(4, Math.min(window.innerWidth - w - 4, x));
    const ny = Math.max(4, Math.min(window.innerHeight - h - 4, y));
    this.el.style.left = nx + "px";
    this.el.style.top = ny + "px";
    this.el.style.right = "auto";
    this.el.style.bottom = "auto";
  },
  _clamp() { const r = this.el.getBoundingClientRect(); this._apply(r.left, r.top); },

  restorePosition() {
    const p = PF.settings.widgetPos;
    if (p && typeof p.x === "number") this._apply(p.x, p.y);
    else { this._apply(window.innerWidth - 300, 18); }
  },
  resetPosition() {
    PF.setSetting("widgetPos", null);
    this.restorePosition();
  },
};

/* ================= Simulated target app (safe-insertion demo) ================= */
PF.Notepad = {
  el: null,
  area: null,
  focused: false,
  wasRecentlyFocused: false, // last editable target before any PrepFlow control

  init() {
    this.el = PF.$("#notepad");
    this.render();
    if (PF.settings.notepadVisible) this.show(); else this.hide();
    // the notepad stays the intended target until focus moves to another editor
    document.addEventListener("focusin", (e) => {
      const t = e.target;
      const editable = t && t !== this.area && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (editable) this.wasRecentlyFocused = false;
    });
  },

  render() {
    this.el.innerHTML = `
      <div class="np-head">
        ${PF.icon("snippet")}
        <div>
          <div class="np-title">Notes <span class="dim">— simulated target app</span></div>
          <div class="np-sub">a safe-insertion sandbox</div>
        </div>
        <span class="np-focus-chip" data-focuschip><span class="dot" style="width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block"></span> not focused</span>
        <button class="btn btn-ghost btn-sm btn-icon np-x" data-act="toggle" title="Hide notepad">${PF.icon("x")}</button>
      </div>
      <textarea data-area placeholder="Click here to focus this app, then press ${PF.esc(PF.settings.shortcuts.dictate)} and speak. Dictated text is inserted only while this app keeps focus."></textarea>
      <div class="np-foot">
        <span data-nphint>Snippet triggers expand as you type</span>
        <span class="spacer"></span>
        <span data-count>0</span>
      </div>`;
    this.area = this.el.querySelector("[data-area]");
    this.area.addEventListener("focus", () => { this.wasRecentlyFocused = true; this._setFocused(true); });
    this.area.addEventListener("blur", () => {
      this.lastCaret = this.area.selectionStart != null ? this.area.selectionStart : this.area.value.length;
      this._setFocused(false);
    });
    this.area.addEventListener("input", () => {
      this.el.querySelector("[data-count]").textContent = PF.wordCount(this.area.value) + " words";
      this._expandSnippet();
    });
    this.el.querySelector('[data-act="toggle"]').addEventListener("click", () => this.hide());
  },

  _setFocused(f) {
    this.focused = f;
    this.el.classList.toggle("focused", f);
    const chip = this.el.querySelector("[data-focuschip]");
    if (chip) chip.innerHTML = `<span style="width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block"></span> ${f ? "focused — safe to insert" : "not focused"}`;
  },

  isFocused() { return this.focused; },

  insertAtCursor(text) {
    const a = this.area;
    if (!this.focused) {
      // INS-004: never paste into an unrelated field. If focus merely moved to
      // PrepFlow's own controls (or nothing editable), restore the intended target.
      const el = document.activeElement;
      const editable = el && el !== a && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      if (editable) return false;
      a.focus();
      if (this.lastCaret != null) a.setSelectionRange(this.lastCaret, this.lastCaret);
    }
    const s = a.selectionStart, e = a.selectionEnd;
    const before = a.value.slice(0, s), after = a.value.slice(e);
    const glue = before && !/\s$/.test(before) ? " " : "";
    a.value = before + glue + text + after;
    const pos = (before + glue + text).length;
    a.setSelectionRange(pos, pos);
    a.focus();
    this.el.querySelector("[data-count]").textContent = PF.wordCount(a.value) + " words";
    return true;
  },

  async _expandSnippet() {
    const v = this.area.value;
    const upTo = v.slice(0, this.area.selectionStart);
    const m = /([A-Za-z0-9_]+)\s?$/.exec(upTo);
    if (!m) return;
    const trigger = m[1].toLowerCase();
    const snippets = await PF.store.all("snippets");
    const hit = snippets.find((s) => (s.trigger || "").toLowerCase() === trigger);
    if (hit) {
      const start = upTo.length - m[0].length;
      this.area.value = v.slice(0, start) + hit.content + v.slice(this.area.selectionStart);
      const pos = (v.slice(0, start) + hit.content).length;
      this.area.setSelectionRange(pos, pos);
      PF.toast(`Snippet "${hit.name}" inserted`, "ok");
    }
  },

  show() { this.el.classList.remove("hidden"); },
  hide() { this.el.classList.add("hidden"); PF.setSetting("notepadVisible", false); },
};

/* ================= Dictation session controller (§5.2) ================= */
PF.Dictation = {
  session: null, // { status, engineId, startedAt, targetFocusedAtStart, rawText, result, savedId }

  isActive() { return !!this.session && ["recording", "processing", "refining"].includes(this.session.status); },

  start() {
    if (this.session && this.session.status === "recording") { this.stop(); return; }
    if (this.session && this.session.status === "processing") return;
    const engine = PF.Engines.get(PF.settings.engine) || PF.Engines.get("sim");
    if (!engine.available()) {
      PF.toast(engine.unsupportedNote || "Engine unavailable", "warn");
      return;
    }
    this.session = {
      status: "recording",
      engineId: engine.id,
      startedAt: Date.now(),
      targetFocusedAtStart: PF.Notepad.isFocused() || PF.Notepad.wasRecentlyFocused === true,
      rawText: "",
    };
    PF.logEvent("dictation", "start (" + engine.id + ")");
    PF.Widget.setState("recording", { startedAt: this.session.startedAt, sub: "00:00 · " + engine.name });

    if (engine.id === "webspeech") {
      PF.WebSpeech.start({
        lang: PF.settings.language,
        onPartial: (t) => {
          if (this.session) this.session.rawText = t;
          if (PF.router.current === "dictation") this._updateLive(t);
        },
        onDone: (t) => this._finishRecording(t),
        onError: (err) => this._failRecording(err),
      });
    } else if (engine.id === "wasm") {
      PF.WasmMic.start((lvl) => {
        if (PF.router.current === "dictation") {
          const bar = PF.$("#wasmLevel");
          if (bar) bar.style.width = Math.round(lvl * 100) + "%";
        }
      }).catch((err) => this._failRecording(err));
      // warm the inference engine while the user speaks, so stop→transcribe
      // does not pay the model-load latency (failures resurface at transcribe)
      PF.WasmWhisper.load().then(() => { PF.WasmWhisper._loaded = true; }).catch(() => {});
    } else if (engine.id === "sim" && PF.router.current !== "dictation") {
      PF.router.go("dictation"); // the simulated engine needs the typing panel
    }
    if (PF.router.current === "dictation") PF.pages.dictation.refresh();
  },

  setSimText(text) { if (this.session && this.session.status === "recording") this.session.rawText = text; },

  _updateLive(text) {
    const el = PF.$("#liveText");
    if (el) el.textContent = text || "…listening";
  },

  stop() {
    if (!this.session || this.session.status !== "recording") return;
    if (this.session.engineId === "webspeech") { PF.WebSpeech.stop(); } // onDone continues the flow
    else if (this.session.engineId === "wasm") this._stopWasm();
    else this._finishRecording(this.session.rawText);
  },

  async _stopWasm() {
    const session = this.session;
    if (!session) return;
    try {
      const samples = PF.WasmMic.to16k();
      PF.WasmMic.stop();
      session.status = "processing";
      PF.Widget.setState("processing", { sub: "transcribing locally (WASM)" });
      if (PF.router.current === "dictation") PF.pages.dictation.refresh();
      let text = "";
      try {
        text = await PF.WasmWhisper.transcribe(samples, PF.settings.language);
      } catch (e) {
        PF.logEvent("error", "wasm transcribe: " + e.message);
        PF.toast("On-device transcription failed: " + e.message, "danger", 6000);
      }
      this._finishRecording(text);
    } catch (e) {
      PF.WasmMic.stop();
      this._failRecording({ code: "wasm", message: e.message });
    }
  },

  cancel() {
    if (!this.session) return;
    if (this.session.engineId === "wasm") PF.WasmMic.stop();
    if (this.session.engineId === "webspeech") PF.WebSpeech.cancel();
    PF.logEvent("dictation", "cancelled");
    this.session = null;
    PF.Widget.setState("cancelled");
    if (PF.router.current === "dictation") PF.pages.dictation.refresh();
  },

  _failRecording(err) {
    PF.logEvent("error", "dictation: " + err.message);
    this.session = null;
    if (err.code === "permission") PF.Widget.setState("permission", { sticky: true });
    else PF.Widget.setState("error", { sub: err.message.slice(0, 60) });
    if (PF.router.current === "dictation") PF.pages.dictation.refresh();
    PF.toast(err.message, "danger", 5000);
  },

  async _finishRecording(raw) {
    const session = this.session;
    if (!session) return;
    session.rawText = String(raw || session.rawText || "");
    session.status = "processing";
    PF.Widget.setState("processing");
    if (PF.router.current === "dictation") PF.pages.dictation.refresh();

    // ASR-004: handle empty / very short recordings
    if (!session.rawText.trim()) {
      session.status = "result";
      session.result = { original: "", final: "", steps: [], empty: true };
      PF.Widget.setState("error", { sub: "nothing was said" });
      if (PF.router.current === "dictation") PF.pages.dictation.refresh();
      return;
    }
    await PF.sleep(550); // simulated local inference latency
    session.durationMs = Date.now() - session.startedAt;
    session.result = await PF.Pipeline.run(session.rawText);
    session.status = "result";
    PF.logEvent("dictation", "transcribed (" + PF.wordCount(session.result.final) + " words)");

    // history save (HIS-001, retention honored)
    session.savedId = null;
    if (PF.settings.historyEnabled) session.savedId = await this.saveHistory(session);

    // safe insertion (INS-001..004)
    if (PF.settings.autoInsert) {
      if (session.targetFocusedAtStart) {
        PF.Widget.setState("inserting");
        await PF.sleep(250);
        const inserted = PF.Notepad.insertAtCursor(session.result.final);
        if (inserted) {
          PF.Widget.notifyResult(session.result.final);
          PF.Widget.setState("success", { sub: "inserted into Notes" });
        } else {
          // an unrelated field holds focus — present for review instead
          PF.Widget.notifyResult(session.result.final);
          PF.Widget.setState("success", { sub: "kept for review — target unavailable" });
          PF.toast("Another field had focus, so nothing was pasted. Review and copy from the Dictation page.", "warn", 4500);
        }
      } else {
        PF.Widget.notifyResult(session.result.final);
        PF.Widget.setState("success", { sub: "kept for review — target not focused", sticky: false });
        PF.toast("The target app was not focused when dictation started, so nothing was pasted. Review and copy from the Dictation page.", "warn", 4500);
      }
    } else {
      PF.Widget.notifyResult(session.result.final);
      PF.Widget.setState("success", { sub: "ready to copy" });
    }
    if (PF.router.current === "dictation") PF.pages.dictation.refresh();
    else if (PF.router.current === "dashboard") PF.pages.dashboard.refresh();
  },

  async saveHistory(session) {
    const now = Date.now();
    const rec = {
      original_text: session.result.original,
      cleaned_text: session.result.final,
      refined_text: null,
      language: PF.settings.language,
      model_id: PF.Models.activeId(),
      engine_id: session.engineId,
      duration_ms: now - session.startedAt,
      word_count: PF.wordCount(session.result.final),
      created_at: now,
      updated_at: now,
    };
    const id = await PF.store.put("transcriptions", rec);
    return id;
  },

  async rerun(overrides) {
    const s = this.session;
    if (!s || s.status !== "result" || !s.result) return;
    s.result = await PF.Pipeline.run(s.rawText, overrides);
    if (s.savedId != null && PF.settings.historyEnabled) {
      // update the saved record's cleaned text
      const rec = await PF.store.get("transcriptions", s.savedId).catch(() => null);
      if (rec) {
        rec.cleaned_text = s.result.final;
        rec.word_count = PF.wordCount(s.result.final);
        rec.updated_at = Date.now();
        await PF.store.put("transcriptions", rec);
      }
    }
    PF.pages.dictation.refresh();
  },

  discard() {
    this.session = null;
    PF.pages.dictation.refresh();
  },
};
