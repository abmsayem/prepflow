/* PrepFlow browser companion — core utilities, storage, UI primitives */
"use strict";

const PF = {}; // global namespace
window.PF = PF;

/* ---------- tiny utils ---------- */
PF.$ = (sel, el) => (el || document).querySelector(sel);
PF.$$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));

PF.esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));

PF.uid = () =>
  "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);

PF.sleep = (ms) => new Promise((r) => setTimeout(r, ms));

PF.icon = (name, cls) => `<svg class="ic ${cls || ""}"><use href="#i-${name}"/></svg>`;

PF.fmtBytes = (n) => {
  if (!n && n !== 0) return "—";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(1) + " GB";
};

PF.fmtDate = (ts) => {
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) +
    " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
};

PF.fmtDateOnly = (ts) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

PF.fmtDuration = (ms) => {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

PF.wordCount = (t) => (String(t || "").trim() ? String(t).trim().split(/\s+/).length : 0);

PF.plural = (n, word, pl) => `${n} ${n === 1 ? word : pl || word + "s"}`;

/* SHA-256 (crypto.subtle where available, tiny fallback otherwise) */
PF.sha256 = async (str) => {
  try {
    if (window.crypto && crypto.subtle) {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
      return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
    }
  } catch (e) { /* fall through */ }
  // deterministic non-cryptographic fallback (clearly labeled environments)
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    h1 = (h1 ^ str.charCodeAt(i)) * 16777619 >>> 0;
    h2 = (h2 + str.charCodeAt(i) * (i + 7)) >>> 0;
  }
  const part = (n) => Array.from({ length: 8 }, () => (n = (n * 1103515245 + 12345) >>> 0).toString(16).padStart(8, "0")[0]).join("");
  return (part(h1) + part(h2) + part(h1 ^ h2) + part(h2 * 3)).slice(0, 64);
};

/* ---------- event log ---------- */
PF.logs = [];
PF.logEvent = (type, detail) => {
  const entry = { t: Date.now(), type, detail: detail || "" };
  PF.logs.push(entry);
  if (PF.logs.length > 300) PF.logs.splice(0, PF.logs.length - 300);
  return entry;
};

/* ---------- settings (localStorage) ---------- */
const DEFAULT_SETTINGS = {
  version: 1,
  theme: "auto",            // auto | light | dark
  motion: "auto",           // auto | off
  engine: "sim",            // sim | webspeech | wasm
  language: "en-US",
  audioDeviceId: "",
  autoInsert: true,
  confirmAiSend: true,
  historyEnabled: true,
  retentionDays: 0,         // 0 = keep forever
  cleanup: { whitespace: true, duplicates: true, punctuation: true, capitalization: true, vocabulary: true },
  shortcuts: { dictate: "Alt+D", cancel: "Escape" },
  notepadVisible: true,
  widgetPos: null,          // {x,y}
  widgetExpanded: false,
  widgetHidden: false,
  activeModel: "browser-speech",
  onboardingDone: false,
  onboardingStep: 0,
  aiDisclosureAccepted: false,
  licensing: {
    apiBase: "https://licensing.prepflow.example",  // real service URL; override in Settings
    demoMode: false,                                  // opt-in offline simulation
  },
  sim: { outage: false, downloadFail: false, licenseNetFail: false },
};

PF.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));

PF.saveSettings = () => {
  try { localStorage.setItem("pf.settings.v1", JSON.stringify(PF.settings)); }
  catch (e) { PF.logEvent("warn", "settings persist failed: " + e.message); }
};

PF.loadSettings = () => {
  try {
    const raw = localStorage.getItem("pf.settings.v1");
    if (raw) {
      const s = JSON.parse(raw);
      PF.settings = Object.assign({}, DEFAULT_SETTINGS, s);
      PF.settings.cleanup = Object.assign({}, DEFAULT_SETTINGS.cleanup, s.cleanup || {});
      PF.settings.shortcuts = Object.assign({}, DEFAULT_SETTINGS.shortcuts, s.shortcuts || {});
      PF.settings.sim = Object.assign({}, DEFAULT_SETTINGS.sim, s.sim || {});
      PF.settings.licensing = Object.assign({}, DEFAULT_SETTINGS.licensing, s.licensing || {});
    }
  } catch (e) { PF.logEvent("warn", "settings load failed: " + e.message); }
};

