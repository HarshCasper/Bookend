// Options page: API key entry + scan settings.
// All values live in chrome.storage.local.

const DEFAULTS = {
  apiKey: "",
  livenessConcurrency: 10,
  livenessTimeoutSec: 8,
  aiBatchSize: 20,
  aiConcurrency: 10,
  aiModel: "gemini-2.0-flash",
};

const $ = (id) => document.getElementById(id);

async function load() {
  const saved = await chrome.storage.local.get(DEFAULTS);
  $("apiKey").value = saved.apiKey || "";
  $("livenessConcurrency").value = saved.livenessConcurrency;
  $("livenessTimeoutSec").value = saved.livenessTimeoutSec;
  $("aiBatchSize").value = saved.aiBatchSize;
  $("aiConcurrency").value = saved.aiConcurrency;
  $("aiModel").value = saved.aiModel;
}

function setStatus(node, msg, kind = "") {
  node.textContent = msg;
  node.className = "status" + (kind ? " " + kind : "");
}

async function validateAndSaveKey() {
  const key = $("apiKey").value.trim();
  const status = $("status");
  if (!key) {
    setStatus(status, "Enter a key first.", "warn");
    return;
  }
  setStatus(status, "Validating…");
  try {
    const ok = await pingGemini(key, $("aiModel").value);
    if (!ok.ok) throw new Error(ok.error || "validation failed");
    await chrome.storage.local.set({ apiKey: key });
    setStatus(status, "Saved. Key works.", "ok");
  } catch (e) {
    setStatus(status, "Invalid key: " + (e.message || e), "err");
  }
}

async function pingGemini(apiKey, model) {
  // Tiny generateContent call; if the key is bad we get 400/401/403 quickly.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ parts: [{ text: "ping" }] }],
    generationConfig: { maxOutputTokens: 1, temperature: 0 },
  };
  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, error: "Network error reaching Gemini." };
  }
  if (resp.ok) return { ok: true };
  let detail = "";
  try {
    const j = await resp.json();
    detail = j?.error?.message || "";
  } catch {}
  return { ok: false, error: `${resp.status} ${resp.statusText}${detail ? " — " + detail : ""}` };
}

async function clearKey() {
  await chrome.storage.local.set({ apiKey: "" });
  $("apiKey").value = "";
  setStatus($("status"), "Key cleared.", "ok");
}

async function saveSettings() {
  const settings = {
    livenessConcurrency: clampInt($("livenessConcurrency").value, 1, 50, 10),
    livenessTimeoutSec: clampInt($("livenessTimeoutSec").value, 2, 60, 8),
    aiBatchSize: clampInt($("aiBatchSize").value, 1, 50, 20),
    aiConcurrency: clampInt($("aiConcurrency").value, 1, 20, 10),
    aiModel: $("aiModel").value,
  };
  await chrome.storage.local.set(settings);
  setStatus($("settingsStatus"), "Settings saved.", "ok");
}

function clampInt(v, lo, hi, def) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}

async function wipeData() {
  if (!confirm("Wipe all scanned snapshot data? Your Chrome bookmarks won't be touched.")) return;
  // Drop the IndexedDB used by the viewer.
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase("bookmarks-organizer");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve(); // tolerate; will purge on next open
  });
  setStatus($("wipeStatus"), "Scanned data wiped.", "ok");
}

function toggleVisibility() {
  const i = $("apiKey");
  i.type = i.type === "password" ? "text" : "password";
}

document.addEventListener("DOMContentLoaded", () => {
  load();
  $("save").addEventListener("click", validateAndSaveKey);
  $("clear").addEventListener("click", clearKey);
  $("toggleVis").addEventListener("click", toggleVisibility);
  $("saveSettings").addEventListener("click", saveSettings);
  $("wipeData").addEventListener("click", wipeData);
});
