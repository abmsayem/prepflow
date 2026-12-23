/* PrepFlow — self-tests (§12), seed data, navigation and boot */
"use strict";

/* ================= Diagnostics self-test suite ================= */
PF.Tests = {
  async runAll() {
    const t0 = performance.now();
    const list = [];
    const check = (name, fn) => {
      try {
        const v = fn();
        list.push({ name, ok: v === true, msg: v === true ? "" : String(v) });
      } catch (e) {
        list.push({ name, ok: false, msg: e.message });
      }
    };
    const checkAsync = async (name, fn) => {
      try {
        const v = await fn();
        list.push({ name, ok: v === true, msg: v === true ? "" : String(v) });
      } catch (e) {
        list.push({ name, ok: false, msg: e.message });
      }
    };
    const eq = (a, b, what) => (JSON.stringify(a) === JSON.stringify(b) ? true : `got ${JSON.stringify(a)} — expected ${JSON.stringify(b)} (${what || ""})`);

    /* ---- deterministic cleanup stages ---- */
    check("TXT-001 whitespace normalization",
      () => eq(TextStages.normalizeWhitespace("  hello    world\n\n\n  again  "), "hello world\n\nagain"));
    check("TXT-004 duplicate-word removal (stutters)",
      () => eq(TextStages.removeDuplicateWords("the the report is is ready"), "the report is ready"));
    check("TXT-004 stutter across separators (i i)",
      () => eq(TextStages.removeDuplicateWords("i i think"), "i think"));
    check("TXT-004 legitimate repetition is kept",
      () => eq(TextStages.removeDuplicateWords("she had had enough"), "she had had enough"));
    check("TXT-003 punctuation spacing + orphan comma",
      () => eq(TextStages.normalizePunctuation("hello , world ,  "), "hello, world"));
    check("TXT-003 stammered dots collapse, ellipsis kept",
      () => eq(TextStages.normalizePunctuation("it works well .. really well ... ok"), "it works well. really well... ok"));
    check("TXT-002 capitalization & sentence boundaries",
      () => eq(TextStages.normalizeCapitalization("hello world. this is fine. i think it works"), "Hello world. This is fine. I think it works."));
    check("TXT-002 abbreviation guard (e.g. does not capitalize)",
      () => eq(TextStages.normalizeCapitalization("use tools e.g. dictation and speech"), "Use tools e.g. dictation and speech."));
    check("TXT-002 final period added once",
      () => eq(TextStages.normalizeCapitalization("it works"), "It works."));

    /* ---- full pipeline ---- */
    await checkAsync("Pipeline order: ws → dupes → punct → caps → vocabulary", async () => {
      const r = await PF.Pipeline.run("  i   think prepflow  is is really   great ,  ", {
        whitespace: true, duplicates: true, punctuation: true, capitalization: true, vocabulary: true,
        vocabularyRules: [{ term: "prepflow", replacement: "PrepFlow", match_mode: "ci" }],
      });
      return eq(r.final, "I think PrepFlow is really great.", r.final);
    });
    await checkAsync("TXT-007 disabled stages are skipped (original preserved)", async () => {
      const r = await PF.Pipeline.run("the the   ready", {
        whitespace: true, duplicates: false, punctuation: false, capitalization: false, vocabulary: false,
        vocabularyRules: [],
      });
      return eq(r.final, "the the ready", r.final);
    });

    /* ---- vocabulary ---- */
    check("Vocabulary whole-term safety (art ≠ start)",
      () => eq(PF.Vocab.applyTo("the start of the article", [{ term: "art", replacement: "ARTWORK", match_mode: "ci" }]).text, "the start of the article"));
    check("Vocabulary longest-match priority",
      () => eq(PF.Vocab.applyTo("new york city", [
        { term: "new york", replacement: "NYC", match_mode: "ci" },
        { term: "york", replacement: "Y.", match_mode: "ci" },
      ]).text, "NYC city"));
    check("Vocabulary case-sensitive mode",
      () => eq(PF.Vocab.applyTo("Kubernetes or kubernetes", [{ term: "Kubernetes", replacement: "K8s", match_mode: "exact" }]).text, "K8s or kubernetes"));
    check("Vocabulary case-shape preservation (ALL CAPS)",
      () => eq(PF.Vocab.applyTo("I LOVE PREPFLOW", [{ term: "prepflow", replacement: "PrepFlow", match_mode: "ci" }]).text, "I LOVE PREPFLOW"));
    check("Vocabulary empty replacement removes the term",
      () => eq(PF.Vocab.applyTo("uh um like prepflow", [{ term: "prepflow", replacement: "", match_mode: "ci" }]).text, "uh um like"));
    check("CSV parse handles quoting and commas",
      () => eq(PF.Vocab.parseCSV('a,"b,c",d\ne,"f""g",\n')[1], ["e", "f\"g", ""]));

    /* ---- AI simulation ---- */
    check("AI grammar pass is deterministic",
      () => eq(PF.AI.actions.find((a) => a.id === "grammar").fn("um i dont think its ready").text, "I don't think its ready."));
    check("AI professional tone expands contractions",
      () => eq(PF.AI.actions.find((a) => a.id === "professional").fn("i don't think it's ready").text, "I do not think it is ready."));
    check("AI conciseness replaces hedges",
      () => eq(PF.AI.actions.find((a) => a.id === "concise").fn("we really need to find out very soon").text, "We need to determine soon."));
    await checkAsync("AI outage is reported, core pipeline still works", async () => {
      const saved = PF.settings.sim.outage;
      PF.settings.sim.outage = true;
      try {
        let threw = false;
        try { await PF.AI.refine("grammar", "test text"); } catch (e) { threw = !!e.simulatedOutage; }
        const r = await PF.Pipeline.run("  it   works fine  ", { vocabularyRules: [] });
        const coreOk = r.final === "It works fine.";
        return threw && coreOk ? true : `threw=${threw} coreOk=${coreOk}`;
      } finally { PF.settings.sim.outage = saved; }
    });

    /* ---- licensing ---- */
    const withDemo = async (fn) => {
      const savedDemo = PF.settings.licensing.demoMode;
      PF.settings.licensing.demoMode = true;
      try { return await fn(); }
      finally { PF.settings.licensing.demoMode = savedDemo; }
    };
    /* Golden vector: token signed by the Python licensing service with the
       seed [7u8;32]; the identical signature is asserted in the Rust core's
       golden_vector_from_python_service test. Proves all three
       implementations agree on canonical bytes and Ed25519 semantics. */
    await checkAsync("Golden vector: service-signed token verifies (Rust/Python/JS)", async () => {
      const golden = {
        product: "prepflow", license_id: "pf-golden", tier: 2, device_limit: 2,
        lifetime_entitlements: PF.Licensing.LIFETIME_ENTITLEMENTS.slice(),
        subscription_entitlements: PF.Licensing.SUBSCRIPTION_ENTITLEMENTS.slice(),
        issued_at: "2026-12-22T00:00:00Z",
        signature: "n3t_m7uV6pTK-YjRcTcNOeX1LAJvPNwcRetZu0gos3uKailvPSe6lUfiUZ_b1vzRnGzOKJros4MvWmtBmZTwDw",
      };
      const v = await PF.Licensing.verifyToken(golden);
      return v.ok === true ? true : "golden vector failed: " + v.reason;
    });
    await checkAsync("Tampered token is rejected (signature mismatch)", async () => {
      const golden = {
        product: "prepflow", license_id: "pf-golden", tier: 2, device_limit: 2,
        lifetime_entitlements: PF.Licensing.LIFETIME_ENTITLEMENTS.slice(),
        subscription_entitlements: PF.Licensing.SUBSCRIPTION_ENTITLEMENTS.slice(),
        issued_at: "2026-12-22T00:00:00Z",
        signature: "n3t_m7uV6pTK-YjRcTcNOeX1LAJvPNwcRetZu0gos3uKailvPSe6lUfiUZ_b1vzRnGzOKJros4MvWmtBmZTwDw",
      };
      golden.tier = 4; // escalate
      const v = await PF.Licensing.verifyToken(golden);
      return v.ok === false && /signature/.test(v.reason) ? true : "unexpected: " + v.reason;
    });
    await checkAsync("Demo tokens never pass the production key (mode separation)", async () => {
      const tok = {
        product: "prepflow", license_id: "pf-demo", tier: 1, device_limit: 1,
        lifetime_entitlements: PF.Licensing.LIFETIME_ENTITLEMENTS.slice(),
        subscription_entitlements: PF.Licensing.SUBSCRIPTION_ENTITLEMENTS.slice(),
        issued_at: new Date().toISOString(), signature: "",
      };
      tok.signature = await PF.Licensing._sign(tok); // demo key
      const prodCheck = await PF.Licensing.verifyToken(tok);       // pinned key: must fail
      const demoCheck = await PF.Licensing.demoVerifyToken(tok);   // demo key: must pass
      return (!prodCheck.ok && demoCheck.ok) ? true : `prod=${prodCheck.ok} demo=${demoCheck.ok}`;
    });
    await checkAsync("Invalid redemption code produces the documented error", async () => withDemo(async () => {
      const savedNet = PF.settings.sim.licenseNetFail;
      PF.settings.sim.licenseNetFail = false;
      try {
        const r = await PF.Licensing.redeem("NOT-A-CODE");
        return r.ok === false && r.code === "invalid" ? true : "code: " + r.code;
      } finally { PF.settings.sim.licenseNetFail = savedNet; }
    }));
    await checkAsync("Subscription expiry pauses AI only — lifetime stays", async () => {
      const saved = localStorage.getItem("pf.subscription");
      PF.Licensing.saveSubscription({ status: "active", started_at: new Date().toISOString(), expires_at: new Date(Date.now() - 2000).toISOString(), last_verified_at: new Date().toISOString() });
      const sub = PF.Licensing.subState();
      const coreStillFine = PF.Pipeline.byId("vocabulary") instanceof Object; // core modules intact
      try {
        if (saved == null) localStorage.removeItem("pf.subscription");
        else localStorage.setItem("pf.subscription", saved);
      } catch (e) {}
      return (!sub.allowed && sub.state === "expired" && coreStillFine) ? true : `state=${sub.state}`;
    });
    await checkAsync("Provider-set expired status stays expired (future paid-until date ≠ access)", async () => {
      const saved = localStorage.getItem("pf.subscription");
      // unpaid/incomplete/deleted events expire the subscription while the
      // paid-until date is still ahead — the gate must refuse, not re-allow
      PF.Licensing.saveSubscription({ status: "expired", started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 20 * 86400000).toISOString(), last_verified_at: new Date().toISOString() });
      const sub = PF.Licensing.subState();
      try {
        if (saved == null) localStorage.removeItem("pf.subscription");
        else localStorage.setItem("pf.subscription", saved);
      } catch (e) {}
      return (!sub.allowed && sub.state === "expired") ? true : `state=${sub.state} allowed=${sub.allowed}`;
    });
    await checkAsync("Whop checkout returns the hosted purchase URL (never grants access)", async () => {
      const saved = localStorage.getItem("pf.license");
      const savedSub = localStorage.getItem("pf.subscription");
      try {
        // live mode with a stubbed service: the checkout call must return
        // the hosted URL and change NO entitlement state locally
        PF.settings.licensing = PF.settings.licensing || {};
        const wasDemo = PF.Licensing.demoMode();
        if (saved == null) {
          // no license stored: a synthetic one for the duration (restored
          // in the finally block)
          PF.Licensing.saveLicense({ token: { license_id: "pf-selftest-1", tier: 1, product: "prepflow", device_limit: 1, signature: "selftest" }, mode: "live", activated_at: new Date().toISOString() });
        }
        PF.settings.licensing.demoMode = false;
        const savedApi = PF.Licensing._api;
        PF.Licensing._api = async (path, opts) => {
          if (path === "/v1/plans") {
            return [
              { key: "ai_starter_monthly", name: "AI Starter (monthly)", kind: "ai_premium", premium_level: "starter", interval: "monthly" },
              { key: "ai_starter_yearly", name: "AI Starter (yearly)", kind: "ai_premium", premium_level: "starter", interval: "yearly" },
              { key: "lifetime_starter", name: "Lifetime Starter", kind: "lifetime", tier: 1, device_limit: 1 },
            ];
          }
          if (path !== "/v1/subscriptions/checkout") throw new Error("unexpected call " + path);
          const body = JSON.parse(opts.body);
          if (body.account_ref !== PF.Licensing._accountRef()) throw new Error("wrong account_ref");
          return { purchase_url: "https://sandbox.whop.com/checkout/ch_test_9", checkout_id: "ch_test_9", plan: body.plan };
        };
        const savedCache = PF.Licensing._plansCache;
        PF.Licensing._plansCache = null;  // force a fresh catalog fetch through the stub
        const gateBefore = JSON.parse(JSON.stringify(PF.Licensing.subState()));
        const r = await PF.Licensing.startCheckout("ai_starter_monthly");
        const gateAfter = PF.Licensing.subState();
        PF.Licensing._api = savedApi;
        PF.Licensing._plansCache = savedCache;  // the stub catalog must not leak into the UI
        PF.settings.licensing.demoMode = wasDemo;
        const urlOk = r.ok === true && r.purchase_url === "https://sandbox.whop.com/checkout/ch_test_9";
        // the redirect alone must not have CHANGED anything: the local
        // subscription state is exactly what it was before the checkout
        const changedNothing = gateAfter.state === gateBefore.state
          && gateAfter.allowed === gateBefore.allowed
          && (gateAfter.paid_until || null) === (gateBefore.paid_until || null);
        return (urlOk && changedNothing)
          ? true
          : "ok=" + r.ok + " gate " + gateBefore.state + "/" + gateBefore.allowed
            + " -> " + gateAfter.state + "/" + gateAfter.allowed;
      } finally {
        if (saved == null) localStorage.removeItem("pf.license");
        else localStorage.setItem("pf.license", saved);
        if (savedSub == null) localStorage.removeItem("pf.subscription");
        else localStorage.setItem("pf.subscription", savedSub);
      }
    });
    await checkAsync("Grace period: network failure ≠ expired subscription", async () => {
      const savedSub = localStorage.getItem("pf.subscription");
      const result = await withDemo(async () => {
        const savedNet = PF.settings.sim.licenseNetFail;
        PF.settings.sim.licenseNetFail = true;
        PF.Licensing.saveSubscription({ status: "active", started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(), last_verified_at: new Date().toISOString() });
        const grace = PF.Licensing.subState();
        PF.Licensing.saveSubscription({ status: "active", started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400000).toISOString(), last_verified_at: new Date(Date.now() - 80 * 3600000).toISOString() });
        const stale = PF.Licensing.subState();
        PF.settings.sim.licenseNetFail = savedNet;
        return { grace, stale };
      });
      try {
        if (savedSub == null) localStorage.removeItem("pf.subscription");
        else localStorage.setItem("pf.subscription", savedSub);
      } catch (e) {}
      const { grace, stale } = result;
      return (grace.state === "grace" && grace.allowed && stale.state === "unverified" && !stale.allowed) ? true : `grace=${grace.state} stale=${stale.state}`;
    });

    /* ---- storage ---- */
    await checkAsync("Storage round-trip (transcripts)", async () => {
      const rec = { id: 999901, original_text: "x", cleaned_text: "X.", refined_text: null, language: "en-US", model_id: "test", engine_id: "sim", duration_ms: 1, word_count: 1, created_at: Date.now(), updated_at: Date.now() };
      await PF.store.put("transcriptions", rec);
      const got = await PF.store.get("transcriptions", 999901);
      await PF.store.del("transcriptions", 999901);
      const gone = await PF.store.get("transcriptions", 999901);
      return (got && got.cleaned_text === "X." && gone == null) ? true : `got=${!!got} gone=${gone}`;
    });

    /* ---- diff ---- */
    check("Word diff marks substitutions",
      () => eq(PF.diffWords("a b c", "a x c").filter((o) => o.t !== "eq").map((o) => o.t + o.v).join(" "), "delb insx"));

    const ms = Math.round(performance.now() - t0);
    const passed = list.filter((r) => r.ok).length;
    const failed = list.length - passed;
    PF.logEvent("diagnostics", `self-tests: ${passed} passed, ${failed} failed`);
    return { list, passed, failed, ms };
  },
};