PF.setSetting = (path, value) => {
  const parts = path.split(".");
  let o = PF.settings;
  while (parts.length > 1) { o = o[parts.shift()]; }
  o[parts[0]] = value;
  PF.saveSettings();
};

/* ---------- IndexedDB ---------- */
PF.db = (() => {
  let _db = null;
  const open = () => new Promise((resolve, reject) => {
    if (_db) return resolve(_db);
    if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
    const req = indexedDB.open("prepflow-companion", 2);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("transcriptions")) {
        const s = d.createObjectStore("transcriptions", { keyPath: "id", autoIncrement: true });
        s.createIndex("created_at", "created_at");
        s.createIndex("language", "language");
      }
      if (!d.objectStoreNames.contains("vocabulary")) {
        const s = d.createObjectStore("vocabulary", { keyPath: "id", autoIncrement: true });
        s.createIndex("term_lower", "term_lower");
      }
      if (!d.objectStoreNames.contains("snippets"))
        d.createObjectStore("snippets", { keyPath: "id", autoIncrement: true });
      if (!d.objectStoreNames.contains("profiles"))
        d.createObjectStore("profiles", { keyPath: "id", autoIncrement: true });
      if (!d.objectStoreNames.contains("models"))
        d.createObjectStore("models", { keyPath: "id" });
      if (!d.objectStoreNames.contains("wasmfiles")) {
        // pinned, checksum-verified WASM runtime + model blobs (see 25b-wasm.js)
        d.createObjectStore("wasmfiles", { keyPath: "path" });
      }
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    req.onblocked = () => reject(new Error("IndexedDB blocked"));
  });

  const mode = (store, m, fn) => open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, m);
    const os = tx.objectStore(store);
    let result;
    try { result = fn(os); } catch (e) { reject(e); return; }
    tx.oncomplete = () => resolve(result && "result" in result ? result.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
    // requests that produce values:
    if (result && result.__req) {
      result.__req.onsuccess = () => { result.result = result.__req.result; };
    }
  }));

  const wrap = (req) => ({ __req: req, result: undefined });
  const prom = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  return {
    open,
    available: () => !!window.indexedDB,
    all: (store) => open().then((db) => prom(db.transaction(store).objectStore(store).getAll())),
    get: (store, key) => open().then((db) => prom(db.transaction(store).objectStore(store).get(key))),
    put: (store, obj) => open().then((db) => prom(db.transaction(store, "readwrite").objectStore(store).put(obj))),
    del: (store, key) => open().then((db) => prom(db.transaction(store, "readwrite").objectStore(store).delete(key))),
    clear: (store) => open().then((db) => prom(db.transaction(store, "readwrite").objectStore(store).clear())),
    count: (store) => open().then((db) => prom(db.transaction(store).objectStore(store).count())),
  };
})();

