// Gemini integration: two-pass categorization (discover taxonomy, then assign).

const ENDPOINT = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

export async function discoverTaxonomy({ apiKey, model, sample, onLog }) {
  const lines = sample.map((b, i) => formatBookmarkLine(i + 1, b));
  const prompt = `You are organizing a personal bookmark library. Below are ${sample.length} representative
bookmarks (title | domain | short description). Propose a coherent two-level taxonomy
that would categorize the FULL library well.

Constraints:
- 4 to 8 top-level categories. Mutually exclusive, broad (e.g., "Tech", "Travel", "Shopping", "Science", "Social", "Reference", "Career").
- 2 to 6 subcategories per top-level. Specific enough to be useful (e.g., under "Tech": ["AWS", "AI/LLMs", "Databases"]).
- Always include "Uncategorized" as one top-level category with an empty subcategory list.
- Output STRICT JSON: { "categories": { "TopLevel": ["Sub1", "Sub2"], ... } }
- No prose, no markdown fences.

Bookmarks:
${lines.join("\n")}`;

  const json = await callGemini({ apiKey, model, prompt, expectJson: true, log: onLog });
  if (!json || typeof json !== "object" || !json.categories) {
    throw new Error("AI returned malformed taxonomy");
  }
  // Normalize.
  const tx = {};
  for (const [top, subs] of Object.entries(json.categories)) {
    tx[String(top).trim()] = Array.isArray(subs) ? subs.map((s) => String(s).trim()).filter(Boolean) : [];
  }
  if (!tx["Uncategorized"]) tx["Uncategorized"] = [];
  return tx;
}

export async function assignBatch({ apiKey, model, taxonomy, batch, onLog }) {
  const taxJson = JSON.stringify({ categories: taxonomy }, null, 2);
  const lines = batch.map((b, i) => formatBookmarkLine(i + 1, b));
  const prompt = `Given this taxonomy:
${taxJson}

For each bookmark below, choose ONE category and ONE subcategory FROM THE TAXONOMY.
- subcategory must be a member of the chosen category's array (or null if the category has no subcategories).
- If you are not at least 0.6 confident, output category="Uncategorized", subcategory=null, confidence=<0.6.
- Output STRICT JSON array, same length and order as input. No prose, no markdown fences.

Schema:
[{"category": "TopLevel", "subcategory": "Sub" | null, "confidence": 0.0-1.0}, ...]

Bookmarks:
${lines.join("\n")}`;

  const json = await callGemini({ apiKey, model, prompt, expectJson: true, log: onLog });
  if (!Array.isArray(json) || json.length !== batch.length) {
    throw new Error(`AI returned wrong-shaped assignment array (got ${Array.isArray(json) ? json.length : typeof json}, expected ${batch.length})`);
  }
  return json.map((r) => ({
    category: typeof r?.category === "string" ? r.category.trim() : "Uncategorized",
    subcategory: typeof r?.subcategory === "string" ? r.subcategory.trim() : null,
    confidence: typeof r?.confidence === "number" ? Math.max(0, Math.min(1, r.confidence)) : 0,
  }));
}

function formatBookmarkLine(n, b) {
  const title = oneLine(b.title || b.ogTitle || "(no title)").slice(0, 140);
  const domain = b.domain || hostnameOf(b.url) || "";
  const desc = oneLine(b.ogDescription || "").slice(0, 200);
  return `${n}. ${title} | ${domain}${desc ? " | " + desc : ""}`;
}

function oneLine(s) {
  return String(s).replace(/\s+/g, " ").trim();
}

function hostnameOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); }
  catch { return null; }
}

// Single Gemini call with backoff on 429/5xx.
async function callGemini({ apiKey, model, prompt, expectJson, log }) {
  const url = ENDPOINT(model) + `?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      // Force JSON output. Saves us from "here's some text and JSON":
      responseMimeType: expectJson ? "application/json" : "text/plain",
    },
  };

  let attempt = 0;
  let lastErr = null;
  while (attempt < 5) {
    attempt++;
    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (e) {
      lastErr = e;
      log?.("network error, retrying: " + (e.message || e));
      await sleep(backoff(attempt));
      continue;
    }
    if (resp.status === 200) {
      const j = await resp.json();
      const text = j?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") ?? "";
      if (!text) throw new Error("Gemini returned empty text");
      if (!expectJson) return text;
      return parseJsonLoose(text);
    }
    if (resp.status === 429 || resp.status >= 500) {
      const detail = await safeText(resp);
      log?.(`Gemini ${resp.status}: ${detail.slice(0, 200)}; backing off`);
      await sleep(backoff(attempt));
      continue;
    }
    // 4xx other than 429 — don't retry.
    const detail = await safeText(resp);
    throw new Error(`Gemini ${resp.status}: ${detail}`);
  }
  throw lastErr || new Error("Gemini call failed after retries");
}

function backoff(attempt) {
  // 1s, 2s, 4s, 8s, 16s with jitter, capped at 30s.
  const base = Math.min(30000, 1000 * 2 ** (attempt - 1));
  return Math.floor(base * (0.5 + Math.random()));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeText(resp) {
  try { return await resp.text(); } catch { return ""; }
}

function parseJsonLoose(s) {
  // Even with responseMimeType=application/json the model occasionally wraps
  // in ```json fences. Strip and parse.
  let t = s.trim();
  if (t.startsWith("```")) {
    t = t.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  }
  try {
    return JSON.parse(t);
  } catch (e) {
    // Last-ditch: find the first { or [ and parse from there.
    const start = t.search(/[\[{]/);
    if (start > 0) {
      try { return JSON.parse(t.slice(start)); } catch {}
    }
    throw new Error("AI response was not JSON: " + t.slice(0, 200));
  }
}

export function pickSampleForDiscovery(bookmarks, max = 200) {
  // Spread across folders/domains so the AI sees representative variety.
  if (bookmarks.length <= max) return bookmarks.slice();
  const buckets = new Map();
  for (const b of bookmarks) {
    const key = b.domain || (b.folderPath?.[0] || "_");
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(b);
  }
  // Round-robin from buckets until we have `max`.
  const queues = Array.from(buckets.values()).map((arr) => arr.slice());
  const out = [];
  while (out.length < max && queues.some((q) => q.length)) {
    for (const q of queues) {
      if (out.length >= max) break;
      if (q.length) out.push(q.shift());
    }
  }
  return out;
}
