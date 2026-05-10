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

const PAGE_SIZE = 100;

const state = {
  bookmarks: [],          // all rows from IDB
  taxonomy: null,         // { Tech: ["AWS",...], ... }
  index: [],              // search index
  filter: { type: "all" },// what the sidebar has selected
  searchQuery: "",
  selected: new Set(),    // checked row ids (across pages)
  scanning: false,
  cancelRequested: false,
  page: 1,                // 1-based current page within current view
  sortBy: "title",        // "title" | "newest" | "oldest"
  cachedView: null,       // memoized currentList() result, invalidated on filter/search/sort
  cachedViewKey: "",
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
  invalidateView();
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
      state.page = 1;
      invalidateView();
      renderList();
    }, 150);
  });

  document.getElementById("sortBy").addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    invalidateView();
    renderList();
  });

  document.getElementById("selectAll").addEventListener("change", onSelectAllPage);

  document.getElementById("bulkRecat").addEventListener("click", openRecategorizeDialog);
  document.getElementById("bulkDelete").addEventListener("click", onBulkDelete);
  document.getElementById("bulkExport").addEventListener("click", onBulkExport);

  // Right-click on category tree.
  document.getElementById("catTree").addEventListener("contextmenu", onTreeContextMenu);

  // Dismiss context menu on any outside click / escape.
  document.addEventListener("click", hideContextMenu);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideContextMenu(); });
  window.addEventListener("blur", hideContextMenu);
}

