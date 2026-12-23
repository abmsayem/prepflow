/* PrepFlow — licensing & subscription.
   Two modes, chosen explicitly by the user in Settings:

   - LIVE (default): talks to the real PrepFlow licensing API
     (services/licensing-api) — redemption, device seats, subscription
     state — and verifies Ed25519-signed entitlement tokens locally with
     WebCrypto against the pinned service key. Nothing the network says
     is trusted without a valid signature.

   - DEMO (opt-in toggle): the offline simulated service for trying the
     app without a deployment. It still uses real Ed25519 signatures
     (a locally generated demo key), but the "server" is localStorage.
     Demo mode is labeled as such everywhere it is active.

   The lifetime/AI-subscription split, device limits, seat transfer and
   the 72-hour grace window (never blocking core dictation) are the same
   in both modes. */
"use strict";

PF.Licensing = {
  /* Public verify key of the licensing service (ed25519, base64url).
     Same key as the Rust client (licensing.rs EMBEDDED_PUBLIC_KEY_B64)
     and the Python service default (signing seed "07"*32). The golden
     vector in the diagnostics self-tests proves the three implementations
     agree. A deployment with its own key replaces this at build time. */
  PUBLIC_KEY_B64: "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw",
  ALGORITHM: { name: "Ed25519" },
  TIERS: {
    "SUMO-T1": { tier: 1, price: 39, device_limit: 1 },
    "SUMO-T2": { tier: 2, price: 59, device_limit: 2 },
    "SUMO-T3": { tier: 3, price: 79, device_limit: 3 },
    "SUMO-T4": { tier: 4, price: 99, device_limit: 5 },
  },
  LIFETIME_ENTITLEMENTS: [
    "offline_transcription", "system_wide_dictation", "basic_cleanup",
    "custom_vocabulary", "transcription_history", "model_management",
  ],
  SUBSCRIPTION_ENTITLEMENTS: [
    "ai_grammar", "ai_rewriting", "professional_tone",
    "advanced_conciseness", "custom_ai_instructions", "advanced_formatting",
  ],
  ENTITLEMENT_LABELS: {
    offline_transcription: "Local speech-to-text transcription",
    system_wide_dictation: "System-wide dictation",
    basic_cleanup: "Deterministic text cleanup",
    custom_vocabulary: "Custom vocabulary & replacements",
    transcription_history: "Transcript history & search",
    model_management: "Local model management",
    ai_grammar: "AI grammar & fluency refinement",
    ai_rewriting: "AI rewriting & paraphrasing",
    professional_tone: "Tone transformations",
    advanced_conciseness: "Advanced conciseness",
    custom_ai_instructions: "Custom AI writing instructions",
    advanced_formatting: "Paragraph restructuring & formatting",
  },
  GRACE_HOURS: 72,
  SUB_DAYS: 14,

  /* ---------- mode & endpoints ---------- */
  demoMode() { return PF.settings.licensing && PF.settings.licensing.demoMode === true; },
  mode() { return this.demoMode() ? "demo" : "live"; },
  apiBase() {
    const u = ((PF.settings.licensing && PF.settings.licensing.apiBase) || "").trim();
    return u.replace(/\/+$/, "");
  },

  /* ---------- local storage ---------- */
  _get(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
    catch (e) { return fallback; }
  },
  _set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { PF.logEvent("warn", "license persist failed"); }
  },
  license() { return this._get("pf.license", null); },
  saveLicense(l) { this._set("pf.license", l); },
  subscription() {
    const v = this._get("pf.subscription", null);
    return v && v.status ? v : { status: "none", started_at: null, expires_at: null, last_verified_at: null };
  },
  saveSubscription(s) { this._set("pf.subscription", s); },

  deviceInfo() {
    let d = this._get("pf.device", null);
    if (!d) {
      const ua = navigator.userAgent || "";
      const plat = /Mac/i.test(ua) ? "macOS" : /Windows/i.test(ua) ? "Windows" : /Android/i.test(ua) ? "Android" :
        (/iPhone|iPad/i.test(ua) ? "iOS" : (/Linux/i.test(ua) ? "Linux" : "Unknown"));
      // stable per-browser id (the server keys device seats on this)
      d = {
        id: "dev-" + (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36)),
        name: "Browser on " + plat,
        first_seen: new Date().toISOString(),
      };
      this._set("pf.device", d);
    }
    return d;
  },

  /* ---------- ed25519 via WebCrypto (real signatures) ---------- */
  _b64urlDecode(str) {
    const pad = "=".repeat((4 - (str.length % 4)) % 4);
    const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
  _b64urlEncode(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  /* Canonical payload string — compact JSON, fields in the exact order the
     Rust and Python implementations produce. JS objects preserve string-key
     insertion order, so this matches byte-for-byte. */
  canonicalString(token) {
    const p = this._payloadOf(token);
    return JSON.stringify({
      product: p.product, license_id: p.license_id, tier: p.tier,
      device_limit: p.device_limit, lifetime_entitlements: p.lifetime_entitlements,
      subscription_entitlements: p.subscription_entitlements, issued_at: p.issued_at,
    });
  },
  _payloadOf(token) {
    const { signature, ...rest } = token;
    return rest;
  },
  async _importVerifyKey(pubB64) {
    return crypto.subtle.importKey("raw", this._b64urlDecode(pubB64), this.ALGORITHM, true, ["verify"]);
  },
  async _verifyWith(token, pubB64) {
    if (!token || typeof token !== "object") return { ok: false, reason: "missing token" };
    if (token.product !== "prepflow") return { ok: false, reason: "product mismatch" };
    if (!(token.tier >= 1 && token.tier <= 4)) return { ok: false, reason: "tier out of range" };
    try {
      const key = await this._importVerifyKey(pubB64);
      const sig = this._b64urlDecode(token.signature || "");
      if (sig.length !== 64) return { ok: false, reason: "malformed signature encoding" };
      const data = new TextEncoder().encode(this.canonicalString(token));
      const valid = await crypto.subtle.verify(this.ALGORITHM, key, sig, data);
      return valid ? { ok: true } : { ok: false, reason: "signature mismatch" };
    } catch (e) {
      return { ok: false, reason: "verification error: " + e.message };
    }
  },
  /* Production verification: against the pinned service key. */
  async verifyToken(token) { return this._verifyWith(token, this.PUBLIC_KEY_B64); },

  /* ---------- live API client ---------- */
  async _api(path, opts = {}) {
    const base = this.apiBase();
    if (!base) throw Object.assign(new Error("no licensing service URL configured"), { code: "network" });
    let resp;
    try {
      resp = await fetch(base + path, opts);
    } catch (e) {
      throw Object.assign(new Error("Could not reach the licensing service. This is temporary — your lifetime core and saved data are unaffected."), { code: "network" });
    }
    let body = null;
    try { body = await resp.json(); } catch (e) { body = null; }
    if (!resp.ok) {
      const msg = (body && body.message) || ("licensing service error HTTP " + resp.status);
      const code = (body && body.error) || "error";
      throw Object.assign(new Error(msg), { code, status: resp.status });
    }
    return body;
  },
  _bearerAuth() {
    const lic = this.license();
    if (!lic || !lic.token) throw new Error("no license activated");
    const json = JSON.stringify(lic.token);
    return "Bearer " + this._b64urlEncode(new TextEncoder().encode(json));
  },

  async redeem(codeRaw) {
    const code = String(codeRaw || "").trim();
    if (this.demoMode()) return this._demoRedeem(code);

    /* live: real HTTP redemption; the returned token is only accepted if
       its Ed25519 signature verifies against the pinned key */
    try {
      const dev = this.deviceInfo();
      const body = await this._api("/v1/licenses/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, device_id: dev.id, device_name: dev.name }),
      });
      const token = body && body.token;
      if (!token) return { ok: false, code: "invalid", message: "The service returned no entitlement token." };
      const v = await this.verifyToken(token);
      if (!v.ok) return {
        ok: false, code: "untrusted",
        message: "The service returned a token that does not verify against the pinned key. Activation was refused (" + v.reason + ").",
      };
      this.saveLicense({
        token, mode: "live", activated_at: new Date().toISOString(),
        last_verified_at: new Date().toISOString(), device_id: dev.id, code_hint: code.toUpperCase(),
      });
      PF.logEvent("license", `redeemed ${code} (tier ${token.tier}) via licensing service`);
      return { ok: true, token };
    } catch (e) {
      const map = {
        invalid_code: "invalid",
        device_limit_reached: "device-limit",
        network: "network",
      };
      return { ok: false, code: map[e.code] || "error", message: e.message };
    }
  },

  async refreshDevices() {
    if (this.demoMode()) { this._devicesCache = null; return; }
    const lic = this.license();
    if (!lic) { this._devicesCache = null; return; }
    try {
      const dev = this.deviceInfo();
      const body = await this._api("/v1/licenses/devices", {
        headers: { "Authorization": this._bearerAuth(), "X-Device-Id": dev.id },
      });
      this._devicesCache = (body.devices || []).map((d) => ({
        id: d.device_id, name: d.device_name, activated_at: d.activated_at,
        current: d.device_id === dev.id,
      }));
      this._devicesLimit = body.device_limit;
    } catch (e) {
      // keep the previous cache; a fetch failure must not blank the page
      PF.logEvent("warn", "device list fetch failed: " + e.message);
      if (!this._devicesCache) this._devicesCache = [];
    }
  },
  devicesForCurrent() {
    if (this.demoMode()) return this._demoDevices();
    return this._devicesCache || [];
  },
  devicesLimit() { return this._devicesLimit || (this.license() ? this.license().token.device_limit : 0); },

  async deactivateDevice(deviceId) {
    if (this.demoMode()) return this._demoDeactivate(deviceId);
    const lic = this.license();
    if (!lic) return;
    try {
      await this._api("/v1/licenses/devices/deactivate", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": this._bearerAuth() },
        body: JSON.stringify({ device_id: deviceId }),
      });
    } catch (e) {
      PF.toast("Deactivation failed: " + e.message, "danger", 5000);
      return;
    }
    if (deviceId === this.deviceInfo().id) {
      localStorage.removeItem("pf.license");
      PF.logEvent("license", "deactivated this device");
    } else {
      PF.logEvent("license", "deactivated device " + deviceId);
    }
    await this.refreshDevices();
  },

  /* ---------- AI subscription ---------- */
  _accountRef() {
    const lic = this.license();
    return (lic && lic.token && lic.token.license_id) || this.deviceInfo().id;
  },
  /* Authorization header proving possession of the entitlement token
     (base64url of the token JSON — the service verifies the signature).
     Subscription routes are entitlement-authenticated; null when not
     redeemed yet. */
  _bearerAuth() {
    const lic = this.license();
    if (!lic || !lic.token) return null;
    try {
      const json = JSON.stringify(lic.token);
      const b64 = btoa(unescape(encodeURIComponent(json)))
        .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return { Authorization: "Bearer " + b64 };
    } catch (e) { return null; }
  },
  /* live subscriptions are driven by the billing provider; the client can
     only read state and cancel. The direct "activate" call exists only in
     demo mode (the service disables it in production). */
  /* The plan catalog from the service (GET /v1/plans — keys, names,
     kinds, limits; never any provider-side plan ids). Cached in
     memory; pricing UIs render from this so plan lists are never
     hardcoded in the client. */
  async plans() {
    if (this._plansCache) return this._plansCache;
    try {
      const body = await this._api("/v1/plans");
      if (Array.isArray(body) && body.length && body.every((p) => p && typeof p.key === "string" && typeof p.kind === "string")) {
        this._plansCache = body;
        return body;
      }
    } catch (e) { /* network — fall through to empty */ }
    return [];
  },

  /* Production AI-Premium purchase: the server creates a Whop checkout
     for a catalog plan key with this license id in its metadata and
     returns the hosted purchase_url. Payment happens on Whop's page;
     access starts ONLY when the membership webhook confirms it — never
     on the redirect itself. */
  async startCheckout(planKey) {
    const ref = this._accountRef();
    if (!ref) return { ok: false, code: "no-license", message: "Activate a license first." };
    if (this.demoMode()) {
      return { ok: false, code: "demo", message: "Demo mode has no real checkout — use the demo subscription button." };
    }
    const key = String(planKey || "").trim();
    const plans = await this.plans();
    const plan = plans.find((p) => p.key === key && p.kind === "ai_premium");
    if (!plan) return { ok: false, code: "invalid-plan", message: "Unknown AI Premium plan " + key + "." };
    try {
      const body = await this._api("/v1/subscriptions/checkout", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, this._bearerAuth()),
        body: JSON.stringify({ account_ref: ref, plan: key }),
      });
      if (!body || typeof body.purchase_url !== "string" || !/^https?:\/\//.test(body.purchase_url)) {
        return { ok: false, code: "invalid", message: "The service returned no purchase URL." };
      }
      PF.logEvent("license", "checkout started (" + key + ") — payment completes on Whop; access activates via webhook");
      return { ok: true, purchase_url: body.purchase_url, checkout_id: body.checkout_id || null, plan: key };
    } catch (e) {
      return { ok: false, code: e.code || "error", message: e.message };
    }
  },

  /* Lifetime (one-time) purchase: the buyer may have NO license yet, so
     this is unauthenticated. The server provisions a PENDING license
     (inert until the verified webhook flips it to paid) and returns
     { purchase_url, license_code }. The code is saved so "Redeem" works
     the moment payment confirms. The redirect alone grants nothing. */
  async buyLifetime(planKey) {
    if (this.demoMode()) {
      return { ok: false, code: "demo", message: "Demo mode has no real checkout — use the demo code redemption." };
    }
    const key = String(planKey || "").trim();
    const plans = await this.plans();
    const plan = plans.find((p) => p.key === key && p.kind === "lifetime");
    if (!plan) return { ok: false, code: "invalid-plan", message: "Unknown lifetime plan " + key + "." };
    try {
      const body = await this._api("/v1/checkout/lifetime", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: key }),
      });
      if (!body || typeof body.purchase_url !== "string" || !/^https?:\/\//.test(body.purchase_url)
          || typeof body.license_code !== "string" || !body.license_code) {
        return { ok: false, code: "invalid", message: "The service returned no purchase URL." };
      }
      // remember the pending code so the license page can surface it
      try {
        this._pendingLifetime = { code: body.license_code, plan: key, at: new Date().toISOString() };
        localStorage.setItem("pf.pendingLifetime", JSON.stringify(this._pendingLifetime));
      } catch (e) { /* storage full — the URL still works */ }
      PF.logEvent("license", "lifetime checkout started (" + key + ") — the code activates once Whop confirms payment");
      return { ok: true, purchase_url: body.purchase_url, license_code: body.license_code, plan: key };
    } catch (e) {
      return { ok: false, code: e.code || "error", message: e.message };
    }
  },

  pendingLifetimeCode() {
    try { return JSON.parse(localStorage.getItem("pf.pendingLifetime") || "null"); } catch (e) { return null; }
  },

  async subscriptionFetch() {
    const ref = this._accountRef();
    const auth = this._bearerAuth();
    if (!auth) { this._liveFailed = true; return null; }  // not redeemed: nothing to verify
    try {
      const body = await this._api("/v1/subscriptions/" + encodeURIComponent(ref), { headers: auth });
      // malformed or foreign responses never count as verification
      if (!body || typeof body.status !== "string" || body.account_ref !== ref) {
        this._liveFailed = true;
        return null;
      }
      this._liveFailed = false;
      if (body && body.status && body.status !== "none") {
        this.saveSubscription({
          status: body.status,
          started_at: body.started_at || null,
          expires_at: body.expires_at || null,
          last_verified_at: new Date().toISOString(),
        });
      }
      return body;
    } catch (e) {
      this._liveFailed = true;
      return null;
    }
  },
  async activateSubscription() {
    if (this.demoMode()) { this._demoActivateSub(); return { ok: true }; }
    const ref = this._accountRef();
    try {
      const auth = this._bearerAuth();
      if (!auth) return { ok: false, message: "redeem a license first" };
      const body = await this._api("/v1/subscriptions", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, auth),
        body: JSON.stringify({ account_ref: ref }),
      });
      if (body && body.status) {
        this.saveSubscription({
          status: body.status, started_at: body.started_at, expires_at: body.expires_at,
          last_verified_at: new Date().toISOString(),
        });
        PF.logEvent("subscription", "activated via service");
        return { ok: true };
      }
      return { ok: false, message: "unexpected service response" };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  },
  async cancelSubscription() {
    const sub = this.subscription();
    if (this.demoMode() || sub.status === "none") {
      sub.status = "cancelled";
      this.saveSubscription(sub);
      PF.logEvent("subscription", "cancelled");
      return { ok: true };
    }
    try {
      const ref = this._accountRef();
      const auth = this._bearerAuth();
      if (!auth) return { ok: false, message: "redeem a license first" };
      await this._api("/v1/subscriptions/cancel", {
        method: "POST",
        headers: Object.assign({ "Content-Type": "application/json" }, auth),
        body: JSON.stringify({ account_ref: ref }),
      });
      sub.status = "cancelled";
      this.saveSubscription(sub);
      PF.logEvent("subscription", "cancelled via service");
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  },
  _netFail() {
    return this.demoMode() ? !!PF.settings.sim.licenseNetFail : this._liveFailed === true;
  },
  subState() {
    const sub = this.subscription();
    const now = Date.now();
    if (sub.status === "none") {
      return { allowed: false, state: "none", message: "No AI writing subscription." };
    }
    const expMs = sub.expires_at ? new Date(sub.expires_at).getTime() : 0;
    if (expMs && expMs < now) {
      if (sub.status !== "expired") { sub.status = "expired"; this.saveSubscription(sub); }
      return { allowed: false, state: "expired", message: "AI subscription expired. Core dictation, cleanup, vocabulary and history are unaffected." };
    }
    if (sub.status === "expired") {
      // the provider set a definitive expired verdict (unpaid/incomplete/
      // deleted) — a still-future expires_at is the paid-until date, not
      // continuing access. Never report active.
      return { allowed: false, state: "expired", message: "AI subscription expired. Core dictation, cleanup, vocabulary and history are unaffected." };
    }
    if (this._netFail() && sub.last_verified_at) {
      const ageH = (now - new Date(sub.last_verified_at).getTime()) / 3600000;
      if (ageH <= this.GRACE_HOURS) {
        return {
          allowed: true, state: "grace",
          message: `Licensing service unreachable. Using the cached entitlement during the ${this.GRACE_HOURS}-hour grace period — AI features stay available.`,
        };
      }
      return { allowed: false, state: "unverified", message: "Cached entitlement is older than the 72-hour grace period. AI features are paused until the service can be reached; core dictation is unaffected." };
    }
    if (sub.status === "cancelled") {
      return { allowed: true, state: "cancelled", message: "Subscription cancelled — access continues until the paid period ends (" + PF.fmtDateOnly(sub.expires_at) + ")." };
    }
    return { allowed: true, state: "active", message: "AI writing subscription active until " + PF.fmtDateOnly(sub.expires_at) + "." };
  },

  summary() {
    const lic = this.license();
    return {
      licensed: !!lic,
      mode: lic ? (lic.mode || "demo") : this.mode(),
      tier: lic ? lic.token.tier : 0,
      price: lic ? (this.TIERS["SUMO-T" + lic.token.tier] || {}).price : null,
      device_limit: lic ? this.devicesLimit() || lic.token.device_limit : 0,
      devices_used: lic ? this.devicesForCurrent().length : 0,
      activated_at: lic ? lic.activated_at : null,
      last_verified_at: lic ? lic.last_verified_at : null,
      license_id: lic ? lic.token.license_id : null,
    };
  },

  async verifyNow() {
    /* periodic verification: in live mode re-check the cached token's
       signature locally and refresh subscription state from the service.
       Never blocks the app on failure (grace logic handles outages). */
    const lic = this.license();
    if (lic && lic.mode !== "demo") {
      const v = await this.verifyToken(lic.token);
      if (!v.ok) {
        PF.logEvent("license", "cached token no longer verifies: " + v.reason);
        localStorage.removeItem("pf.license");
      }
    }
    if (!this.demoMode() && this.subscription().status !== "none") {
      await this.subscriptionFetch();
    } else if (this.demoMode()) {
      if (PF.settings.sim.licenseNetFail) return false;
      if (lic) { lic.last_verified_at = new Date().toISOString(); this.saveLicense(lic); }
      const sub = this.subscription();
      if (sub.status !== "none") { sub.last_verified_at = new Date().toISOString(); this.saveSubscription(sub); }
      return true;
    }
    return !this._liveFailed;
  },

  /* ================= DEMO MODE (opt-in, simulated service) ============
     Kept for offline evaluation. Real Ed25519 signatures with a locally
     generated demo key — NOT the production key — so demo tokens can never
     pass production verification, and production tokens never pass here. */
  demoKey: null,
  async _demoKeys() {
    if (this.demoKey) return this.demoKey;
    let signKey, pubB64;
    const saved = this._get("pf.demo-signing-key", null);
    if (saved && saved.pkcs8 && saved.pub) {
      signKey = await crypto.subtle.importKey("pkcs8", this._b64urlDecode(saved.pkcs8), this.ALGORITHM, true, ["sign"]);
      pubB64 = saved.pub;
    } else {
      const pair = await crypto.subtle.generateKey(this.ALGORITHM, true, ["sign", "verify"]);
      signKey = pair.privateKey;
      const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signKey));
      pubB64 = this._b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      this._set("pf.demo-signing-key", { pkcs8: this._b64urlEncode(pkcs8Bytes), pub: pubB64 });
    }
    this.demoKey = { signKey, pubB64 };
    return this.demoKey;
  },
  async _sign(token) {
    const { signKey } = await this._demoKeys();
    const data = new TextEncoder().encode(this.canonicalString(token));
    const sig = new Uint8Array(await crypto.subtle.sign(this.ALGORITHM, signKey, data));
    return this._b64urlEncode(sig);
  },
  async demoVerifyToken(token) {
    const { pubB64 } = await this._demoKeys();
    return this._verifyWith(token, pubB64);
  },
  _demoServer() { return this._get("pf.simserver", { redeemed: {}, devices: {} }); },
  _demoSaveServer(s) { this._set("pf.simserver", s); },
  async _demoRedeem(codeRaw) {
    await PF.sleep(300); // still instant, but async-shaped like the real call
    if (PF.settings.sim.licenseNetFail) {
      return { ok: false, code: "network", message: "Could not reach the licensing service (simulated network failure). Your lifetime core and saved data are unaffected. Try again in a moment." };
    }
    const code = String(codeRaw || "").trim().toUpperCase();
    const srv = this._demoServer();
    const info = this.TIERS[code];
    if (!info) {
      return { ok: false, code: "invalid", message: "This code is not valid. Check for typos — demo codes look like SUMO-T2 (or use a code provisioned by your licensing service in live mode)." };
    }
    const dev = this.deviceInfo();
    const existing = this.license();
    const redemption = srv.redeemed[code];
    if (redemption) {
      const devices = srv.devices[redemption.license_id] || [];
      const isThisDevice = devices.some((d) => d.id === dev.id);
      if (existing && existing.token.license_id === redemption.license_id && isThisDevice) {
        return { ok: false, code: "already-active", message: "This code is already activated on this device." };
      }
      if (!isThisDevice && devices.length >= info.device_limit) {
        return { ok: false, code: "device-limit", message: `Tier ${info.tier} allows ${info.device_limit} ${info.device_limit === 1 ? "device" : "devices"}. Deactivate a device to transfer this seat.` };
      }
    }
    let licenseId, devices;
    if (redemption) {
      licenseId = redemption.license_id;
      devices = srv.devices[licenseId] || [];
    } else {
      licenseId = "pf-" + Math.random().toString(16).slice(2, 10);
      srv.redeemed[code] = { license_id: licenseId, redeemed_at: new Date().toISOString() };
      devices = [];
    }
    if (!devices.some((d) => d.id === dev.id)) {
      devices.push({ id: dev.id, name: dev.name, activated_at: new Date().toISOString() });
    }
    srv.devices[licenseId] = devices;
    this._demoSaveServer(srv);
    const token = {
      product: "prepflow", license_id: licenseId, tier: info.tier,
      device_limit: info.device_limit,
      lifetime_entitlements: this.LIFETIME_ENTITLEMENTS.slice(),
      subscription_entitlements: this.SUBSCRIPTION_ENTITLEMENTS.slice(),
      issued_at: new Date().toISOString(), signature: "",
    };
    token.signature = await this._sign(token);
    this.saveLicense({
      token, mode: "demo", activated_at: new Date().toISOString(),
      last_verified_at: new Date().toISOString(), device_id: dev.id, code_hint: code,
    });
    this._devicesLimit = info.device_limit;
    PF.logEvent("license", `redeemed ${code} (tier ${info.tier}) in demo mode`);
    return { ok: true, token };
  },
  _demoDevices() {
    const lic = this.license();
    if (!lic) return [];
    const srv = this._demoServer();
    return (srv.devices[lic.token.license_id] || []).map((d) => ({
      ...d, current: d.id === this.deviceInfo().id,
    }));
  },
  async simulateSecondDevice() {
    const lic = this.license();
    if (!lic) return { ok: false, message: "Activate a license first." };
    const srv = this._demoServer();
    const list = srv.devices[lic.token.license_id] || (srv.devices[lic.token.license_id] = []);
    if (list.length >= lic.token.device_limit) {
      return { ok: false, code: "device-limit", message: `Device limit reached (${lic.token.device_limit}). Deactivate a device to transfer a seat.` };
    }
    const idx = list.length + 1;
    list.push({ id: "dev-sim-" + Math.random().toString(36).slice(2, 8), name: `Simulated device #${idx}`, activated_at: new Date().toISOString() });
    this._demoSaveServer(srv);
    PF.logEvent("license", "simulated device activation (demo mode)");
    return { ok: true };
  },
  async _demoDeactivate(deviceId) {
    const lic = this.license();
    if (!lic) return;
    const srv = this._demoServer();
    const list = srv.devices[lic.token.license_id] || [];
    srv.devices[lic.token.license_id] = list.filter((d) => d.id !== deviceId);
    this._demoSaveServer(srv);
    if (deviceId === this.deviceInfo().id) {
      localStorage.removeItem("pf.license");
      PF.logEvent("license", "deactivated this device");
    } else {
      PF.logEvent("license", "deactivated device " + deviceId);
    }
  },
  _demoActivateSub() {
    const now = Date.now();
    this.saveSubscription({
      status: "active",
      started_at: new Date(now).toISOString(),
      expires_at: new Date(now + this.SUB_DAYS * 86400000).toISOString(),
      last_verified_at: new Date(now).toISOString(),
    });
    PF.logEvent("subscription", "activated (demo mode)");
  },
  simulateExpiry() {
    const sub = this.subscription();
    sub.expires_at = new Date(Date.now() - 1000).toISOString();
    sub.status = "expired";
    this.saveSubscription(sub);
    PF.logEvent("subscription", "expired (simulation)");
  },
};
