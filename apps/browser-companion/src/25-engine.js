/* PrepFlow — ASR engine abstraction (ASR-001..005).
   Every engine sits behind the same interface so alternatives (whisper.cpp
   WASM in production) can be integrated without rewriting the app. */
"use strict";

PF.Engines = {
  registry: {
    sim: {
      id: "sim", name: "Simulated engine (demo)", icon: "keyboard", kind: "simulated",
      desc: "Type or paste text as if it were the raw recognizer output. Ideal for demos, QA and testing the cleanup pipeline without a microphone.",
      privacy: "On-device (typed input; nothing recorded)",
      available: () => true,
    },
    webspeech: {
      id: "webspeech", name: "Browser speech service", icon: "mic", kind: "live",
      desc: "Live dictation using the browser's built-in speech recognition, where the browser exposes it.",
      privacy: "Vendor service — depending on your browser this streams audio to the vendor's speech service (e.g. Google, Apple) under the browser's own terms. Disclosed, not claimed as offline.",
      available: () => !!(window.SpeechRecognition || window.webkitSpeechRecognition),
      unsupportedNote: "This browser does not expose the Web Speech API. Chrome and Edge support it; Firefox does not. Use the simulated engine here, or the production desktop app for true on-device recognition.",
    },
    wasm: {
      id: "wasm", name: "Whisper WASM (on-device)", icon: "cpu", kind: "local",
      desc: "True on-device inference: Whisper tiny (ONNX, quantized) running on onnxruntime-web in a Web Worker. Download it once from the Models page (~64 MB, checksum-pinned); after that it works fully offline.",
      privacy: "On-device — audio never leaves the browser; inference runs locally in a Worker",
      available: () => (typeof PF.WasmWhisper !== "undefined") && PF.WasmWhisper.installedCache === true,
      unsupportedNote: "Not downloaded yet. Open Models → Whisper tiny (WASM) and install it (≈ 64 MB, SHA-256 verified, then cached offline).",
    },
  },
  get(id) { return this.registry[id]; },
  list() { return Object.values(this.registry); },
};

PF.LANGUAGES = [
  ["en-US", "English (US)"], ["en-GB", "English (UK)"], ["es-ES", "Español"],
  ["fr-FR", "Français"], ["de-DE", "Deutsch"], ["it-IT", "Italiano"],
  ["pt-BR", "Português (BR)"], ["nl-NL", "Nederlands"], ["ja-JP", "日本語"],
  ["ko-KR", "한국어"], ["zh-CN", "中文（普通话）"],
];

/* ---------- Web Speech API adapter ---------- */
PF.WebSpeech = {
  rec: null,
  supported() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); },

  start({ lang, onPartial, onDone, onError }) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { onError({ code: "unsupported", message: "Web Speech API not available in this browser." }); return; }
    this._done = false;
    this.rec = new SR();
    this.rec.continuous = true;
    this.rec.interimResults = true;
    this.rec.lang = lang || PF.settings.language || "en-US";
    let finalText = "";

    this.rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += (finalText ? " " : "") + r[0].transcript.trim();
        else interim += r[0].transcript;
      }
      onPartial((finalText + (interim ? " " + interim : "")).trim());
    };
    this.rec.onerror = (e) => {
      const map = {
        "not-allowed": { code: "permission", message: "Microphone permission was denied. Allow microphone access for this page in your browser's site settings, then try again." },
        "service-not-allowed": { code: "permission", message: "The speech service was blocked by your browser settings." },
        "audio-capture": { code: "no-mic", message: "No microphone was found. Connect an input device and try again." },
        "network": { code: "network", message: "The browser's speech service could not be reached (network error)." },
        "no-speech": { code: "no-speech", message: "No speech was detected." },
      };
      const err = map[e.error] || { code: "unknown", message: "Speech recognition error: " + e.error };
      if (err.code === "no-speech") { this._noSpeech = true; return; } // onend still fires
      if (err.code === "aborted") return;
      if (onError) onError(err);
    };
    this.rec.onend = () => {
      if (this._done) return;
      this._done = true;
      onDone(finalText.trim() || "");
    };
    try { this.rec.start(); }
    catch (e) { onError({ code: "start-failed", message: "Could not start recognition: " + e.message }); }
  },
  stop() { if (this.rec) try { this.rec.stop(); } catch (e) {} },
  cancel() {
    if (this.rec) {
      this._done = true; // suppress onDone for aborted sessions
      try { this.rec.abort(); } catch (e) {}
    }
  },
};

/* ---------- microphone level meter & device list (AUD-002/003) ---------- */
PF.Mic = {
  stream: null, ctx: null, analyser: null, raf: 0,

  async list() {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
      const devs = await navigator.mediaDevices.enumerateDevices();
      return devs.filter((d) => d.kind === "audioinput");
    } catch (e) { return []; }
  },

  async startMeter(onLevel, deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw Object.assign(new Error("This context does not expose microphone APIs (needs a secure context)."), { code: "unsupported" });
    }
    const constraints = { audio: deviceId ? { deviceId: { exact: deviceId } } : true };
    this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    src.connect(this.analyser);
    const buf = new Uint8Array(this.analyser.frequencyBinCount);
    const tick = () => {
      if (!this.analyser) return;
      this.analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const d = (buf[i] - 128) / 128; sum += d * d; }
      const rms = Math.sqrt(sum / buf.length);
      onLevel(Math.min(1, rms * 3.4));
      this.raf = requestAnimationFrame(tick);
    };
    tick();
  },

  stop() {
    cancelAnimationFrame(this.raf);
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
    if (this.ctx) { try { this.ctx.close(); } catch (e) {} this.ctx = null; }
    this.analyser = null;
  },
};
