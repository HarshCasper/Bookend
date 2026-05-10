// Walk the chrome.bookmarks tree and produce a flat list of bookmark rows.

export async function readBookmarkTree() {
  return new Promise((resolve) => chrome.bookmarks.getTree(resolve));
}

export function flatten(tree) {
  // Chrome's tree has a single root with children that are the top-level folders
  // ("Bookmarks Bar", "Other Bookmarks", "Mobile Bookmarks"). We want both their
  // titles AND a list of every leaf bookmark with the path that leads to it.
  const folders = [];
  const items = [];
  const walk = (nodes, path) => {
    for (const n of nodes) {
      if (n.url) {
        items.push({
          id: n.id,
          parentId: n.parentId,
          title: n.title || n.url,
          url: n.url,
          dateAdded: n.dateAdded || 0,
          folderPath: path,
          domain: hostnameOf(n.url),
        });
      } else if (n.children) {
        const here = path.concat(n.title ? [n.title] : []);
        if (here.length === 1) folders.push({ id: n.id, title: n.title, count: countLeaves(n) });
        walk(n.children, here);
      }
    }
  };
  walk(tree[0]?.children || [], []);
  return { folders, items };
}

function countLeaves(node) {
  let n = 0;
  const walk = (x) => {
    if (x.url) n++;
    else (x.children || []).forEach(walk);
  };
  walk(node);
  return n;
}

export function hostnameOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export async function removeFromChrome(id) {
  return new Promise((resolve, reject) => {
    chrome.bookmarks.remove(id, () => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      resolve();
    });
  });
}