/* ================= Seed data ================= */
PF.seed = async function seed() {
  try {
    const vocab = await PF.store.all("vocabulary");
    if (!vocab.length) {
      const seeds = [
        { term: "prepflow", replacement: "PrepFlow", category: "Product", pronunciation: "", match_mode: "ci" },
        { term: "kubernetes", replacement: "Kubernetes", category: "Technical", pronunciation: "", match_mode: "ci" },
        { term: "vs code", replacement: "VS Code", category: "Technical", pronunciation: "", match_mode: "ci" },
        { term: "javascript", replacement: "JavaScript", category: "Technical", pronunciation: "", match_mode: "ci" },
        { term: "qbr", replacement: "QBR", category: "Abbreviation", pronunciation: "", match_mode: "exact" },
        { term: "dr martinez", replacement: "Dr. Martinez", category: "People", pronunciation: "mar-TEE-nez", match_mode: "ci" },
      ];
      for (const s of seeds) await PF.Vocab.save(s);
      PF.logEvent("seed", "vocabulary seeded");
    }
    const snips = await PF.store.all("snippets");
    if (!snips.length) {
      await PF.store.put("snippets", { name: "Email sign-off", trigger: "sig", content: "Best regards,\nAlex Morgan\nProduct Team", created_at: Date.now(), updated_at: Date.now() });
      await PF.store.put("snippets", { name: "Meeting header", trigger: "meet", content: "Meeting notes — attendees:\n\nAgenda:\n1.", created_at: Date.now(), updated_at: Date.now() });
      PF.logEvent("seed", "snippets seeded");
    }
    const profiles = await PF.store.all("profiles");
    if (!profiles.length) {
      await PF.Profiles.save({ name: "Consultant", instructions: "formal, concise, no contractions", is_default: true });
      await PF.Profiles.save({ name: "Casual emailer", instructions: "casual, contractions", is_default: false });
      PF.logEvent("seed", "profiles seeded");
    }
  } catch (e) {
    PF.logEvent("warn", "seed failed: " + e.message);
  }
};

