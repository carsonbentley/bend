// Reads a user's Arc data so Bend can recreate it: spaces, pinned tabs and
// folders, today's tabs, favorites, and browsing history.
//
// Two sources:
//  - Arc's own files on this Mac (best): StorableSidebar.json for the sidebar,
//    and the Chromium History database for history.
//  - The Markdown file from Arc > Settings > Advanced > Export Data, for when
//    Arc's folder is gone. It has URLs only, no titles or history.
//
// Every parser returns the same shape:
//   { spaces: [{ name, pinned: [Node], today: [Tab] }], favorites: [Tab], history: [Entry] }
//   Node = { title, url } | { folder, children: [Node] }

const fs = require('fs');
const os = require('os');
const path = require('path');

const ARC_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Arc');

function arcPaths(dir = ARC_DIR) {
  return {
    dir,
    sidebar: path.join(dir, 'StorableSidebar.json'),
    history: path.join(dir, 'User Data', 'Default', 'History'),
  };
}

function findArc(dir = ARC_DIR) {
  const p = arcPaths(dir);
  return fs.existsSync(p.sidebar) ? p : null;
}

// Arc stores many maps as flat arrays that alternate key and value:
// ["id1", {…}, "id2", {…}]. Accept that, plain objects, or arrays of objects.
function entries(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const v = value[i];
      if (typeof v === 'string' && value[i + 1] && typeof value[i + 1] === 'object') {
        out.push([v, value[i + 1]]);
        i++;
      } else if (v && typeof v === 'object' && v.id) {
        out.push([v.id, v]);
      }
    }
    return out;
  }
  if (typeof value === 'object') return Object.entries(value);
  return [];
}

// Find the container that holds spaces and items. Arc keeps a {"global":{}}
// marker before it; fall back to any container that has both.
function mainContainer(json) {
  const containers = json?.sidebar?.containers || json?.containers || [];
  const globalAt = containers.findIndex((c) => c && typeof c === 'object' && 'global' in c);
  if (globalAt !== -1 && containers[globalAt + 1]?.items) return containers[globalAt + 1];
  return containers.find((c) => c && c.items && c.spaces) || null;
}

function tabOf(item) {
  const tab = item?.data?.tab;
  if (!tab) return null;
  const url = tab.savedURL || tab.url;
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return { title: item.title || tab.savedTitle || url, url };
}

function parseSidebar(json) {
  const container = mainContainer(json);
  if (!container) throw new Error('This StorableSidebar.json has no spaces in it.');
  const items = new Map(entries(container.items));

  const childrenOf = (id) => {
    const item = items.get(id);
    let ids = item?.childrenIds;
    if (!Array.isArray(ids) || !ids.length) {
      ids = [...items.values()].filter((i) => i.parentID === id).map((i) => i.id);
    }
    return ids.map((cid) => items.get(cid)).filter(Boolean);
  };

  const toNodes = (parentId, depth = 0) => {
    const nodes = [];
    for (const item of childrenOf(parentId)) {
      const tab = tabOf(item);
      if (tab) nodes.push(tab);
      else if (depth < 8 && (item.data?.list || item.title)) {
        const children = toNodes(item.id, depth + 1);
        if (children.length) nodes.push({ folder: item.title || 'Folder', children });
      }
    }
    return nodes;
  };
  const flatTabs = (nodes) => nodes.flatMap((n) => (n.folder ? flatTabs(n.children) : [n]));

  const spaces = [];
  let unnamed = 0;
  for (const [, space] of entries(container.spaces)) {
    if (!space || typeof space !== 'object') continue;
    // containerIDs alternates a marker ("pinned" / "unpinned") and an item id.
    const ids = space.containerIDs || space.newContainerIDs || [];
    let pinnedId = null;
    let unpinnedId = null;
    for (let i = 0; i < ids.length - 1; i++) {
      const marker = ids[i];
      const name = typeof marker === 'string' ? marker : marker && Object.keys(marker)[0];
      if (name === 'pinned' && typeof ids[i + 1] === 'string') pinnedId = ids[i + 1];
      if (name === 'unpinned' && typeof ids[i + 1] === 'string') unpinnedId = ids[i + 1];
    }
    spaces.push({
      name: space.title || `Space ${++unnamed}`,
      pinned: pinnedId ? toNodes(pinnedId) : [],
      today: unpinnedId ? flatTabs(toNodes(unpinnedId)) : [],
    });
  }

  // Favorites (the icon grid at the top) live in the top-apps containers.
  const favorites = [];
  for (const id of container.topAppsContainerIDs || []) {
    if (typeof id === 'string') favorites.push(...flatTabs(toNodes(id)));
  }

  return { spaces, favorites: dedupe(favorites), history: [] };
}

