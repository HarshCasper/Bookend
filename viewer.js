// Main viewer app. Orchestrates scanning, persists snapshots, and renders the UI.

import {
  putBookmarks, allBookmarks, deleteBookmarks, clearAll,
  getMeta, setMeta, bookmarkCount,
} from "./lib/storage.js";
import { readBookmarkTree, flatten, removeFromChrome, hostnameOf } from "./lib/scanner.js";
import { checkAndSnapshot, pool } from "./lib/liveness.js";
import { discoverTaxonomy, assignBatch, pickSampleForDiscovery } from "./lib/ai.js";
import { buildIndex, search } from "./lib/search.js";

// ───────────────────────────────────────────────────────────────────────────
// State
// ───────────────────────────────────────────────────────────────────────────

const SETTINGS_DEFAULTS = {
  apiKey: "",
  livenessConcurrency: 10,
  livenessTimeoutSec: 8,
  aiBatchSize: 20,
  aiConcurrency: 10,
  aiModel: "gemini-2.0-flash",
};

const state = {
  bookmarks: [],          // all rows from IDB
  taxonomy: null,         // { Tech: ["AWS",...], ... }
  index: [],              // search index
  filter: { type: "all" },// what the sidebar has selected
  searchQuery: "",
  selected: new Set(),    // checked row ids
  scanning: false,
  cancelRequested: false,
};

// ───────────────────────────────────────────────────────────────────────────
// Boot
// ───────────────────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", boot);

async function boot() {
  bindUI();
  await loadFromStorage();
  if (state.bookmarks.length === 0) {
    document.getElementById("empty").hidden = false;
  }
  render();
}

async function loadFromStorage() {
  state.bookmarks = await allBookmarks();
  state.taxonomy = await getMeta("taxonomy");
  state.index = buildIndex(state.bookmarks);
}

// ───────────────────────────────────────────────────────────────────────────
// UI bindings
// ───────────────────────────────────────────────────────────────────────────

function bindUI() {
  document.getElementById("scanBtn").addEventListener("click", onScan);
  document.getElementById("cancelBtn").addEventListener("click", () => { state.cancelRequested = true; });
  document.getElementById("optionsBtn").addEventListener("click", () => chrome.runtime.openOptionsPage());

  const searchInput = document.getElementById("search");
  let searchTimer = null;
  searchInput.addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.searchQuery = e.target.value || "";
      renderList();
    }, 150);
  });

  document.getElementById("bulkRecat").addEventListener("click", onBulkRecategorize);
  document.getElementById("bulkDelete").addEventListener("click", onBulkDelete);
  document.getElementById("bulkExport").addEventListener("click", onBulkExport);
}

// ───────────────────────────────────────────────────────────────────────────
// Settings
// ───────────────────────────────────────────────────────────────────────────

async function readSettings() {
  return await chrome.storage.local.get(SETTINGS_DEFAULTS);
}

// ───────────────────────────────────────────────────────────────────────────
// Scanning
// ───────────────────────────────────────────────────────────────────────────

async function onScan() {
  if (state.scanning) return;
  const settings = await readSettings();
  if (!settings.apiKey) {
    toast("No Gemini API key set. Opening Settings…");
    setTimeout(() => chrome.runtime.openOptionsPage(), 600);
    return;
  }

  // Optional host permission, prompted on first scan.
  const granted = await ensureAllUrlsPermission();
  if (!granted) {
    toast("Permission to read bookmark URLs is required to check liveness. Scan cancelled.");
    return;
  }

  state.scanning = true;
  state.cancelRequested = false;
  setScanUI(true);

  try {
    await runScan(settings);
    await loadFromStorage();
    render();
    toast(`Scan complete. ${state.bookmarks.length} bookmarks indexed.`);
  } catch (e) {
    console.error(e);
    toast("Scan failed: " + (e.message || e));
  } finally {
    state.scanning = false;
    setScanUI(false);
    setProgress(null);
  }
}

async function ensureAllUrlsPermission() {
  return new Promise((resolve) => {
    chrome.permissions.contains({ origins: ["<all_urls>"] }, (has) => {
      if (has) return resolve(true);
      chrome.permissions.request({ origins: ["<all_urls>"] }, (granted) => resolve(!!granted));
    });
  });
}