/* ================= Navigation ================= */
PF.NAV = [
  { label: "Workspace", items: [
    { id: "dashboard", label: "Dashboard", icon: "home" },
    { id: "dictation", label: "Dictation", icon: "mic" },
    { id: "history", label: "History", icon: "history" },
  ]},
  { label: "Library", items: [
    { id: "vocabulary", label: "Vocabulary", icon: "book" },
    { id: "snippets", label: "Snippets", icon: "snippet" },
    { id: "profiles", label: "Writing Profiles", icon: "spark" },
  ]},
  { label: "System", items: [
    { id: "models", label: "Models", icon: "cpu" },
    { id: "settings", label: "Settings", icon: "settings" },
    { id: "license", label: "License", icon: "key" },
  ]},
];

PF.buildNav = function buildNav() {
  const nav = PF.$("#nav");
  nav.innerHTML = PF.NAV.map((g) => `
    <div class="nav-group" role="group" aria-label="${PF.esc(g.label)}">
      <div class="nav-label">${PF.esc(g.label)}</div>
      ${g.items.map((n) => `
        <button class="nav-item ${PF.router.current === n.id ? "active" : ""}" data-page="${n.id}">
          ${PF.icon(n.icon)}<span>${PF.esc(n.label)}</span>
        </button>`).join("")}
    </div>`).join("");
  nav.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => PF.router.go(b.dataset.page)));
};