function invalidateView() {
  state.cachedView = null;
  state.cachedViewKey = "";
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
    const item = liItem({
      caret: expanded ? "▾" : "▸",
      label: cat,
      count: catCounts.get(cat) || 0,
      active: state.filter.type === "category" && state.filter.category === cat && !state.filter.subcategory,
      onClick: () => setFilter({ type: "category", category: cat }),
    });
    item.dataset.kind = "category";
    item.dataset.category = cat;
    catTree.appendChild(item);
    if (expanded) {
      const subs = (tx[cat] || []);
      // Also include subcategories that exist in data but not in taxonomy.
      const dataSubs = Array.from(subCounts.keys())
        .filter((k) => k.startsWith(cat + "::"))
        .map((k) => k.slice(cat.length + 2));
      const subList = Array.from(new Set([...subs, ...dataSubs])).filter(Boolean);
      for (const s of subList) {
        const sub = liItem({
          className: "sub",
          label: s,
          count: subCounts.get(cat + "::" + s) || 0,
          active: state.filter.type === "category" && state.filter.category === cat && state.filter.subcategory === s,
          onClick: () => setFilter({ type: "category", category: cat, subcategory: s }),
        });
        sub.dataset.kind = "subcategory";
        sub.dataset.category = cat;
        sub.dataset.subcategory = s;
        catTree.appendChild(sub);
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
  state.page = 1;
  invalidateView();
  renderSidebar();
  renderList();
}

function currentList() {
  // Memoize: filter+search+sort don't change without invalidateView() being called.
  const key = JSON.stringify(state.filter) + "|" + state.searchQuery + "|" + state.sortBy;
  if (state.cachedView && state.cachedViewKey === key) return state.cachedView;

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
  list = applySort(list, state.sortBy);
  state.cachedView = list;
  state.cachedViewKey = key;
  return list;
}

function applySort(list, sortBy) {
  // Dead always pinned to the bottom regardless of sort.
  const arr = list.slice();
  if (sortBy === "newest") {
    arr.sort((a, b) => {
      const aDead = a.status === "dead" ? 1 : 0;
      const bDead = b.status === "dead" ? 1 : 0;
      if (aDead !== bDead) return aDead - bDead;
      return (b.dateAdded || 0) - (a.dateAdded || 0);
    });
  } else if (sortBy === "oldest") {
    arr.sort((a, b) => {
      const aDead = a.status === "dead" ? 1 : 0;
      const bDead = b.status === "dead" ? 1 : 0;
      if (aDead !== bDead) return aDead - bDead;
      return (a.dateAdded || 0) - (b.dateAdded || 0);
    });
  } else {
    arr.sort((a, b) => {
      const aDead = a.status === "dead" ? 1 : 0;
      const bDead = b.status === "dead" ? 1 : 0;
      if (aDead !== bDead) return aDead - bDead;
      return (a.title || "").localeCompare(b.title || "");
    });
  }
  return arr;
}

function pageBounds(total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (state.page > pages) state.page = pages;
  if (state.page < 1) state.page = 1;
  const start = (state.page - 1) * PAGE_SIZE;
  const end = Math.min(total, start + PAGE_SIZE);
  return { pages, start, end };
}

function renderList() {
  const list = currentList();
  document.getElementById("viewCount").textContent = `${list.length} bookmark${list.length === 1 ? "" : "s"}`;
  document.getElementById("viewLabel").textContent = labelForFilter(state.filter);
  document.getElementById("sortBy").value = state.sortBy;

  const ul = document.getElementById("list");
  ul.innerHTML = "";

  const { pages, start, end } = pageBounds(list.length);
  const slice = list.slice(start, end);
  const fragment = document.createDocumentFragment();
  for (const b of slice) {
    fragment.appendChild(rowEl(b));
  }
  ul.appendChild(fragment);

  // Page info + pagination
  const info = document.getElementById("pageInfo");
  if (list.length === 0) {
    info.textContent = "No matches.";
  } else {
    info.textContent = `Showing ${start + 1}–${end} of ${list.length}`;
  }
  renderPagination("paginationBottom", pages);

  // Select-all checkbox state reflects the current page.
  syncSelectAllCheckbox(slice);
  updateBulkBar();
}

function renderPagination(containerId, totalPages) {
  const container = document.getElementById(containerId);
  container.innerHTML = "";
  if (totalPages <= 1) return;

  const cur = state.page;

  const mkBtn = (label, page, opts = {}) => {
    const b = document.createElement("button");
    b.textContent = label;
    if (opts.current) b.classList.add("current");
    if (opts.disabled) b.disabled = true;
    b.addEventListener("click", () => {
      state.page = page;
      renderList();
      // Scroll list to top for the new page.
      document.querySelector(".list-wrap")?.scrollTo({ top: 0 });
    });
    return b;
  };
  const mkGap = () => {
    const s = document.createElement("span");
    s.className = "gap";
    s.textContent = "…";
    return s;
  };

  container.appendChild(mkBtn("‹ Prev", Math.max(1, cur - 1), { disabled: cur === 1 }));

  // Compact page list: 1 ... cur-1 cur cur+1 ... last
  const pages = new Set([1, totalPages, cur, cur - 1, cur + 1]);
  if (totalPages <= 7) {
    for (let p = 1; p <= totalPages; p++) pages.add(p);
  }
  const sortedPages = Array.from(pages).filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b);
  let prev = 0;
  for (const p of sortedPages) {
    if (p - prev > 1) container.appendChild(mkGap());
    container.appendChild(mkBtn(String(p), p, { current: p === cur }));
    prev = p;
  }

  container.appendChild(mkBtn("Next ›", Math.min(totalPages, cur + 1), { disabled: cur === totalPages }));
}

function syncSelectAllCheckbox(pageRows) {
  const cb = document.getElementById("selectAll");
  if (pageRows.length === 0) {
    cb.checked = false;
    cb.indeterminate = false;
    cb.disabled = true;
    return;
  }
  cb.disabled = false;
  let on = 0;
  for (const r of pageRows) if (state.selected.has(r.id)) on++;
  cb.checked = on === pageRows.length;
  cb.indeterminate = on > 0 && on < pageRows.length;
}

function onSelectAllPage(e) {
  const list = currentList();
  const { start, end } = pageBounds(list.length);
  const slice = list.slice(start, end);
  if (e.target.checked) {
    for (const r of slice) state.selected.add(r.id);
  } else {
    for (const r of slice) state.selected.delete(r.id);
  }
  // Re-render only the rows we changed (cheap: re-render the list).
  renderList();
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
    // Keep the page-level select-all checkbox tri-state correct.
    const list = currentList();
    const { start, end } = pageBounds(list.length);
    syncSelectAllCheckbox(list.slice(start, end));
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
// Right-click context menu on category tree
// ───────────────────────────────────────────────────────────────────────────

function onTreeContextMenu(e) {
  const li = e.target.closest("li");
  if (!li || !li.dataset.kind) return;
  e.preventDefault();
  const kind = li.dataset.kind;
  const items = [];
  if (kind === "category") {
    const cat = li.dataset.category;
    items.push({ header: `Category: ${cat}` });
    items.push({
      label: "Rename category…",
      onClick: () => renameCategory(cat),
    });
    items.push({ separator: true });
    items.push({
      label: cat === "Uncategorized"
        ? "Delete (move bookmarks: not allowed for Uncategorized)"
        : `Delete category "${cat}"`,
      danger: true,
      disabled: cat === "Uncategorized",
      onClick: () => deleteCategory(cat),
    });
  } else if (kind === "subcategory") {
    const cat = li.dataset.category;
    const sub = li.dataset.subcategory;
    items.push({ header: `${cat} › ${sub}` });
    items.push({
      label: "Rename subcategory…",
      onClick: () => renameSubcategory(cat, sub),
    });
    items.push({ separator: true });
    items.push({
      label: `Delete subcategory (move ${countSub(cat, sub)} bookmark(s) up to "${cat}")`,
      danger: true,
      onClick: () => deleteSubcategory(cat, sub),
    });
  }
  showContextMenu(e.clientX, e.clientY, items);
}

function showContextMenu(x, y, items) {
  const menu = document.getElementById("ctxMenu");
  menu.innerHTML = "";
  for (const it of items) {
    const li = document.createElement("li");
    if (it.separator) {
      li.className = "ctx-sep";
    } else if (it.header) {
      li.className = "ctx-header";
      li.textContent = it.header;
    } else {
      li.textContent = it.label;
      if (it.danger) li.classList.add("danger");
      if (it.disabled) li.classList.add("disabled");
      if (!it.disabled) {
        li.addEventListener("click", (ev) => {
          ev.stopPropagation();
          hideContextMenu();
          it.onClick?.();
        });
      }
    }
    menu.appendChild(li);
  }
  menu.hidden = false;
  // Position with viewport clamping.
  const rect = menu.getBoundingClientRect();
  const px = Math.min(x, window.innerWidth - rect.width - 8);
  const py = Math.min(y, window.innerHeight - rect.height - 8);
  menu.style.left = px + "px";
  menu.style.top = py + "px";
}

function hideContextMenu() {
  const menu = document.getElementById("ctxMenu");
  menu.hidden = true;
}

function countSub(cat, sub) {
  let n = 0;
  for (const b of state.bookmarks) if (b.category === cat && b.subcategory === sub) n++;
  return n;
}

async function deleteCategory(cat) {
  const affected = state.bookmarks.filter((b) => b.category === cat);
  const ok = confirm(
    `Delete category "${cat}"?\n\n${affected.length} bookmark(s) will move to "Uncategorized".\nThis does NOT delete any bookmarks from Chrome.`
  );
  if (!ok) return;
  const updated = affected.map((b) => ({
    ...b,
    category: "Uncategorized",
    subcategory: null,
    confidence: b.confidence ?? 0,
  }));
  await putBookmarks(updated);

  // Update taxonomy.
  const tx = structuredClone(state.taxonomy || gleanTaxonomyFromData());
  delete tx[cat];
  if (!tx["Uncategorized"]) tx["Uncategorized"] = [];
  state.taxonomy = tx;
  await setMeta("taxonomy", tx);

  // Reflect in-memory.
  for (const u of updated) {
    const i = state.bookmarks.findIndex((x) => x.id === u.id);
    if (i >= 0) state.bookmarks[i] = u;
  }
  // If the user was viewing the deleted category, reset to All.
  if (state.filter.type === "category" && state.filter.category === cat) {
    state.filter = { type: "all" };
    state.page = 1;
  }
  invalidateView();
  render();
  toast(`Deleted "${cat}". Moved ${updated.length} to Uncategorized.`);
}

async function deleteSubcategory(cat, sub) {
  const affected = state.bookmarks.filter((b) => b.category === cat && b.subcategory === sub);
  const ok = confirm(
    `Delete subcategory "${sub}" under "${cat}"?\n\n${affected.length} bookmark(s) will move up to "${cat}" (no subcategory).`
  );
  if (!ok) return;
  const updated = affected.map((b) => ({ ...b, subcategory: null }));
  await putBookmarks(updated);

  const tx = structuredClone(state.taxonomy || gleanTaxonomyFromData());
  if (tx[cat]) tx[cat] = tx[cat].filter((s) => s !== sub);
  state.taxonomy = tx;
  await setMeta("taxonomy", tx);

  for (const u of updated) {
    const i = state.bookmarks.findIndex((x) => x.id === u.id);
    if (i >= 0) state.bookmarks[i] = u;
  }
  if (state.filter.type === "category" && state.filter.category === cat && state.filter.subcategory === sub) {
    state.filter = { type: "category", category: cat };
    state.page = 1;
  }
  invalidateView();
  render();
  toast(`Deleted "${cat} › ${sub}". Moved ${updated.length} up to "${cat}".`);
}

async function renameCategory(cat) {
  const next = prompt(`Rename category "${cat}" to:`, cat);
  if (next == null) return;
  const name = next.trim();
  if (!name || name === cat) return;
  const tx = structuredClone(state.taxonomy || gleanTaxonomyFromData());
  if (tx[name]) {
    if (!confirm(`"${name}" already exists. Merge "${cat}" into "${name}"?`)) return;
    tx[name] = Array.from(new Set([...(tx[name] || []), ...(tx[cat] || [])]));
  } else {
    tx[name] = tx[cat] || [];
  }
  delete tx[cat];
  const affected = state.bookmarks.filter((b) => b.category === cat);
  const updated = affected.map((b) => ({ ...b, category: name }));
  await putBookmarks(updated);
  state.taxonomy = tx;
  await setMeta("taxonomy", tx);
  for (const u of updated) {
    const i = state.bookmarks.findIndex((x) => x.id === u.id);
    if (i >= 0) state.bookmarks[i] = u;
  }
  if (state.filter.type === "category" && state.filter.category === cat) {
    state.filter = { ...state.filter, category: name };
  }
  invalidateView();
  render();
  toast(`Renamed "${cat}" → "${name}".`);
}

async function renameSubcategory(cat, sub) {
  const next = prompt(`Rename subcategory "${sub}" (under "${cat}") to:`, sub);
  if (next == null) return;
  const name = next.trim();
  if (!name || name === sub) return;
  const tx = structuredClone(state.taxonomy || gleanTaxonomyFromData());
  tx[cat] = tx[cat] || [];
  if (!tx[cat].includes(name)) tx[cat].push(name);
  tx[cat] = tx[cat].filter((s) => s !== sub);
  const affected = state.bookmarks.filter((b) => b.category === cat && b.subcategory === sub);
  const updated = affected.map((b) => ({ ...b, subcategory: name }));
  await putBookmarks(updated);
  state.taxonomy = tx;
  await setMeta("taxonomy", tx);
  for (const u of updated) {
    const i = state.bookmarks.findIndex((x) => x.id === u.id);
    if (i >= 0) state.bookmarks[i] = u;
  }
  if (state.filter.type === "category" && state.filter.category === cat && state.filter.subcategory === sub) {
    state.filter = { ...state.filter, subcategory: name };
  }
  invalidateView();
  render();
  toast(`Renamed "${sub}" → "${name}".`);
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
  invalidateView();
  render();
  toast(`Deleted ${ok} from Chrome${fail ? `, ${fail} failed` : ""}.`);
}

// Manual re-categorize: user picks the destination from a dialog. No AI.
function openRecategorizeDialog() {
  if (!state.selected.size) return;
  const dlg = document.getElementById("recatDialog");
  document.getElementById("recatCount").textContent = String(state.selected.size);

  const tx = state.taxonomy || gleanTaxonomyFromData();
  const catSel = document.getElementById("recatCategory");
  const subSel = document.getElementById("recatSubcategory");
  const newCatRow = document.getElementById("newCatRow");
  const newSubRow = document.getElementById("newSubRow");
  const newCatName = document.getElementById("newCatName");
  const newSubName = document.getElementById("newSubName");

  // Build category dropdown.
  catSel.innerHTML = "";
  const cats = Object.keys(tx);
  if (!cats.includes("Uncategorized")) cats.unshift("Uncategorized");
  for (const c of cats) catSel.appendChild(opt(c, c));
  catSel.appendChild(opt("__new__", "+ New category…"));
  catSel.value = cats[0];

  const refreshSubs = () => {
    const cat = catSel.value;
    subSel.innerHTML = "";
    if (cat === "__new__") {
      newCatRow.hidden = false;
      newSubRow.hidden = false;
      newCatName.value = "";
      newSubName.value = "";
      subSel.disabled = true;
      subSel.appendChild(opt("", "(none — set under New subcategory)"));
      return;
    }
    newCatRow.hidden = true;
    newSubRow.hidden = false;
    subSel.disabled = false;
    subSel.appendChild(opt("", "— (no subcategory)"));
    const subs = (tx[cat] || []).slice();
    for (const s of subs) subSel.appendChild(opt(s, s));
    subSel.appendChild(opt("__new__", "+ New subcategory…"));
    subSel.value = "";
    newSubName.value = "";
  };
  catSel.onchange = refreshSubs;
  subSel.onchange = () => {
    const isNew = subSel.value === "__new__";
    newSubRow.hidden = !(isNew || catSel.value === "__new__");
  };
  refreshSubs();

  dlg.returnValue = "";
  dlg.showModal();
  dlg.addEventListener("close", async () => {
    if (dlg.returnValue !== "ok") return;
    const cat = catSel.value;
    const sub = subSel.value;
    let finalCat, finalSub;
    if (cat === "__new__") {
      finalCat = (newCatName.value || "").trim();
      if (!finalCat) { toast("Enter a new category name."); return; }
      const newSub = (newSubName.value || "").trim();
      finalSub = newSub || null;
    } else {
      finalCat = cat;
      if (sub === "__new__") {
        const newSub = (newSubName.value || "").trim();
        if (!newSub) { toast("Enter a new subcategory name."); return; }
        finalSub = newSub;
      } else {
        finalSub = sub || null;
      }
    }
    await applyManualCategory(Array.from(state.selected), finalCat, finalSub);
  }, { once: true });
}

function opt(value, label) {
  const o = document.createElement("option");
  o.value = value;
  o.textContent = label;
  return o;
}

// If we somehow lost taxonomy meta, reconstruct from the data.
function gleanTaxonomyFromData() {
  const tx = {};
  for (const b of state.bookmarks) {
    if (!b.category) continue;
    if (!tx[b.category]) tx[b.category] = [];
    if (b.subcategory && !tx[b.category].includes(b.subcategory)) tx[b.category].push(b.subcategory);
  }
  if (!tx["Uncategorized"]) tx["Uncategorized"] = [];
  return tx;
}

async function applyManualCategory(ids, category, subcategory) {
  const updates = [];
  for (const id of ids) {
    const b = state.bookmarks.find((x) => x.id === id);
    if (!b) continue;
    updates.push({
      ...b,
      category,
      subcategory: subcategory || null,
      confidence: 1, // user-set
      aiAt: Date.now(),
    });
  }
  if (!updates.length) return;
  await putBookmarks(updates);

  // Update taxonomy in meta if we introduced new entries.
  const tx = state.taxonomy ? structuredClone(state.taxonomy) : {};
  if (!tx[category]) tx[category] = [];
  if (subcategory && !tx[category].includes(subcategory)) tx[category].push(subcategory);
  state.taxonomy = tx;
  await setMeta("taxonomy", tx);

  // Reflect in-memory.
  for (const u of updates) {
    const i = state.bookmarks.findIndex((x) => x.id === u.id);
    if (i >= 0) state.bookmarks[i] = u;
  }
  state.selected.clear();
  invalidateView();
  render();
  toast(`Moved ${updates.length} to "${category}${subcategory ? " › " + subcategory : ""}".`);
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
