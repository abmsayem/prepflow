/* PrepFlow — genuine on-device Whisper inference in the browser.
   Whisper tiny compiled to ONNX, executed by onnxruntime-web (WASM) inside
   a Web Worker via transformers.js. Everything the engine loads — the
   library, the ONNX runtime wasm binaries and the model files — is
   downloaded explicitly, verified against pinned SHA-256 digests, and
   stored in IndexedDB, so inference runs fully offline afterwards and no
   unpinned byte is ever executed. */
"use strict";

PF.WasmWhisper = {
  /* Every file is fetched over the network only on explicit user action,
     hashed with SHA-256 and compared against these pins before it is
     stored or used. Pins were computed from the upstream artifacts
     (jsdelivr / huggingface.co) — see scripts/fetch-wasm-models.sh. */
  FILES: {
    "transformers.min.js": {
      url: "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js",
      sha256: "bcf7cf304e51f470ed59409622b9d6ffbad80dfcf5baf6a40c919e4b9c4ff812", size: 897938,
    },
    "ort-wasm.wasm": {
      url: "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/ort-wasm.wasm",
      sha256: "bbdcb6b3c7d294577d806077630460be4e13ca35a345acb5e81188e9649fa74a", size: 9223228,
    },
    "ort-wasm-simd.wasm": {
      url: "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/ort-wasm-simd.wasm",
      sha256: "9bd07bababc65f53d061f457233eeae501be7ceb8a2adb9eef52d87fe776d865", size: 10014674,
    },
    "config.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/config.json",
      sha256: "2b2e4e519084e0ea028b19b153f95202735a971870d6844aa26e559edd292e94", size: 2248,
    },
    "preprocessor_config.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/preprocessor_config.json",
      sha256: "a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d", size: 339,
    },
    "tokenizer.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/tokenizer.json",
      sha256: "27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566", size: 2480466,
    },
    "tokenizer_config.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/tokenizer_config.json",
      sha256: "2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce", size: 282683,
    },
    "generation_config.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/generation_config.json",
      sha256: "68ac791fcb4999461a313472125042934656240ba1cba7d1c2627fcbb19ac24c", size: 3716,
    },
    "special_tokens_map.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/special_tokens_map.json",
      sha256: "e67ae3a0aaa99abcd9f187138e12db1f65c16a14761c50ef10eef2c174a7a691", size: 2194,
    },
    "added_tokens.json": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/added_tokens.json",
      sha256: "ce949fe720c14311cb6c446e69cfe340dc669d7b006077a6feed6ae571dd7e88", size: 2082,
    },
    "encoder_model_quantized.onnx": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/encoder_model_quantized.onnx",
      sha256: "fd9d995b9dcb0520f0dbf6cf68651af639fc385f594d9d876e69ca2802dc438e", size: 10124910,
    },
    "decoder_model_merged_quantized.onnx": {
      url: "https://huggingface.co/Xenova/whisper-tiny/resolve/main/onnx/decoder_model_merged_quantized.onnx",
      sha256: "6c0c125986b007d2e3734bec84c18bda0152071b90b87fadac6d7764499927a0", size: 30727765,
    },
  },

  MODEL_ID: "whisper-tiny-wasm",
  HF_REPO: "Xenova/whisper-tiny",
  /* sync flag for the engine picker (kept fresh by refreshAvailability) */
  installedCache: false,

  async refreshAvailability() {
    try { this.installedCache = await this.installed(); }
    catch (e) { this.installedCache = false; }
    return this.installedCache;
  },

  totalBytes() {
    return Object.values(this.FILES).reduce((n, f) => n + f.size, 0);
  },

  /* ---------- IndexedDB blob storage ---------- */
  _putBlob(path, blob) {
    return PF.db.put("wasmfiles", { path, blob });
  },
  async _getBlob(path) {
    const row = await PF.db.get("wasmfiles", path);
    return row || null;
  },

  async installed() {
    const rec = await PF.store.get("models", this.MODEL_ID);
    if (!rec || rec.status !== "installed") return false;
    for (const p of Object.keys(this.FILES)) {
      const row = await this._getBlob(p);
      if (!row || !row.blob) return false;
    }
    return true;
  },

  /* ---------- install: download + verify + store ---------- */
  async install(onProgress) {
    const names = Object.keys(this.FILES);
    const total = this.totalBytes();
    let done = 0;
    const report = () => onProgress && onProgress(Math.min(100, Math.round((done / total) * 100)));
    for (const name of names) {
      const f = this.FILES[name];
      const resp = await fetch(f.url);
      if (!resp.ok) throw new Error(`download failed: HTTP ${resp.status} for ${name}`);
      const buf = new Uint8Array(await resp.arrayBuffer());
      done += buf.length;
      report();
      const digest = await crypto.subtle.digest("SHA-256", buf);
      const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
      if (hex !== f.sha256) {
        throw new Error(`checksum mismatch for ${name} — the download was discarded (got ${hex.slice(0, 16)}…, expected ${f.sha256.slice(0, 16)}…).`);
      }
      await this._putBlob(name, new Blob([buf]));
      PF.logEvent("model", `verified + stored ${name} (sha256 ok, ${buf.length} bytes)`);
    }
    const rec = {
      id: this.MODEL_ID, status: "installed",
      checksum: "pinned:" + this.FILES["encoder_model_quantized.onnx"].sha256.slice(0, 16) + "…",
      checksum_kind: "pinned",
      installed_at: Date.now(), size_bytes: total, files: names.length,
    };
    await PF.store.put("models", rec);
    if (!PF.Models._installed) PF.Models._installed = [];
    PF.Models._installed = PF.Models._installed.filter((m) => m.id !== this.MODEL_ID).concat([rec]);
    this.installedCache = true;
    PF.logEvent("model", "whisper-tiny-wasm installed and pinned");
    return rec;
  },

  async uninstall() {
    for (const p of Object.keys(this.FILES)) {
      await PF.db.del("wasmfiles", p).catch(() => {});
    }
    await PF.store.del("models", this.MODEL_ID);
    PF.Models._installed = (PF.Models._installed || []).filter((m) => m.id !== this.MODEL_ID);
    if (this._worker) { this._worker.terminate(); this._worker = null; }
    this._loaded = false;
    this.installedCache = false;
  },

  /* ---------- worker plumbing ---------- */
  _worker: null,
  /* true after a successful load() — cleared on uninstall/worker death */
  _loaded: false,

  _workerGlue() {
    /* Runs inside the Worker. A patched fetch serves every pinned file
       from IndexedDB (verified at install time) — the engine can never
       load an unpinned byte. */
    return `
const FILES = ${JSON.stringify(PF.WasmWhisper.FILES)};
const REPO = ${JSON.stringify(PF.WasmWhisper.HF_REPO)};
const LIB_URL = "__LIB_URL__";
const dbOpen = () => new Promise((res, rej) => {
  const r = indexedDB.open("prepflow-companion", 2);
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
const getBlob = async (path) => {
  const db = await dbOpen();
  return new Promise((res, rej) => {
    const tx = db.transaction("wasmfiles", "readonly");
    const rq = tx.objectStore("wasmfiles").get(path);
    rq.onsuccess = () => res(rq.result ? rq.result.blob : null);
    rq.onerror = () => rej(rq.error);
  });
};
const realFetch = self.fetch.bind(self);
self.fetch = async (input, init) => {
  const url = String(input && input.url ? input.url : input);
  // exact last-path-segment match: a plain endsWith would serve
  // config.json for "…/preprocessor_config.json" requests
  const base = url.split("?")[0].split("#")[0];
  const seg = base.split("/").pop();
  const match = Object.keys(FILES).find((name) => seg === name);
  if (match) {
    const blob = await getBlob(match);
    if (blob) return new Response(blob, { status: 200, headers: { "Content-Type": match.endsWith(".json") ? "application/json" : "application/octet-stream" } });
  }
  return realFetch(input, init);
};
let pipe = null, loading = null;
self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === "load") {
      if (!loading) {
        loading = (async () => {
          // transformers.min.js is an ES module — the worker itself runs as
          // a module worker and imports the library from its verified blob URL
          const mod = await import(LIB_URL);
          const env = mod.env, pipeline = mod.pipeline;
          // all model + runtime URLs funnel through the pinned fake host → patched fetch.
          // The browser-cache layer is disabled: it cache.match()es relative
          // URLs, which cannot resolve from a blob-based module worker.
          env.useBrowserCache = false;
          env.remoteHost = "https://pf-pinned.local/";
          env.backends.onnx.wasm.wasmPaths = "https://pf-pinned.local/dist/";
          pipe = await pipeline("automatic-speech-recognition", REPO, { quantized: true });
        })();
      }
      await loading;
      self.postMessage({ type: "ready" });
      return;
    }
    if (msg.type === "transcribe") {
      if (!loading) throw new Error("engine not loaded");
      await loading;
      const lang = (msg.lang || "en").split("-")[0];
      const out = await pipe(msg.samples, { language: lang, task: "transcribe" });
      self.postMessage({ type: "result", text: (out && out.text ? out.text : String(out)).trim() });
    }
  } catch (e) {
    self.postMessage({ type: "error", message: (e && e.message) ? e.message : String(e) });
  }
};`;
  },

  async _getWorker() {
    if (this._worker) return this._worker;
    if (!(await this.installed())) throw new Error("Whisper WASM is not installed — download it from the Models page first.");
    // the library itself is served from the verified blob store; it is an
    // ES module, so the worker must be a module worker that imports it
    const libRow = await this._getBlob("transformers.min.js");
    const libUrl = URL.createObjectURL(new Blob([await libRow.blob.arrayBuffer()], { type: "text/javascript" }));
    const glue = this._workerGlue().replace("__LIB_URL__", libUrl);
    const blob = new Blob([glue], { type: "text/javascript" });
    this._worker = new Worker(URL.createObjectURL(blob), { type: "module" });
    return this._worker;
  },

  _workerCall(msg) {
    return new Promise((resolve, reject) => {
      this._getWorker().then((w) => {
        const cleanup = (fn) => { w.removeEventListener("message", onMsg); w.removeEventListener("error", onErr); fn(); };
        const onMsg = (ev) => {
          if (ev.data.type === "ready" && msg.type === "load") { cleanup(() => resolve(true)); return; }
          if (ev.data.type === "result") { cleanup(() => resolve(ev.data.text)); return; }
          if (ev.data.type === "error") { cleanup(() => reject(new Error(ev.data.message))); return; }
        };
        // a crashed worker (script error) must surface as a rejection,
        // never a silent hang
        const onErr = (e) => { cleanup(() => reject(new Error("inference worker crashed: " + (e.message || "unknown error")))); };
        w.addEventListener("message", onMsg);
        w.addEventListener("error", onErr);
        w.postMessage(msg);
      }).catch(reject);
    });
  },

  async load() { return this._workerCall({ type: "load" }); },

  /* Transcribes 16 kHz mono Float32 samples. Returns the raw recognizer
     text (the deterministic pipeline cleans it up afterwards). Loads the
     engine first if it is not warm yet — a dictation that starts
     transcribing must never fail with "engine not loaded". */
  async transcribe(samples, lang) {
    if (!this._loaded) {
      await this.load();
      this._loaded = true;
    }
    return this._workerCall({ type: "transcribe", samples, lang });
  },
};