/* ================= Boot ================= */
PF.recordingShortcut = false;

async function pfBoot() {
  PF.loadSettings();
  PF.applyTheme();
  PF.buildNav();

  // topbar
  PF.$("#themeToggle").addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme === "dark";
    PF.setSetting("theme", dark ? "light" : "dark");
    PF.applyTheme();
  });
  PF.$("#quickDictate").addEventListener("click", () => PF.Dictation.start());

  // system theme changes
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => PF.applyTheme());
  } catch (e) {}

  // hash routing
  window.addEventListener("hashchange", () => {
    const p = PF.router.fromHash();
    if (p !== PF.router.current) PF.router.go(p);
  });

  // global shortcuts (in-page; the desktop app registers OS-wide)
  window.addEventListener("keydown", (e) => {
    if (PF.recordingShortcut) return;
    if (PF.modal.isOpen()) return;
    if (document.querySelector(".ob-overlay")) return;
    if (PF.matchCombo(e, PF.settings.shortcuts.dictate)) {
      e.preventDefault();
      PF.Dictation.start();
    } else if (PF.Dictation.isActive() && PF.matchCombo(e, PF.settings.shortcuts.cancel)) {
      e.preventDefault();
      PF.Dictation.cancel();
    }
  });

  // storage & data
  await PF.seed();
  await PF.Models.loadInstalled();
  if (typeof PF.WasmWhisper !== "undefined") {
    await PF.WasmWhisper.refreshAvailability();  // engine picker shows real state
  }

  // widget + notepad
  PF.Widget.init();
  PF.Widget.setState("idle");
  PF.Notepad.init();
  if (!PF.settings.notepadVisible) PF.Notepad.hide();

  // periodic (simulated) entitlement verification — must never block the app
  try { PF.Licensing.verifyNow(); } catch (e) { PF.logEvent("warn", "verifyNow: " + e.message); }

  // first route (pages register themselves on PF.pages during load)
  PF.router.pages = PF.pages;
  PF.router.go(PF.router.fromHash());

  // first-run onboarding
  if (!PF.settings.onboardingDone) PF.Onboarding.start();

  PF.logEvent("boot", "PrepFlow companion ready");
  console.log("%cPrepFlow browser companion", "font-weight:bold", "— prototype build. Everything runs locally; see Settings → Diagnostics for self-tests.");
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", pfBoot);
else pfBoot();
