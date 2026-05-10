// Tiny client-side search. Token-based scoring, good enough for thousands of rows.
// Indexes title + ogTitle + ogDescription + URL host + folder path.

export function buildIndex(bookmarks) {
  const docs = bookmarks.map((b) => {
    const txt = [
      b.title,
      b.ogTitle,
      b.ogDescription,
      b.domain,
      (b.folderPath || []).join(" "),
    ].filter(Boolean).join(" ").toLowerCase();
    return { id: b.id, txt };
  });
  return docs;
}

export function search(index, query) {
  const q = String(query || "").toLowerCase().trim();
  if (!q) return null; // null = "no filter"
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;
  const ids = new Set();
  for (const d of index) {
    let ok = true;
    for (const t of tokens) {
      if (!d.txt.includes(t)) { ok = false; break; }
    }
    if (ok) ids.add(d.id);
  }
  return ids;
}