// Arc's Markdown export: "# Space", then "## Section" headings with "- url"
// lists. A URL listed under Favorites in every space is a global favorite;
// other Favorites entries become pinned tabs, and other sections become folders.
function parseMarkdown(text) {
  const spaces = [];
  let space = null;
  let section = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    let m;
    if ((m = line.match(/^#\s+(.+)$/))) {
      space = { name: m[1].trim(), sections: [] };
      spaces.push(space);
      section = null;
    } else if ((m = line.match(/^##\s+(.+)$/)) && space) {
      section = { name: m[1].trim(), urls: [] };
      space.sections.push(section);
    } else if ((m = line.match(/^[-*]\s+(?:\[([^\]]*)\]\()?\s*(https?:\/\/[^\s)]+)\)?/i)) && space) {
      if (!section) {
        section = { name: 'Favorites', urls: [] };
        space.sections.push(section);
      }
      section.urls.push({ url: m[2], title: m[1] || null });
    }
  }
  if (!spaces.length) throw new Error('This file doesn’t look like an Arc export.');

  const favLists = spaces.map((s) => new Set(s.sections.filter((x) => /^favorites$/i.test(x.name)).flatMap((x) => x.urls.map((u) => u.url))));
  const everywhere = [...(favLists[0] || [])].filter((u) => favLists.every((set) => set.has(u)));
  const global = spaces.length > 1 ? new Set(everywhere) : new Set();

  const tab = ({ url, title }) => ({ url, title: title || prettyUrl(url) });
  return {
    spaces: spaces.map((s) => ({
      name: s.name,
      pinned: s.sections.flatMap((sec) => {
        const tabs = sec.urls.filter((u) => !global.has(u.url)).map(tab);
        if (/^favorites$/i.test(sec.name)) return tabs;
        return tabs.length ? [{ folder: sec.name, children: tabs }] : [];
      }),
      today: [],
    })),
    favorites: [...global].map((url) => tab({ url })),
    history: [],
  };
}

// Chromium stores times as microseconds since 1601-01-01.
const WEBKIT_EPOCH_OFFSET_MS = 11644473600000;

function readHistory(file, { limit = 5000 } = {}) {
  if (!fs.existsSync(file)) return [];
  // Arc may hold the database open; read a copy.
  const tmp = path.join(os.tmpdir(), `bend-arc-history-${process.pid}-${Date.now()}.db`);
  fs.copyFileSync(file, tmp);
  for (const ext of ['-wal', '-shm']) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, tmp + ext);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(tmp, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT url, title, (last_visit_time / 1000 - ${WEBKIT_EPOCH_OFFSET_MS}) AS t FROM urls
         WHERE hidden = 0 AND (url LIKE 'http://%' OR url LIKE 'https://%')
         ORDER BY last_visit_time DESC LIMIT ?`,
      )
      .all(limit);
    return rows.map((r) => ({
      url: r.url,
      title: r.title || r.url,
      visitedAt: Number(r.t), // converted to Unix ms in SQL; raw values overflow JS numbers
    }));
  } finally {
    db.close();
    for (const f of [tmp, tmp + '-wal', tmp + '-shm']) fs.rmSync(f, { force: true });
  }
}

function prettyUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    const rest = decodeURIComponent(u.pathname).replace(/\/$/, '');
    return rest && rest !== '/' ? `${host}${rest}`.slice(0, 80) : host;
  } catch {
    return url;
  }
}

function dedupe(tabs) {
  const seen = new Set();
  return tabs.filter((t) => !seen.has(t.url) && seen.add(t.url));
}

// Reads whatever is available: Arc's folder, or a file the user picked.
function loadArcData({ file } = {}) {
  if (file) {
    const text = fs.readFileSync(file, 'utf8');
    if (/\.json$/i.test(file)) {
      const data = parseSidebar(JSON.parse(text));
      const hist = path.join(path.dirname(file), 'User Data', 'Default', 'History');
      data.history = readHistory(hist);
      return data;
    }
    return parseMarkdown(text);
  }
  const p = findArc();
  if (!p) return null;
  const data = parseSidebar(JSON.parse(fs.readFileSync(p.sidebar, 'utf8')));
  try {
    data.history = readHistory(p.history);
  } catch (err) {
    console.error('Could not read Arc history:', err);
  }
  return data;
}

module.exports = { loadArcData, parseSidebar, parseMarkdown, readHistory, findArc, prettyUrl, ARC_DIR };
