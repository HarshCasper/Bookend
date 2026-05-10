// Liveness + metadata fetch. One GET per bookmark, parse OG tags, classify.
//
// Caller must ensure host_permissions <all_urls> is granted before invoking.
// (See viewer.js — we request the optional permission on first scan.)

export async function checkAndSnapshot(url, { timeoutMs = 8000 } = {}) {
  const out = {
    status: null,
    httpStatus: null,
    finalUrl: null,
    ogTitle: null,
    ogDescription: null,
    ogImage: null,
    favicon: null,
    fetchedAt: Date.now(),
    fetchError: null,
  };
  let resp;
  try {
    resp = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      // Keep this conservative; some servers hate aggressive UA strings.
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
  } catch (e) {
    out.status = "unreachable";
    out.fetchError = e.name === "TimeoutError" ? "timeout" : (e.message || String(e));
    return out;
  }

  out.httpStatus = resp.status;
  out.finalUrl = resp.url || url;
  if (resp.status >= 200 && resp.status < 300) {
    out.status = resp.url && resp.url !== url ? "redirect" : "live";
  } else if (resp.status >= 300 && resp.status < 400) {
    out.status = "redirect"; // unlikely with redirect:follow but just in case
  } else {
    out.status = "dead";
  }

  // Best-effort body parse. Skip for non-HTML or huge responses.
  const ctype = resp.headers.get("content-type") || "";
  if (out.status !== "dead" && ctype.includes("html")) {
    try {
      const text = await readBoundedText(resp, 256 * 1024); // 256 KB cap
      const meta = parseHtmlMeta(text, out.finalUrl);
      Object.assign(out, meta);
    } catch (e) {
      // body was unreadable — keep status, leave OG fields null
      out.fetchError = (out.fetchError ? out.fetchError + "; " : "") + "parse: " + (e.message || e);
    }
  }
  return out;
}

async function readBoundedText(resp, maxBytes) {
  // Read up to maxBytes of the body, then cancel. This avoids slurping
  // multi-megabyte pages just to find <head>.
  if (!resp.body) return await resp.text();
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let bytes = 0;
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (bytes >= maxBytes) {
      try { reader.cancel(); } catch {}
      break;
    }
    // Optimization: head usually fits in <16 KB. Bail once </head> seen.
    if (out.length > 1024 && /<\/head\s*>/i.test(out)) break;
  }
  out += decoder.decode();
  return out;
}

function parseHtmlMeta(html, baseUrl) {
  // Extract just the <head> region for cheap parsing.
  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const head = headMatch ? headMatch[1] : html.slice(0, 32 * 1024);

  const result = {
    ogTitle: null,
    ogDescription: null,
    ogImage: null,
    favicon: null,
  };

  // <title>
  const titleMatch = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) result.ogTitle = decodeEntities(titleMatch[1].trim().slice(0, 400));

  // meta tags
  const metaRe = /<meta\b([^>]+)>/gi;
  let m;
  while ((m = metaRe.exec(head)) !== null) {
    const attrs = parseAttrs(m[1]);
    const prop = (attrs.property || attrs.name || "").toLowerCase();
    const content = attrs.content;
    if (!content) continue;
    if (prop === "og:title") result.ogTitle = decodeEntities(content.slice(0, 400));
    else if (prop === "og:description" || prop === "description") {
      if (!result.ogDescription) result.ogDescription = decodeEntities(content.slice(0, 800));
    } else if (prop === "og:image") {
      result.ogImage = absolutize(content, baseUrl);
    }
  }

  // <link rel="icon">
  const linkRe = /<link\b([^>]+)>/gi;
  let candidateIcon = null;
  while ((m = linkRe.exec(head)) !== null) {
    const attrs = parseAttrs(m[1]);
    const rel = (attrs.rel || "").toLowerCase();
    if (rel.includes("icon") && attrs.href) {
      candidateIcon = absolutize(attrs.href, baseUrl);
      if (rel.includes("shortcut") || rel === "icon") break;
    }
  }
  if (!candidateIcon) {
    try {
      const u = new URL(baseUrl);
      candidateIcon = `${u.protocol}//${u.host}/favicon.ico`;
    } catch {}
  }
  result.favicon = candidateIcon;

  return result;
}

function parseAttrs(s) {
  const out = {};
  // Quoted attrs first.
  const re = /(\w[\w:-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s">]+))/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    out[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? "";
  }
  return out;
}

function absolutize(href, base) {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

// Run async tasks with a fixed concurrency, calling progress(done, total).
export async function pool(items, worker, concurrency, onProgress) {
  let i = 0;
  let done = 0;
  const total = items.length;
  const results = new Array(total);
  const runners = new Array(Math.min(concurrency, total)).fill(0).map(async () => {
    while (true) {
      const idx = i++;
      if (idx >= total) return;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (e) {
        results[idx] = { __error: e.message || String(e) };
      }
      done++;
      onProgress?.(done, total);
    }
  });
  await Promise.all(runners);
  return results;
}