async function runScan(settings) {
  // Phase 1: read tree
  setProgress({ phase: "Reading Chrome bookmarks…", detail: "", done: 0, total: 0 });
  const tree = await readBookmarkTree();
  const { items } = flatten(tree);
  if (state.cancelRequested) throw new Error("cancelled");
  if (!items.length) throw new Error("No bookmarks found in Chrome.");

  // Wipe IDB so re-scans start clean (decision: full re-scan every time).
  await clearAll();
  // Persist initial skeleton rows so a crash mid-scan still leaves something useful.
  await putBookmarks(items.map((b) => ({
    ...b,
    status: null, httpStatus: null, finalUrl: null,
    ogTitle: null, ogDescription: null, ogImage: null, favicon: null,
    fetchedAt: null, fetchError: null,
    category: null, subcategory: null, confidence: null, aiAt: null,
  })));

  // Phase 2: liveness
  let live = 0, dead = 0, unreachable = 0;
  setProgress({ phase: "Checking liveness", detail: `${items.length} URLs`, done: 0, total: items.length });
  const livenessRows = await pool(
    items,
    async (b) => {
      if (state.cancelRequested) return null;
      const snap = await checkAndSnapshot(b.url, { timeoutMs: settings.livenessTimeoutSec * 1000 });
      if (snap.status === "live" || snap.status === "redirect") live++;
      else if (snap.status === "dead") dead++;
      else if (snap.status === "unreachable") unreachable++;
      return { ...b, ...snap };
    },
    settings.livenessConcurrency,
    (done, total) => setProgress({
      phase: "Checking liveness", detail: `live ${live} · dead ${dead} · unreachable ${unreachable}`,
      done, total,
    })
  );
  if (state.cancelRequested) throw new Error("cancelled");
  // Persist in 200-row chunks to avoid one huge tx.
  await chunkPut(livenessRows.filter(Boolean), 200);

  // Phase 3: AI discovery on a sample
  setProgress({ phase: "Discovering taxonomy", detail: "Asking Gemini for categories…", done: 0, total: 1 });
  const sample = pickSampleForDiscovery(livenessRows.filter(Boolean), 200);
  const taxonomy = await discoverTaxonomy({
    apiKey: settings.apiKey,
    model: settings.aiModel,
    sample,
    onLog: (m) => console.log("[ai/discover]", m),
  });
  await setMeta("taxonomy", taxonomy);
  setProgress({ phase: "Discovering taxonomy", detail: "done", done: 1, total: 1 });

  if (state.cancelRequested) throw new Error("cancelled");

  // Phase 4: AI assignment in batches
  const all = livenessRows.filter(Boolean);
  const batchSize = settings.aiBatchSize;
  const batches = [];
  for (let i = 0; i < all.length; i += batchSize) batches.push(all.slice(i, i + batchSize));

  let aiDone = 0;
  setProgress({ phase: "Categorizing", detail: `${all.length} bookmarks`, done: 0, total: all.length });

  await pool(
    batches,
    async (batch) => {
      if (state.cancelRequested) return;
      let assignments;
      try {
        assignments = await assignBatch({
          apiKey: settings.apiKey,
          model: settings.aiModel,
          taxonomy,
          batch,
          onLog: (m) => console.log("[ai/assign]", m),
        });
      } catch (e) {
        console.warn("[ai/assign] batch failed, leaving uncategorized:", e.message);
        assignments = batch.map(() => ({ category: "Uncategorized", subcategory: null, confidence: 0 }));
      }
      const updated = batch.map((b, i) => ({
        ...b,
        category: assignments[i]?.category || "Uncategorized",
        subcategory: assignments[i]?.subcategory ?? null,
        confidence: assignments[i]?.confidence ?? 0,
        aiAt: Date.now(),
      }));
      await putBookmarks(updated);
      aiDone += batch.length;
      setProgress({ phase: "Categorizing", detail: `${aiDone}/${all.length}`, done: aiDone, total: all.length });
    },
    settings.aiConcurrency,
    null
  );

  await setMeta("lastScan", {
    finishedAt: Date.now(),
    total: all.length,
    live, dead, unreachable,
  });
}

