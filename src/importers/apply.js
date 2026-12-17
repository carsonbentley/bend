// Adds imported browser data to Bend's store without duplicating anything
// that's already there. Spaces are matched by name; tabs by URL.

function applyImport(store, data) {
  const counts = { spaces: 0, pinned: 0, folders: 0, today: 0, favorites: 0, history: 0 };

  const favUrls = new Set(store.state.favorites.map((f) => f.url));
  for (const fav of data.favorites || []) {
    if (favUrls.has(fav.url)) continue;
    favUrls.add(fav.url);
    store.addFavorite(fav.url, { title: fav.title });
    counts.favorites++;
  }

  for (const imported of data.spaces || []) {
    const nothing = !imported.pinned.length && !imported.today.length;
    let space = store.state.spaces.find((s) => s.name.toLowerCase() === imported.name.toLowerCase());
    if (!space) {
      if (nothing) continue; // don't create empty spaces
      space = store.addSpace(imported.name);
      counts.spaces++;
    }
    const have = new Set(space.tabs.map((t) => t.url));
    const add = (tab, { pinned, folderId }) => {
      if (have.has(tab.url)) return false;
      have.add(tab.url);
      const created = store.addTab(space.id, tab.url, { pinned });
      created.title = tab.title || tab.url;
      created.lastActive = Date.now();
      if (folderId) created.folderId = folderId;
      return true;
    };
    // Bend folders are one level deep, so nested folders fold into their top folder.
    const flat = (nodes) => nodes.flatMap((n) => (n.folder ? flat(n.children) : [n]));
    for (const node of imported.pinned) {
      if (node.folder) {
        let folder = space.folders.find((f) => f.name === node.folder);
        if (!folder) {
          folder = store.addFolder(space.id, node.folder);
          folder.collapsed = true;
          counts.folders++;
        }
        for (const tab of flat(node.children)) if (add(tab, { pinned: true, folderId: folder.id })) counts.pinned++;
      } else if (add(node, { pinned: true })) counts.pinned++;
    }
    // New today tabs go on top, so add in reverse to keep Arc's order.
    for (const tab of [...imported.today].reverse()) if (add(tab, { pinned: false })) counts.today++;
  }

  if (data.history?.length) {
    const byUrl = new Map(store.state.history.map((h) => [h.url, h]));
    for (const entry of data.history) {
      const existing = byUrl.get(entry.url);
      if (!existing) {
        byUrl.set(entry.url, { ...entry });
        counts.history++;
      } else if (entry.visitedAt > existing.visitedAt) existing.visitedAt = entry.visitedAt;
    }
    store.state.history = [...byUrl.values()].sort((a, b) => b.visitedAt - a.visitedAt).slice(0, store.maxHistory || 5000);
  }

  store.save();
  return counts;
}

function describe(counts) {
  const parts = [];
  const n = (k, one, many) => counts[k] && parts.push(`${counts[k]} ${counts[k] === 1 ? one : many}`);
  n('spaces', 'space', 'spaces');
  n('favorites', 'favorite', 'favorites');
  n('pinned', 'pinned tab', 'pinned tabs');
  n('folders', 'folder', 'folders');
  n('today', 'open tab', 'open tabs');
  n('history', 'history entry', 'history entries');
  return parts.length ? parts.join(', ') : 'nothing new';
}

module.exports = { applyImport, describe };