/* in-memory fallback when IndexedDB is unavailable (private mode etc.) */
PF.memstore = { transcriptions: [], vocabulary: [], snippets: [], profiles: [], models: [], _id: 1 };
PF.store = {
  // Once a store's IDB write fails, that store is routed to the
  // in-memory fallback for BOTH reads and writes for the session — a
  // write going to memstore while reads still hit IDB would silently
  // lose data (write/read divergence).
  _broken: {},
  _mem(name) { return PF.memstore[name] || (PF.memstore[name] = []); },
  async all(name) {
    if (PF.db.available() && !this._broken[name]) { try { return await PF.db.all(name); } catch (e) { PF.logEvent("warn", "IDB all failed: " + e.message); } }
    return this._mem(name).slice();
  },
  async get(name, id) {
    if (PF.db.available() && !this._broken[name]) { try { return await PF.db.get(name, id); } catch (e) { PF.logEvent("warn", "IDB get failed: " + e.message); } }
    return this._mem(name).find((x) => x.id === id) || null;
  },
  async put(name, obj) {
    // IDB stores use keyPath "id": an explicit `id: undefined` makes put()
    // throw DataError. Strip it so autoIncrement can assign a key.
    if (obj && obj.id === undefined) delete obj.id;
    if (PF.db.available() && !this._broken[name]) {
      try { return await PF.db.put(name, obj); }
      catch (e) { PF.logEvent("warn", "IDB put failed — falling back to memory for '" + name + "': " + e.message); this._broken[name] = true; }
    }
    const arr = this._mem(name);
    if (obj.id == null) obj.id = PF.memstore._id++;
    const i = arr.findIndex((x) => x.id === obj.id);
    if (i >= 0) arr[i] = obj; else arr.push(obj);
    return obj.id;
  },
  async del(name, id) {
    if (PF.db.available() && !this._broken[name]) { try { await PF.db.del(name, id); } catch (e) { PF.logEvent("warn", "IDB del failed: " + e.message); } }
    const arr = this._mem(name);
    const i = arr.findIndex((x) => x.id === id);
    if (i >= 0) arr.splice(i, 1);
  },
  async clear(name) {
    if (PF.db.available() && !this._broken[name]) { try { await PF.db.clear(name); } catch (e) { PF.logEvent("warn", "IDB clear failed: " + e.message); } }
    PF.memstore[name] = [];
  },
};

