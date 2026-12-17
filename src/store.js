// Persistent browser state: spaces, tabs, archive, history and settings.
// Everything lives in one JSON file in the app's userData folder.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SPACE_COLORS = ['#7c6cf2', '#e8735a', '#3fa37a', '#3a8ee6', '#d4a72c', '#c95fa8'];
const MAX_ARCHIVE = 200;
const MAX_HISTORY = 5000; // room for history imported from another browser

function newId() {
  return crypto.randomUUID();
}

function defaultState() {
  const spaceId = newId();
  return {
    version: 1,
    settings: {
      archiveAfterHours: 12,
      searchUrl: 'https://www.google.com/search?q=%s',
      sidebarVisible: true,
      sidebarWidth: 240,
      autoGroup: true,
    },
    activeSpaceId: spaceId,
    spaces: [
      {
        id: spaceId,
        name: 'Personal',
        color: SPACE_COLORS[0],
        tabs: [],
        folders: [],
        groups: [],
        activeTabId: null,
        splitTabId: null,
      },
    ],
    favorites: [],
    archive: [],
    history: [],
  };
}

class Store {
  constructor(dir) {
    this.maxHistory = MAX_HISTORY;
    this.file = path.join(dir, 'state.json');
    this.state = this.load();
    this.saveTimer = null;
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && raw.version === 1 && Array.isArray(raw.spaces) && raw.spaces.length) {
        const base = defaultState();
        raw.settings = { ...base.settings, ...raw.settings };
        if (raw.settings.sidebarWidth === 260) raw.settings.sidebarWidth = 240; // old default
        raw.archive = raw.archive || [];
        raw.history = raw.history || [];
        raw.favorites = raw.favorites || [];
        for (const space of raw.spaces) {
          space.folders = space.folders || [];
          space.groups = space.groups || [];
        }
        if (!raw.spaces.some((s) => s.id === raw.activeSpaceId)) {
          raw.activeSpaceId = raw.spaces[0].id;
        }
        return raw;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('Could not read state, starting fresh:', err);
    }
    return defaultState();
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this.saveTimer);
    const tmp = this.file + '.tmp';
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  // --- lookups ---------------------------------------------------------

  space(id) {
    return this.state.spaces.find((s) => s.id === id);
  }

  activeSpace() {
    return this.space(this.state.activeSpaceId);
  }

  // Favorites live outside any space; for them `space` is null.
  findTab(tabId) {
    for (const space of this.state.spaces) {
      const tab = space.tabs.find((t) => t.id === tabId);
      if (tab) return { space, tab, favorite: false };
    }
    const fav = this.state.favorites.find((t) => t.id === tabId);
    if (fav) return { space: null, tab: fav, favorite: true };
    return null;
  }

  // --- favorites -------------------------------------------------------

  addFavorite(url, { title, favicon } = {}) {
    const fav = { id: newId(), url, title: title || url, favicon: favicon || null, lastActive: Date.now() };
    this.state.favorites.push(fav);
    this.save();
    return fav;
  }

  removeFavorite(favId) {
    const idx = this.state.favorites.findIndex((f) => f.id === favId);
    if (idx === -1) return null;
    const [fav] = this.state.favorites.splice(idx, 1);
    this.forgetActive(favId);
    this.save();
    return fav;
  }

  // Clear a tab id that some space shows but that no longer exists there.
  forgetActive(tabId) {
    for (const space of this.state.spaces) {
      if (space.splitTabId === tabId) space.splitTabId = null;
      if (space.activeTabId === tabId) {
        space.activeTabId = space.splitTabId || mostRecent(space.tabs)?.id || null;
        if (space.activeTabId === space.splitTabId) space.splitTabId = null;
      }
    }
  }

  // --- folders ---------------------------------------------------------

  addFolder(spaceId, name) {
    const space = this.space(spaceId);
    const folder = { id: newId(), name: name || 'New Folder', collapsed: false };
    space.folders.push(folder);
    this.save();
    return folder;
  }

  removeFolder(spaceId, folderId) {
    const space = this.space(spaceId);
    if (!space) return;
    space.folders = space.folders.filter((f) => f.id !== folderId);
    for (const tab of space.tabs) if (tab.folderId === folderId) delete tab.folderId;
    this.save();
  }

  // --- spaces ----------------------------------------------------------

  addSpace(name) {
    const color = SPACE_COLORS[this.state.spaces.length % SPACE_COLORS.length];
    const space = { id: newId(), name, color, tabs: [], folders: [], groups: [], activeTabId: null, splitTabId: null };
    this.state.spaces.push(space);
    this.save();
    return space;
  }

  removeSpace(id) {
    if (this.state.spaces.length <= 1) return null;
    const idx = this.state.spaces.findIndex((s) => s.id === id);
    if (idx === -1) return null;
    const [removed] = this.state.spaces.splice(idx, 1);
    if (this.state.activeSpaceId === id) {
      this.state.activeSpaceId = this.state.spaces[Math.max(0, idx - 1)].id;
    }
    this.save();
    return removed;
  }

  // --- tabs ------------------------------------------------------------

  addTab(spaceId, url, { pinned = false } = {}) {
    const space = this.space(spaceId);
    const tab = {
      id: newId(),
      url,
      title: url,
      favicon: null,
      pinned,
      lastActive: Date.now(),
    };
    // New tabs go to the top of the unpinned list, like a stack.
    const firstUnpinned = space.tabs.findIndex((t) => !t.pinned);
    if (pinned || firstUnpinned === -1) space.tabs.push(tab);
    else space.tabs.splice(firstUnpinned, 0, tab);
    this.save();
    return tab;
  }

  removeTab(tabId, { archive = true } = {}) {
    const found = this.findTab(tabId);
    if (!found || found.favorite) return null;
    const { space, tab } = found;
    space.tabs = space.tabs.filter((t) => t.id !== tabId);
    if (space.splitTabId === tabId) space.splitTabId = null;
    if (space.activeTabId === tabId) {
      space.activeTabId = space.splitTabId || mostRecent(space.tabs)?.id || null;
      if (space.activeTabId === space.splitTabId) space.splitTabId = null;
    }
    if (archive) this.archiveEntry(space.id, tab);
    this.save();
    return found;
  }

  archiveEntry(spaceId, tab) {
    if (!tab.url || tab.url.startsWith('about:')) return;
    this.state.archive.unshift({
      url: tab.url,
      title: tab.title,
      favicon: tab.favicon,
      spaceId,
      archivedAt: Date.now(),
    });
    this.state.archive.length = Math.min(this.state.archive.length, MAX_ARCHIVE);
  }

  addHistory(url, title) {
    if (!url || url.startsWith('about:')) return;
    const h = this.state.history;
    const existing = h.findIndex((e) => e.url === url);
    if (existing !== -1) h.splice(existing, 1);
    h.unshift({ url, title: title || url, visitedAt: Date.now() });
    h.length = Math.min(h.length, MAX_HISTORY);
    this.save();
  }

  // Tabs that have not been touched for longer than the archive window.
  staleTabs(now = Date.now()) {
    const hours = this.state.settings.archiveAfterHours;
    if (!hours) return [];
    const cutoff = now - hours * 3600 * 1000;
    const stale = [];
    for (const space of this.state.spaces) {
      for (const tab of space.tabs) {
        if (tab.pinned) continue;
        if (tab.id === space.activeTabId || tab.id === space.splitTabId) continue;
        if (tab.lastActive < cutoff) stale.push(tab.id);
      }
    }
    return stale;
  }
}

function mostRecent(tabs) {
  return tabs.reduce((best, t) => (!best || t.lastActive > best.lastActive ? t : best), null);
}

module.exports = { Store, SPACE_COLORS };