async function chunkPut(rows, size) {
  for (let i = 0; i < rows.length; i += size) {
    await putBookmarks(rows.slice(i, i + size));
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Rendering
// ───────────────────────────────────────────────────────────────────────────

function render() {
  document.getElementById("empty").hidden = state.bookmarks.length > 0;
  renderSidebar();
  renderList();
}

function renderSidebar() {
  // Categories
  const catTree = document.getElementById("catTree");
  catTree.innerHTML = "";
  const catCounts = new Map();
  const subCounts = new Map();
  for (const b of state.bookmarks) {
    if (!b.category) continue;
    catCounts.set(b.category, (catCounts.get(b.category) || 0) + 1);
    if (b.subcategory) {
      const k = b.category + "::" + b.subcategory;
      subCounts.set(k, (subCounts.get(k) || 0) + 1);
    }
  }

  // Always include "All" and "Pending" pseudo-buckets
  const allItem = liItem({
    label: "All bookmarks",
    count: state.bookmarks.length,
    active: state.filter.type === "all",
    onClick: () => setFilter({ type: "all" }),
  });
  catTree.appendChild(allItem);

  const pending = state.bookmarks.filter((b) => !b.category).length;
  if (pending > 0) {
    catTree.appendChild(liItem({
      label: "Pending categorization",
      count: pending,
      active: state.filter.type === "pending",
      onClick: () => setFilter({ type: "pending" }),
    }));
  }

  // Taxonomy-driven categories
  const tx = state.taxonomy || {};
  const seen = new Set();
  const orderedCats = [
    ...Object.keys(tx),
    ...Array.from(catCounts.keys()).filter((c) => !(c in tx)),
  ].filter((c) => {
    if (seen.has(c)) return false;
    seen.add(c);
    return true;
  });
  for (const cat of orderedCats) {
    const expanded = state.filter.category === cat;
    catTree.appendChild(liItem({
      caret: expanded ? "▾" : "▸",
      label: cat,
      count: catCounts.get(cat) || 0,
      active: state.filter.type === "category" && state.filter.category === cat && !state.filter.subcategory,
      onClick: () => setFilter({ type: "category", category: cat }),
    }));
    if (expanded) {
      const subs = (tx[cat] || []);
      // Also include subcategories that exist in data but not in taxonomy.
      const dataSubs = Array.from(subCounts.keys())
        .filter((k) => k.startsWith(cat + "::"))
        .map((k) => k.slice(cat.length + 2));
      const subList = Array.from(new Set([...subs, ...dataSubs])).filter(Boolean);
      for (const s of subList) {
        catTree.appendChild(liItem({
          className: "sub",
          label: s,
          count: subCounts.get(cat + "::" + s) || 0,
          active: state.filter.type === "category" && state.filter.category === cat && state.filter.subcategory === s,
          onClick: () => setFilter({ type: "category", category: cat, subcategory: s }),
        }));
      }
    }
  }

  // Status: dead/unreachable
  const statusTree = document.getElementById("statusTree");
  statusTree.innerHTML = "";
  const liveN = state.bookmarks.filter((b) => b.status === "live" || b.status === "redirect").length;
  const deadN = state.bookmarks.filter((b) => b.status === "dead").length;
  const unrN = state.bookmarks.filter((b) => b.status === "unreachable").length;
  statusTree.appendChild(liItem({
    label: "Live",
    count: liveN,
    active: state.filter.type === "status" && state.filter.value === "live",
    onClick: () => setFilter({ type: "status", value: "live" }),
  }));
  statusTree.appendChild(liItem({
    label: "Dead",
    count: deadN,
    className: "dead",
    active: state.filter.type === "status" && state.filter.value === "dead",
    onClick: () => setFilter({ type: "status", value: "dead" }),
  }));
  if (unrN > 0) {
    statusTree.appendChild(liItem({
      label: "Unreachable",
      count: unrN,
      active: state.filter.type === "status" && state.filter.value === "unreachable",
      onClick: () => setFilter({ type: "status", value: "unreachable" }),
    }));
  }

  // Top domains
  const domainCounts = new Map();
  for (const b of state.bookmarks) {
    if (!b.domain) continue;
    domainCounts.set(b.domain, (domainCounts.get(b.domain) || 0) + 1);
  }
  const topDomains = Array.from(domainCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 30);
  const domainList = document.getElementById("domainList");
  domainList.innerHTML = "";
  for (const [d, n] of topDomains) {
    domainList.appendChild(liItem({
      label: d,
      count: n,
      active: state.filter.type === "domain" && state.filter.value === d,
      onClick: () => setFilter({ type: "domain", value: d }),
    }));
  }
}

function liItem({ label, count, active, onClick, className = "", caret = null }) {
  const li = document.createElement("li");
  if (className) li.className = className;
  if (active) li.classList.add("active");
  if (caret) {
    const c = document.createElement("span");
    c.className = "caret";
    c.textContent = caret;
    li.appendChild(c);
  }
  const lab = document.createElement("span");
  lab.className = "label";
  lab.textContent = label;
  li.appendChild(lab);
  if (count != null) {
    const n = document.createElement("span");
    n.className = "count";
    n.textContent = count;
    li.appendChild(n);
  }
  li.addEventListener("click", onClick);
  return li;
}

function setFilter(f) {
  state.filter = f;
  state.selected.clear();
  renderSidebar();
  renderList();
}

function currentList() {
  let list = state.bookmarks;
  const f = state.filter;
  if (f.type === "category") {
    list = list.filter((b) => b.category === f.category && (!f.subcategory || b.subcategory === f.subcategory));
  } else if (f.type === "status") {
    if (f.value === "live") list = list.filter((b) => b.status === "live" || b.status === "redirect");
    else list = list.filter((b) => b.status === f.value);
  } else if (f.type === "domain") {
    list = list.filter((b) => b.domain === f.value);
  } else if (f.type === "pending") {
    list = list.filter((b) => !b.category);
  }
  if (state.searchQuery) {
    const ids = search(state.index, state.searchQuery);
    if (ids != null) list = list.filter((b) => ids.has(b.id));
  }
  // Sort: dead pinned at bottom, then by title.
  list.sort((a, b) => {
    const aDead = a.status === "dead" ? 1 : 0;
    const bDead = b.status === "dead" ? 1 : 0;
    if (aDead !== bDead) return aDead - bDead;
    return (a.title || "").localeCompare(b.title || "");
  });
  return list;
}

function renderList() {
  const list = currentList();
  document.getElementById("viewCount").textContent = `${list.length} bookmark${list.length === 1 ? "" : "s"}`;
  document.getElementById("viewLabel").textContent = labelForFilter(state.filter);
  const ul = document.getElementById("list");
  ul.innerHTML = "";

  // Render up to 500 rows; older browsers struggle past that.
  const slice = list.slice(0, 500);
  const fragment = document.createDocumentFragment();
  for (const b of slice) {
    fragment.appendChild(rowEl(b));
  }
  ul.appendChild(fragment);

  if (list.length > slice.length) {
    const more = document.createElement("li");
    more.className = "row";
    more.innerHTML = `<span></span><span></span><span class="title muted">${list.length - slice.length} more — narrow with search or pick a category…</span><span></span><span></span>`;
    ul.appendChild(more);
  }

  updateBulkBar();
}

function labelForFilter(f) {
  if (f.type === "all") return "All bookmarks";
  if (f.type === "pending") return "Pending categorization";
  if (f.type === "category") return f.subcategory ? `${f.category} › ${f.subcategory}` : f.category;
  if (f.type === "status") return ({ live: "Live", dead: "Dead", unreachable: "Unreachable" })[f.value] || f.value;
  if (f.type === "domain") return f.value;
  return "";
}

function rowEl(b) {
  const li = document.createElement("li");
  li.className = "row";
  if (state.selected.has(b.id)) li.classList.add("selected");

  // checkbox
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = state.selected.has(b.id);
  cb.addEventListener("change", () => {
    if (cb.checked) state.selected.add(b.id);
    else state.selected.delete(b.id);
    li.classList.toggle("selected", cb.checked);
    updateBulkBar();
  });
  const checkWrap = document.createElement("span");
  checkWrap.className = "check";
  checkWrap.appendChild(cb);
  li.appendChild(checkWrap);

  // favicon
  const fav = document.createElement("span");
  if (b.favicon) {
    const img = document.createElement("img");
    img.className = "favicon";
    img.src = b.favicon;
    img.referrerPolicy = "no-referrer";
    img.onerror = () => { img.replaceWith(faviconFallback(b)); };
    fav.appendChild(img);
  } else {
    fav.appendChild(faviconFallback(b));
  }
  li.appendChild(fav);

  // meta
  const meta = document.createElement("span");
  meta.className = "meta";
  const title = document.createElement("span");
  title.className = "title";
  const a = document.createElement("a");
  a.href = b.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = b.title || b.ogTitle || b.url;
  if (b.ogDescription) a.title = b.ogDescription;
  title.appendChild(a);
  meta.appendChild(title);
  const sub = document.createElement("span");
  sub.className = "sub";
  const dom = document.createElement("span");
  dom.className = "domain";
  dom.textContent = b.domain || "";
  sub.appendChild(dom);
  if (b.folderPath?.length) {
    const fold = document.createElement("span");
    fold.textContent = " · " + b.folderPath.join(" / ");
    sub.appendChild(fold);
  }
  meta.appendChild(sub);
  li.appendChild(meta);

  // badges (status + cat)
  const badges = document.createElement("span");
  badges.className = "badges";
  if (b.status) {
    const s = document.createElement("span");
    s.className = "badge " + b.status.replace(/[^a-z]/g, "");
    s.textContent = b.status === "redirect" ? "live →" : b.status;
    badges.appendChild(s);
  }
  if (b.category) {
    const c = document.createElement("span");
    c.className = "badge cat";
    c.textContent = b.subcategory ? `${b.category} › ${b.subcategory}` : b.category;
    if ((b.confidence ?? 1) < 0.6) c.classList.add("lowconf");
    badges.appendChild(c);
  }
  li.appendChild(badges);

  // open
  const more = document.createElement("span");
  more.className = "more";
  more.textContent = "↗";
  more.title = "Open in new tab";
  more.addEventListener("click", () => window.open(b.url, "_blank", "noopener,noreferrer"));
  more.style.cursor = "pointer";
  more.style.padding = "0 4px";
  li.appendChild(more);

  return li;
}

function faviconFallback(b) {
  const span = document.createElement("span");
  span.className = "favicon-fallback";
  span.title = b.domain || b.url;
  return span;
}

// ───────────────────────────────────────────────────────────────────────────
// Bulk bar + actions
// ───────────────────────────────────────────────────────────────────────────

function updateBulkBar() {
  const bar = document.getElementById("bulkBar");
  const n = state.selected.size;
  bar.hidden = n === 0;
  document.getElementById("bulkCount").textContent = n + " selected";
}

async function onBulkDelete() {
  const ids = Array.from(state.selected);
  if (!ids.length) return;
  if (!confirm(`Delete ${ids.length} bookmark(s) from Chrome? This cannot be undone.`)) return;
  let ok = 0, fail = 0;
  for (const id of ids) {
    try {
      await removeFromChrome(id);
      ok++;
    } catch (e) {
      console.warn("delete failed:", id, e.message);
      fail++;
    }
  }
  await deleteBookmarks(ids);
  state.selected.clear();
  await loadFromStorage();
  render();
  toast(`Deleted ${ok} from Chrome${fail ? `, ${fail} failed` : ""}.`);
}

async function onBulkRecategorize() {
  if (!state.selected.size) return;
  const settings = await readSettings();
  if (!settings.apiKey) { toast("Set a Gemini API key first."); return; }
  if (!state.taxonomy) { toast("No taxonomy yet — run a full scan first."); return; }

  const targets = state.bookmarks.filter((b) => state.selected.has(b.id));
  state.scanning = true;
  setScanUI(true);
  try {
    setProgress({ phase: "Re-categorizing", detail: `${targets.length} bookmarks`, done: 0, total: targets.length });
    const batchSize = settings.aiBatchSize;
    for (let i = 0; i < targets.length; i += batchSize) {
      const batch = targets.slice(i, i + batchSize);
      let assignments;
      try {
        assignments = await assignBatch({
          apiKey: settings.apiKey, model: settings.aiModel,
          taxonomy: state.taxonomy, batch, onLog: () => {},
        });
      } catch (e) {
        toast("AI failed: " + e.message);
        break;
      }
      const updated = batch.map((b, j) => ({
        ...b,
        category: assignments[j]?.category || "Uncategorized",
        subcategory: assignments[j]?.subcategory ?? null,
        confidence: assignments[j]?.confidence ?? 0,
        aiAt: Date.now(),
      }));
      await putBookmarks(updated);
      setProgress({ phase: "Re-categorizing", detail: `${i + batch.length}/${targets.length}`, done: i + batch.length, total: targets.length });
    }
    await loadFromStorage();
    render();
    toast(`Re-categorized ${targets.length}.`);
  } finally {
    state.scanning = false;
    setScanUI(false);
    setProgress(null);
  }
}

async function onBulkExport() {
  const list = currentList();
  document.getElementById("exportCount").textContent = list.length;
  const dlg = document.getElementById("exportDialog");
  dlg.showModal();
  dlg.addEventListener("close", () => {
    const v = dlg.returnValue;
    if (!v || v === "cancel") return;
    if (v === "json") downloadFile("bookmarks.json", JSON.stringify(list, null, 2), "application/json");
    else if (v === "html") downloadFile("bookmarks.html", buildHtmlExport(list), "text/html");
    else if (v === "md") downloadFile("bookmarks.md", buildMdExport(list), "text/markdown");
  }, { once: true });
}

function downloadFile(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildHtmlExport(list) {
  const rows = list.map((b) => {
    const t = escapeHtml(b.title || b.ogTitle || b.url);
    const dom = escapeHtml(b.domain || "");
    const desc = escapeHtml(b.ogDescription || "");
    const cat = b.category ? `${escapeHtml(b.category)}${b.subcategory ? " › " + escapeHtml(b.subcategory) : ""}` : "";
    return `<li><a href="${escapeAttr(b.url)}" target="_blank" rel="noopener">${t}</a><div class="meta"><span class="d">${dom}</span>${cat ? `<span class="c">${cat}</span>` : ""}</div>${desc ? `<p class="desc">${desc}</p>` : ""}</li>`;
  }).join("\n");
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Bookmarks export</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;max-width:780px;margin:32px auto;padding:0 16px;color:#202124}
h1{font-weight:500;font-size:18px}
ul{list-style:none;padding:0}
li{padding:10px 0;border-bottom:1px solid #eee}
a{color:#1a73e8;text-decoration:none}a:hover{text-decoration:underline}
.meta{font-size:12px;color:#5f6368;margin-top:2px}
.meta .c{margin-left:8px;padding:1px 8px;border:1px solid #e0e0e0;border-radius:10px}
.desc{font-size:13px;color:#3c4043;margin:4px 0 0 0}
</style></head>
<body>
<h1>${list.length} bookmarks</h1>
<ul>
${rows}
</ul>
</body></html>`;
}

function buildMdExport(list) {
  // Group by category for legibility.
  const groups = new Map();
  for (const b of list) {
    const k = b.category ? (b.subcategory ? `${b.category} / ${b.subcategory}` : b.category) : "Uncategorized";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(b);
  }
  let out = `# Bookmarks (${list.length})\n\n`;
  for (const [k, arr] of groups) {
    out += `## ${k} (${arr.length})\n\n`;
    for (const b of arr) {
      out += `- [${(b.title || b.ogTitle || b.url).replace(/\|/g, "\\|")}](${b.url})`;
      if (b.domain) out += ` — *${b.domain}*`;
      out += "\n";
    }
    out += "\n";
  }
  return out;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// ───────────────────────────────────────────────────────────────────────────
// Progress / toast / scan UI state
// ───────────────────────────────────────────────────────────────────────────

function setProgress(p) {
  const wrap = document.getElementById("progress");
  if (!p) { wrap.hidden = true; return; }
  wrap.hidden = false;
  document.getElementById("phaseLabel").textContent = p.phase || "";
  document.getElementById("phaseDetail").textContent = p.detail || "";
  if (p.total) {
    const pct = Math.min(100, Math.round((p.done / p.total) * 100));
    document.getElementById("bar").style.width = pct + "%";
    document.getElementById("phaseCount").textContent = `${p.done}/${p.total} (${pct}%)`;
  } else {
    document.getElementById("bar").style.width = "0%";
    document.getElementById("phaseCount").textContent = "";
  }
}

function setScanUI(isScanning) {
  document.getElementById("scanBtn").disabled = isScanning;
  document.getElementById("cancelBtn").hidden = !isScanning;
}

let toastTimer = null;
function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}