/* ---------- theme & motion ---------- */
PF.applyTheme = () => {
  const pref = PF.settings.theme;
  const dark = pref === "dark" || (pref === "auto" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.body.dataset.motion = PF.settings.motion;
  const btn = PF.$("#themeToggle");
  if (btn) btn.innerHTML = PF.icon(dark ? "sun" : "moon");
};

/* ---------- toasts ---------- */
PF.toast = (message, kind, ms) => {
  kind = kind || "info";
  const iconName = { ok: "check", warn: "alert", danger: "alert", info: "info" }[kind] || "info";
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.setAttribute("role", "status");
  el.innerHTML = `${PF.icon(iconName)}<div class="t-msg">${PF.esc(message)}</div>`;
  PF.$("#toastStack").appendChild(el);
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .25s"; }, ms || 3200);
  setTimeout(() => el.remove(), (ms || 3200) + 300);
};

/* ---------- modal & confirm ---------- */
PF.modal = {
  open({ title, body, actions, wide, onOpen }) {
    const root = PF.$("#modalRoot");
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal ${wide ? "modal-lg" : ""}" role="dialog" aria-modal="true" aria-label="${PF.esc(title)}">
        <div class="modal-head">
          <h3>${PF.esc(title)}</h3>
          <button class="btn btn-ghost btn-sm btn-icon x" data-close aria-label="Close">${PF.icon("x")}</button>
        </div>
        <div class="modal-body"></div>
        <div class="modal-foot"></div>
      </div>`;
    const bodyEl = PF.$(".modal-body", overlay);
    if (typeof body === "string") bodyEl.innerHTML = body; else if (body) bodyEl.appendChild(body);
    const foot = PF.$(".modal-foot", overlay);
    (actions || []).forEach((a) => {
      const b = document.createElement("button");
      b.className = "btn " + (a.kind ? "btn-" + a.kind : "");
      if (a.className) b.className += " " + a.className;
      b.innerHTML = (a.icon ? PF.icon(a.icon) : "") + PF.esc(a.label);
      b.addEventListener("click", () => { if (!a.onClick || a.onClick(overlay) !== false) PF.modal.close(); });
      if (a.keepOpen) b.dataset.keep = "1";
      foot.appendChild(b);
    });
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) PF.modal.close(); });
    overlay.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) PF.modal.close(); });
    document.addEventListener("keydown", PF.modal._esc);
    root.appendChild(overlay);
    const focusable = overlay.querySelector("input,textarea,select,button:not(.x)");
    if (focusable && focusable.focus) focusable.focus();
    if (onOpen) onOpen(overlay);
    return overlay;
  },
  close(overlay) {
    // with stacked dialogs (e.g. export-over-confirm), close only the top
    // one — closing everything would strand the underlying confirm promise
    const root = PF.$("#modalRoot");
    const target = overlay || root.lastElementChild;
    if (target) target.remove();
    if (!root.firstChild) document.removeEventListener("keydown", PF.modal._esc);
  },
  _esc(e) {
    if (e.key === "Escape") { e.stopPropagation(); PF.modal.close(); }
  },
  isOpen: () => !!PF.$("#modalRoot").firstChild,
};

PF.confirm = ({ title, message, confirmLabel, danger, extra }) => new Promise((resolve) => {
  PF.modal.open({
    title: title || "Please confirm",
    body: `<div style="font-size:13px;line-height:1.6">${message}${extra || ""}</div>`,
    actions: [
      { label: "Cancel", onClick: () => resolve(false) },
      {
        label: confirmLabel || "Confirm", kind: danger ? "danger" : "primary",
        onClick: () => resolve(true),
      },
    ],
  });
});

/* ---------- clipboard ---------- */
PF.copyText = async (text) => {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch (e) { /* fall through */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch (e) { return false; }
};

/* ---------- download helper ---------- */
PF.downloadFile = (filename, content, mime) => {
  const blob = new Blob([content], { type: mime || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
};

/* ---------- router ---------- */
PF.router = {
  pages: {},
  current: null,
  go(name, opts) {
    const page = PF.router.pages[name];
    if (!page) { PF.router.go("dashboard", opts); return; } // unknown route → dashboard, never a silent no-op
    PF.router.current = name;
    PF.$$("#nav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.page === name));
    PF.$("#topbarTitle").textContent = page.title;
    if (location.hash !== "#" + name) {
      try { history.replaceState(null, "", "#" + name); } catch (e) {}
    }
    const root = PF.$("#pageRoot");
    root.innerHTML = "";
    const sec = document.createElement("section");
    sec.className = "page";
    root.appendChild(sec);
    page.render(sec, opts || {});
    window.scrollTo(0, 0);
  },
  fromHash() {
    const h = (location.hash || "").replace(/^#/, "");
    return PF.router.pages[h] ? h : "dashboard";
  },
};

PF.registerPages = (defs) => { Object.assign(PF.router.pages, defs); };

/* ---------- keyboard shortcuts ---------- */
PF.parseCombo = (str) => {
  const parts = String(str || "").split("+").map((p) => p.trim()).filter(Boolean);
  return {
    alt: parts.some((p) => /alt/i.test(p)),
    ctrl: parts.some((p) => /^ctrl$/i.test(p)),
    meta: parts.some((p) => /^cmd$|^meta$/i.test(p)),
    shift: parts.some((p) => /shift/i.test(p)),
    key: parts.length ? parts[parts.length - 1].toLowerCase() : "",
  };
};

PF.comboFromEvent = (e) => {
  let key = e.key;
  if (key === " ") key = "Space";
  const mods = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.metaKey) mods.push("Cmd");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (["Control", "Meta", "Alt", "Shift"].includes(e.key)) return null; // modifier alone
  const keyName = key.length === 1 ? key.toUpperCase() : (key === " " ? "Space" : key.charAt(0).toUpperCase() + key.slice(1));
  return [...mods, keyName].join("+");
};

PF.matchCombo = (e, comboStr) => {
  const combo = PF.parseCombo(comboStr);
  if (!combo.key) return false;
  const key = e.key === " " ? "Space" : (e.key.length === 1 ? e.key.toUpperCase() : e.key);
  if (key.toLowerCase() !== combo.key.toLowerCase()) return false;
  return e.altKey === combo.alt && e.ctrlKey === combo.ctrl &&
    e.metaKey === combo.meta && e.shiftKey === combo.shift;
};
