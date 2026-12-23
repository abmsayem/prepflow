/* Minimal PF shims so the verified pipeline/vocab engine modules run both
   inside Tauri (backend authoritative) and in a plain browser (mock mode).
   In Tauri mode the Rust backend is the source of truth; in mock mode
   these localStorage stores stand in for it. */
"use strict";
window.PF = window.PF || {};

PF.$ = (sel, el) => (el || document).querySelector(sel);
PF.$$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
PF.esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
PF.icon = (n, c) => `<svg class="ic ${c || ""}"><use href="#i-${n}"/></svg>`;
PF.wordCount = (t) => (String(t || "").trim() ? String(t).trim().split(/\s+/).length : 0);
PF.fmtBytes = (n) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(0) + " KB" : (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB";
PF.fmtDate = (ts) => new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
PF.plural = (n, w) => `${n} ${n === 1 ? w : w + "s"}`;
PF.sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- toast + modal (shared with the companion's patterns) ---------- */
/* Styled replacement for native confirm() — keeps the desktop UI consistent
   with the browser companion's confirm dialogs. */
PF.confirm = ({ title, message, confirmLabel = "Confirm", danger = false }) =>
  new Promise((resolve) => {
    const body = document.createElement("div");
    body.innerHTML = `<p style="margin:0">${PF.esc(message)}</p>`;
    PF.modal.open({
      title, body,
      actions: [
        { label: "Cancel", onClick: () => { resolve(false); } },
        { label: confirmLabel, kind: danger ? "danger" : "primary", onClick: () => { resolve(true); } },
      ],
    });
  });

PF.toast = (message, kind, ms) => {
  kind = kind || "info";
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `${PF.icon(kind === "ok" ? "check" : kind === "danger" || kind === "warn" ? "alert" : "info")}<div>${PF.esc(message)}</div>`;
  PF.$("#toastStack").appendChild(el);
  setTimeout(() => el.remove(), ms || 3200);
};

PF.modal = {
  open({ title, body, actions, wide }) {
    const root = PF.$("#modalRoot");
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal ${wide ? "modal-lg" : ""}" role="dialog" aria-modal="true">
        <div class="modal-head"><h3>${PF.esc(title)}</h3>
          <button class="btn btn-ghost btn-sm x" data-close aria-label="Close">${PF.icon("x")}</button></div>
        <div class="modal-body"></div><div class="modal-foot"></div></div>`;
    const bodyEl = PF.$(".modal-body", overlay);
    if (typeof body === "string") bodyEl.innerHTML = body; else if (body) bodyEl.appendChild(body);
    (actions || []).forEach((a) => {
      const b = document.createElement("button");
      b.className = "btn " + (a.kind ? "btn-" + a.kind : "");
      b.textContent = a.label;
      b.addEventListener("click", () => { if (!a.onClick || a.onClick(overlay) !== false) PF.modal.close(); });
      PF.$(".modal-foot", overlay).appendChild(b);
    });
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) PF.modal.close(); });
    overlay.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) PF.modal.close(); });
    root.appendChild(overlay);
  },
  close() { PF.$("#modalRoot").innerHTML = ""; },
  isOpen: () => !!PF.$("#modalRoot").firstChild,
};

/* ---------- mock settings (browser mode only; Tauri mode reads them but
   the backend stays authoritative) ---------- */
PF.mockSettings = {
  theme: "light", language: "en-US", auto_insert: true, history_enabled: true, retention_days: 0,
  cleanup: { whitespace: true, duplicates: true, punctuation: true, capitalization: true, vocabulary: true },
  hotkey_start_stop: "CmdOrCtrl+Shift+D", hotkey_cancel: "Escape",
  active_model: "whisper-tiny", ai_provider_url: "", onboarding_done: true,
};

/* ---------- mock store: localStorage stand-in for the SQLite backend ---------- */
PF.store = {
  _load(name) {
    try { return JSON.parse(localStorage.getItem("pf.mock." + name) || "[]"); } catch (e) { return []; }
  },
  _save(name, list) { localStorage.setItem("pf.mock." + name, JSON.stringify(list)); },
  async all(name) { return PF.store._load(name); },
  async get(name, id) { return PF.store._load(name).find((x) => x.id === id) || null; },
  async put(name, obj) {
    const list = PF.store._load(name);
    if (obj.id == null) {
      obj.id = (Math.max(0, ...list.map((x) => Number(x.id) || 0)) + 1);
      list.push(obj);
    } else {
      const i = list.findIndex((x) => String(x.id) === String(obj.id));
      if (i >= 0) list[i] = obj; else list.push(obj);
    }
    PF.store._save(name, list);
    return obj.id;
  },
  async del(name, id) {
    PF.store._save(name, PF.store._load(name).filter((x) => String(x.id) !== String(id)));
  },
  async clear(name) { PF.store._save(name, []); },
};
