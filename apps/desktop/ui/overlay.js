/* PrepFlow overlay — the floating dictation widget (UX-001..008, §6.2).
   Renders the nine states driven by `pf://state` events from Rust, keeps
   the last result available for review + copy when insertion was not
   safe (INS-004/005), and polls the microphone level while recording. */
"use strict";

const hasTauri = typeof window.__TAURI__ !== "undefined" ||
  typeof window.__TAURI_INTERNALS__ !== "undefined";
const api = () => (window.__TAURI__ || window.__TAURI_INTERNALS__);
const invoke = (cmd, args) => {
  const a = api();
  const core = a.core || a;
  return core.invoke(cmd, args || {});
};

const TITLES = {
  idle: "Ready", recording: "Recording", processing: "Transcribing…",
  refining: "Refining…", inserting: "Inserting…", success: "Done",
  error: "Error", cancelled: "Cancelled", permission: "Microphone needed",
};

let lastResult = "";
let levelTimer = null;

function render(state, message) {
  const w = document.getElementById("widget");
  const title = document.getElementById("wTitle");
  const sub = document.getElementById("wSub");
  const actions = document.getElementById("wActions");
  const review = document.getElementById("review");
  w.dataset.state = state;
  title.textContent = TITLES[state] || state;
  sub.textContent = message || "";

  actions.innerHTML = "";
  const btn = (act, icon, titleText, rec) => {
    const b = document.createElement("button");
    b.className = "w-btn" + (rec ? " rec" : "");
    b.title = titleText;
    b.innerHTML = `<svg class="ic"><use href="#i-${icon}"/></svg>`;
    b.addEventListener("click", () => action(act));
    actions.appendChild(b);
  };

  if (state === "recording") {
    btn("stop", "stop", "Stop and process", true);
    btn("cancel", "x", "Cancel — nothing is inserted");
    startLevelMeter();
  } else if (state === "success" && lastResult) {
    btn("copy", "copy", "Copy last result");
    setTimeout(() => { if (w.dataset.state === "success") render("idle"); }, 2600);
  } else if (state === "error" || state === "cancelled") {
    setTimeout(() => { if (w.dataset.state === state) render("idle"); }, 2600);
  } else {
    stopLevelMeter();
  }
}

function action(act) {
  if (!hasTauri) return;
  if (act === "stop") invoke("dictate_stop");
  else if (act === "cancel") invoke("dictate_cancel");
  else if (act === "copy") copyLast();
}

async function copyLast() {
  if (!lastResult) return;
  try { await navigator.clipboard.writeText(lastResult); setSub("copied ✓"); }
  catch (e) { showReview(); }
}

function setSub(text) { document.getElementById("wSub").textContent = text; }

/* The overlay window is 84 px tall; the review panel lives below it. In the
   desktop app the window must grow to reveal it (mock preview just shows it). */
async function resizeOverlay(heightPx) {
  if (!hasTauri) return;
  try {
    const t = window.__TAURI__;
    const win = t.window.getCurrentWindow();
    await win.setSize(new t.dpi.LogicalSize(340, heightPx));
  } catch (e) { /* non-fatal */ }
}

function showReview() {
  const review = document.getElementById("review");
  if (!lastResult) return;
  review.classList.add("show");
  resizeOverlay(300);
  review.innerHTML = `
    <div style="font-weight:650;margin-bottom:4px">Review — the target changed, so nothing was typed</div>
    ${escapeHtml(lastResult)}
    <div class="row">
      <button class="w-btn" id="rvCopy" title="Copy">${svgIcon("copy")}</button>
      <button class="w-btn" id="rvInsert" title="Type into the focused app">${svgIcon("mic")}</button>
      <button class="w-btn" id="rvClose" title="Dismiss">${svgIcon("x")}</button>
    </div>`;
  document.getElementById("rvCopy").addEventListener("click", copyLast);
  document.getElementById("rvClose").addEventListener("click", () => { review.classList.remove("show"); resizeOverlay(84); });
  document.getElementById("rvInsert").addEventListener("click", async () => {
    if (!hasTauri) return;
    try {
      await invoke("insert_text_now", { text: lastResult });
      review.classList.remove("show");
      render("success", "typed into the focused app");
    } catch (e) { setSub(e.message || e); }
  });
}

function svgIcon(name) { return `<svg class="ic"><use href="#i-${name}"/></svg>`; }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function startLevelMeter() {
  stopLevelMeter();
  const meter = document.createElement("div");
  meter.className = "meter";
  meter.innerHTML = `<div class="meter-fill" id="lvl"></div>`;
  const title = document.getElementById("wSub");
  title.after(meter);
  if (!hasTauri) return;
  levelTimer = setInterval(async () => {
    try {
      const peak = await invoke("mic_level");
      const bar = document.getElementById("lvl");
      if (bar) bar.style.width = Math.min(100, Math.round(peak * 140)) + "%";
    } catch (e) { stopLevelMeter(); }
  }, 120);
}
function stopLevelMeter() {
  if (levelTimer) clearInterval(levelTimer), (levelTimer = null);
  document.querySelector(".meter")?.remove();
}

// ---- theme follows the main window's setting (read at load) -----------
(async () => {
  if (!hasTauri) { render("idle", ""); return; }
  try {
    const event = (api().event) || null;
    const listen = event && event.listen;
    if (listen) {
      await listen("pf://state", (e) => {
        const { state, message } = e.payload || {};
        render(state, message || "");
      });
      await listen("pf://result", (e) => {
        const p = e.payload || {};
        lastResult = p.final || "";
        // target changed → present for review instead of pasting blind
        if (p.inserted === false && lastResult) setTimeout(showReview, 150);
      });
    }
    const settings = await invoke("settings_get");
    document.documentElement.dataset.theme = settings.theme === "dark" ? "dark" : "light";
  } catch (e) {
    render("idle", "");
  }
  render("idle", "");
})();
