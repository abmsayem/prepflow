/* Backend adapter. One API surface for the UI:
   - Under Tauri: real Rust commands (SQLite, whisper, licensing).
   - In a plain browser: the same API over localStorage so the UI can be
     developed and demoed without the desktop shell (PRD §6.11 — the
     browser experience stays useful on its own). */
"use strict";

const Backend = (() => {
  // Tauri injects window.__TAURI__ only when withGlobalTauri is enabled in
  // tauri.conf.json; the internals object is the IPC fallback.
  const hasTauri = typeof window.__TAURI__ !== "undefined" ||
    typeof window.__TAURI_INTERNALS__ !== "undefined";
  const mode = hasTauri ? "tauri" : "mock";

  async function invoke(cmd, args) {
    const api = window.__TAURI__ || window.__TAURI_INTERNALS__;
    const core = api.core || api;
    return core.invoke(cmd, args || {});
  }

  /* --------------------------- mock implementation ---------------------- */

  const mock = {
    async app_info() {
      return { name: "PrepFlow", version: "1.0.0-mock", features: { local_asr: false, audio: false, insertion: false, network: false, demo_licensing: true } };
    },
    async audio_devices() { return ["Default microphone"]; },
    async models_verify(a) {
      // mirrors the Rust manager: re-derive the digest of the recorded
      // install and compare; a missing or tampered record fails
      const rec = (await PF.store.all("models")).find((x) => x.id === a.modelId);
      if (!rec) return false;
      const digest = await (window.crypto && crypto.subtle
        ? crypto.subtle.digest("SHA-256", new TextEncoder().encode("pf-mock:" + a.modelId))
            .then((b) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join(""))
        : Promise.resolve("mock"));
      return digest === rec.checksum;
    },
    async settings_get() { return JSON.parse(localStorage.getItem("pf.mock.settings") || "null") || PF.mockSettings; },
    async settings_save(a) { localStorage.setItem("pf.mock.settings", JSON.stringify(a.new)); },
    async pipeline_preview(a) {
      const raw = a.raw;
      const settings = await mock.settings_get();
      const rules = (await PF.Vocab.load(true)).map((r) => ({ ...r }));
      return PF.Pipeline.run(raw, {
        whitespace: settings.cleanup.whitespace, duplicates: settings.cleanup.duplicates,
        punctuation: settings.cleanup.punctuation, capitalization: settings.cleanup.capitalization,
        vocabulary: settings.cleanup.vocabulary, vocabularyRules: rules,
      });
    },
    async transcripts_list(msg) {
      const args = msg.args || {};
      let list = await PF.store.all("transcripts");
      if (args && args.query) {
        const q = args.query.toLowerCase();
        list = list.filter((t) =>
          (t.original_text || "").toLowerCase().includes(q) ||
          (t.cleaned_text || "").toLowerCase().includes(q) ||
          (t.refined_text || "").toLowerCase().includes(q));
      }
      if (args && args.language) list = list.filter((t) => t.language === args.language);
      if (args && args.range_days) {
        const cutoff = Date.now() - args.range_days * 86400000;
        list = list.filter((t) => t.created_at >= cutoff);
      }
      list.sort((a, b) => (args && args.oldest_first ? a.created_at - b.created_at : b.created_at - a.created_at));
      if (args && args.limit) list = list.slice(0, args.limit);
      return list;
    },
    async transcript_get(a) { return PF.store.get("transcripts", a.id); },
    async transcript_save(a) { return PF.store.put("transcripts", { ...a.t, created_at: Date.now(), updated_at: Date.now() }); },
    async transcript_update_cleaned(a) {
      const t = await PF.store.get("transcripts", a.id);
      if (!t) return false;
      t.cleaned_text = a.cleaned; t.word_count = PF.wordCount(a.cleaned); t.updated_at = Date.now();
      await PF.store.put("transcripts", t); return true;
    },
    async transcript_set_refined(a) {
      const t = await PF.store.get("transcripts", a.id);
      if (!t) return false;
      t.refined_text = a.refined || null; t.updated_at = Date.now();
      await PF.store.put("transcripts", t); return true;
    },
    async transcript_delete(a) { await PF.store.del("transcripts", a.id); return true; },
    async transcripts_clear() { const n = (await PF.store.all("transcripts")).length; await PF.store.clear("transcripts"); return n; },
    async transcripts_count() { return (await PF.store.all("transcripts")).length; },
    async transcripts_export_json() { return await PF.store.all("transcripts"); },

    async vocab_list() {
      // first-run example rules, mirroring the Rust app's first-run seed
      const rules = await PF.Vocab.load(true);
      if (!rules.length && !localStorage.getItem("pf.mock.seeded")) {
        for (const [term, replacement, category, exact] of [
          ["prepflow", "PrepFlow", "Product", false],
          ["kubernetes", "Kubernetes", "Technical", false],
          ["vs code", "VS Code", "Technical", false],
          ["javascript", "JavaScript", "Technical", false],
          ["qbr", "QBR", "Abbreviation", true],
          ["dr martinez", "Dr. Martinez", "People", false],
        ]) {
          await PF.Vocab.save({ id: null, term, replacement, category, pronunciation: "", match_mode: exact ? "exact" : "ci", created_at: Date.now(), updated_at: Date.now() });
        }
        localStorage.setItem("pf.mock.seeded", "1");
        return PF.Vocab.load(true);
      }
      return rules;
    },
    async vocab_upsert(a) { await PF.Vocab.save(a.rule); return true; },
    async vocab_delete(a) { await PF.Vocab.remove(a.id); return true; },

    async snippets_list() { return (await PF.store.all("snippets")).sort((a, b) => a.name.localeCompare(b.name)); },
    async snippet_upsert(a) {
      const s = { ...a.snippet };
      if (!(s.id > 0)) s.id = null; // new snippet — store assigns (Rust: id <= 0 inserts)
      return PF.store.put("snippets", s);
    },
    async snippet_delete(a) { await PF.store.del("snippets", a.id); return true; },

    async profiles_list() { return (await PF.store.all("profiles")).sort((a, b) => (b.is_default ? 1 : 0) - (a.is_default ? 1 : 0)); },
    async profile_upsert(a) {
      const p = { ...a.profile };
      // id <= 0/null means "new" — let the store assign (Rust does the same
      // in upsert_profile: id > 0 updates, otherwise inserts)
      if (!(p.id > 0)) p.id = null;
      if (p.is_default) { // single default, mirroring upsert_profile in Rust
        const all = PF.store._load("profiles");
        for (const o of all) if (String(o.id) !== String(p.id) && o.is_default) { o.is_default = false; PF.store.put("profiles", o); }
      }
      return PF.store.put("profiles", p);
    },
    async profile_delete(a) { await PF.store.del("profiles", a.id); return true; },

    async models_status() {
      const installed = await PF.store.all("models");
      const active = (await mock.settings_get()).active_model;
      return [
        { id: "whisper-tiny", name: "Whisper tiny (q5)", size: 75 * 1024 * 1024, installed: null, active: active === "whisper-tiny" },
        { id: "whisper-base", name: "Whisper base (q5)", size: 142 * 1024 * 1024, installed: null, active: active === "whisper-base" },
        { id: "whisper-small", name: "Whisper small (q5)", size: 466 * 1024 * 1024, installed: null, active: active === "whisper-small" },
      ].map((m) => ({
        ...m,
        installed: installed.find((x) => x.id === m.id) || null,
        size: m.size, meta: { name: m.name, size_bytes: m.size }, download_url: null,
      }));
    },
    async models_download(a) {
      // simulated transfer with checksum pin (mirrors the Rust manager)
      const model_id = a.modelId;
      await PF.sleep(1200);
      const rec = { id: model_id, checksum: (await (window.crypto && crypto.subtle
        ? crypto.subtle.digest("SHA-256", new TextEncoder().encode("pf-mock:" + model_id))
          .then((b) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join(""))
        : Promise.resolve("mock"))), checksum_kind: "tofu", installed_at_ms: Date.now() };
      const list = await PF.store.all("models");
      list.push(rec);
      await PF.store.put("models", rec);
      return rec;
    },
    async models_activate(a) { const s = await mock.settings_get(); s.active_model = a.modelId; await mock.settings_save(s); },
    async models_delete(a) { await PF.store.del("models", a.modelId); },

    async dictate_start() { throw new Error("Real dictation needs the desktop app — this is the browser mock."); },
    async dictate_stop() {},
    async dictate_cancel() {},

    async license_status() {
      const cached = JSON.parse(localStorage.getItem("pf.mock.license") || "null");
      const sub = JSON.parse(localStorage.getItem("pf.mock.subscription") || '{"status":"none"}');
      return { licensed: !!cached, tier: cached ? cached.token.payload.tier : 0, device_limit: cached ? cached.token.payload.device_limit : 0, license_id: cached ? cached.token.payload.license_id : null, subscription: { allowed: sub.status === "active" || sub.status === "cancelled", state: sub.status }, subscription_record: sub };
    },
    async license_redeem(a) {
      const code = a.code;
      const tiers = { "SUMO-T1": [1, 1], "SUMO-T2": [2, 2], "SUMO-T3": [3, 3], "SUMO-T4": [4, 5] };
      const t = tiers[String(code || "").trim().toUpperCase()];
      if (!t) throw new Error("This code is not valid.");
      const now = new Date().toISOString();
      const cached = { token: { payload: { product: "prepflow", license_id: "pf-mock-" + t[0], tier: t[0], device_limit: t[1], issued_at: now } } };
      localStorage.setItem("pf.mock.license", JSON.stringify(cached));
      return cached.token;
    },
    async license_verify() { return !!JSON.parse(localStorage.getItem("pf.mock.license") || "null"); },
    async license_plans() {
      // mock catalog mirroring the service's ten plans (browser dev mode)
      const lt = (k, t, d) => ({ key: k, name: "PrepFlow Lifetime " + t.charAt(0).toUpperCase() + t.slice(1) + " (" + d + " device" + (d > 1 ? "s" : "") + ")", kind: "lifetime", tier: { starter: 1, plus: 2, pro: 3, ultimate: 4 }[t], device_limit: d });
      const ai = (l, i) => ({ key: "ai_" + l + "_" + i, name: "PrepFlow AI Premium " + l.charAt(0).toUpperCase() + l.slice(1) + " (" + i + ")", kind: "ai_premium", premium_level: l, interval: i });
      return [lt("lifetime_starter", "starter", 1), lt("lifetime_plus", "plus", 2), lt("lifetime_pro", "pro", 3), lt("lifetime_ultimate", "ultimate", 5),
        ai("starter", "monthly"), ai("starter", "yearly"), ai("pro", "monthly"), ai("pro", "yearly"), ai("unlimited", "monthly"), ai("unlimited", "yearly")];
    },
    async license_checkout(a) {
      if (!JSON.parse(localStorage.getItem("pf.mock.license") || "null")) throw new Error("no license activated");
      return { plan: a.plan, purchase_url: "https://whop.com/checkout/mock-" + a.plan, checkout_id: "ch_mock", license_code: null };
    },
    async license_lifetime_checkout(a) {
      const code = "PF-MOCK" + Math.random().toString(36).slice(2, 8).toUpperCase();
      return { plan: a.plan, purchase_url: "https://whop.com/checkout/mock-" + a.plan, checkout_id: "ch_mock", license_code: code };
    },
    async license_devices() { return { license_id: "pf-mock", device_limit: 1, devices: [] }; },
    async license_deactivate_device() { localStorage.removeItem("pf.mock.license"); },
    async subscription_state() {
      const sub = JSON.parse(localStorage.getItem("pf.mock.subscription") || '{"status":"none"}');
      const allowed = sub.status === "active" || sub.status === "cancelled";
      // mock has no service to sync with — same shape as the Tauri command
      return { record: sub, gate: { allowed, state: sub.status, message: allowed ? "Active (mock)" : "No subscription (mock)" }, network_ok: false };
    },
    async subscription_activate_demo() { localStorage.setItem("pf.mock.subscription", JSON.stringify({ status: "active", started_at_ms: Date.now(), expires_at_ms: Date.now() + 14 * 86400000 })); },
    async subscription_cancel_demo() { localStorage.setItem("pf.mock.subscription", JSON.stringify({ status: "cancelled", expires_at_ms: Date.now() + 7 * 86400000 })); },

    async ai_refine(a) {
      // mirrors the Rust command: consent gates run before anything else
      const s = await mock.settings_get();
      if (!s.ai_disclosure_accepted) {
        throw new Error("Remote-processing consent missing: accept the AI disclosure in Settings → AI writing first.");
      }
      if (s.confirm_ai_send && !(a && a.consent)) {
        throw new Error("Per-send confirmation is enabled — confirm the send before text leaves this device.");
      }
      throw new Error("AI refinement needs a configured provider — see Settings → AI writing.");
    },
  };

  /* --------------------------- public API -------------------------------- */

  const api = {
    mode,
    call(cmd, args) {
      if (mode === "tauri") return invoke(cmd, args);
      if (mock[cmd]) return mock[cmd](args || {});
      throw new Error("Unknown command: " + cmd);
    },
  };

  // convenience names
  api.appInfo = () => api.call("app_info");
  api.settings = {
    get: () => api.call("settings_get"),
    save: (s) => api.call("settings_save", { new: s }),
  };
  api.pipelinePreview = (raw) => api.call("pipeline_preview", { raw });
  api.transcripts = {
    list: (args) => api.call("transcripts_list", { args: args || {} }),
    get: (id) => api.call("transcript_get", { id }),
    save: (t) => api.call("transcript_save", { t }),
    updateCleaned: (id, cleaned) => api.call("transcript_update_cleaned", { id, cleaned }),
    setRefined: (id, refined) => api.call("transcript_set_refined", { id, refined }),
    del: (id) => api.call("transcript_delete", { id }),
    clear: () => api.call("transcripts_clear"),
    count: () => api.call("transcripts_count"),
  };
  api.vocab = {
    list: () => api.call("vocab_list"),
    upsert: (rule) => api.call("vocab_upsert", { rule }),
    del: (id) => api.call("vocab_delete", { id }),
  };
  api.snippets = {
    list: () => api.call("snippets_list"),
    upsert: (s) => api.call("snippet_upsert", { snippet: { ...s, id: s.id ?? 0 } }),
    del: (id) => api.call("snippet_delete", { id }),
  };
  api.profiles = {
    list: () => api.call("profiles_list"),
    upsert: (p) => api.call("profile_upsert", { profile: { ...p, id: p.id ?? 0 } }),
    del: (id) => api.call("profile_delete", { id }),
  };
  api.models = {
    status: () => api.call("models_status"),
    download: (id) => api.call("models_download", { modelId: id }),
    activate: (id) => api.call("models_activate", { modelId: id }),
    del: (id) => api.call("models_delete", { modelId: id }),
    verify: (id) => api.call("models_verify", { modelId: id }),
    // null in mock mode — the UI hides the button (no placeholder affordance)
    reveal: () => (mode === "tauri" ? api.call("models_reveal_folder") : Promise.resolve(null)),
  };
  api.audio = {
    devices: () => api.call("audio_devices"),
  };
  api.dictation = {
    start: () => api.call("dictate_start"),
    stop: () => api.call("dictate_stop"),
    cancel: () => api.call("dictate_cancel"),
  };
  api.license = {
    status: () => api.call("license_status"),
    redeem: (code) => api.call("license_redeem", { code }),
    verify: () => api.call("license_verify"),
    plans: () => api.call("license_plans"),
    checkout: (plan) => api.call("license_checkout", { plan }),
    lifetimeCheckout: (plan) => api.call("license_lifetime_checkout", { plan }),
    devices: () => api.call("license_devices"),
    deactivate: (deviceId) => api.call("license_deactivate_device", { deviceId }),
  };
  api.subscription = {
    state: () => api.call("subscription_state"),
    activateDemo: () => api.call("subscription_activate_demo"),
    cancelDemo: () => api.call("subscription_cancel_demo"),
  };
  api.ai = {
    refine: (action, text, instructions, consent) => api.call("ai_refine", { action, text, instructions, consent: consent === true }),
  };

  return api;
})();
window.Backend = Backend;