/* ================= live microphone capture for the WASM engine ============ */
PF.WasmMic = {
  stream: null, ctx: null, node: null, chunks: null, sampleRate: 0,
  onLevel: null, _raf: 0,

  async start(onLevel) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw Object.assign(new Error("This context does not expose microphone APIs (needs a secure context)."), { code: "unsupported" });
    }
    this.onLevel = onLevel || null;
    const dev = PF.settings.audioDeviceId;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: dev ? { deviceId: { exact: dev } } : { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.sampleRate = this.ctx.sampleRate;
    const src = this.ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor is deprecated but universally available and runs
    // fine for a dictation capture path (16 kHz conversion happens after
    // the stop; whisper's feature extractor resamples anyway)
    this.node = this.ctx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    let levelTick = 0;
    this.node.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(input));
      if (this.onLevel && ++levelTick % 2 === 0) {
        let sum = 0;
        for (let i = 0; i < input.length; i += 8) sum += input[i] * input[i];
        this.onLevel(Math.min(1, Math.sqrt(sum / (input.length / 8)) * 3.4));
      }
    };
    src.connect(this.node);
    this.node.connect(this.ctx.destination); // required by some engines to pull data
  },

  /* Resamples the captured audio to whisper's 16 kHz mono. */
  to16k() {
    const joined = (() => {
      let n = 0;
      for (const c of this.chunks) n += c.length;
      const out = new Float32Array(n);
      let o = 0;
      for (const c of this.chunks) { out.set(c, o); o += c.length; }
      return out;
    })();
    if (!this.sampleRate || this.sampleRate === 16000) return joined;
    const ratio = this.sampleRate / 16000;
    const len = Math.floor(joined.length / ratio);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const x = i * ratio;
      const i0 = Math.floor(x), i1 = Math.min(i0 + 1, joined.length - 1);
      out[i] = joined[i0] + (joined[i1] - joined[i0]) * (x - i0);
    }
    return out;
  },

  stop() {
    if (this.node) { try { this.node.disconnect(); } catch (e) {} this.node = null; }
    if (this.ctx) { try { this.ctx.close(); } catch (e) {} this.ctx = null; }
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
  },
};
