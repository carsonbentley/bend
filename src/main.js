// Main process: owns the window, one WebContentsView per open tab, the
// sidebar/command-bar UI view, and the small "mini" windows used for links
// opened from other apps.

const {
  app,
  BaseWindow,
  WebContentsView,
  Menu,
  ipcMain,
  session,
  dialog,
  clipboard,
  shell,
} = require('electron');
const path = require('path');
const { Store } = require('./store');
const { Grouper, siteOf } = require('./grouper');
const { loadArcData, findArc, ARC_DIR } = require('./importers/arc');
const { applyImport, describe } = require('./importers/apply');
const { Extensions, WEB_STORE_URL } = require('./extensions');
const { syncNativeHosts } = require('./native-hosts');

const isMac = process.platform === 'darwin';
const CONTENT_INSET = 10; // gap around the page so it reads as a card on the space color
const MIN_SIDEBAR = 190;
const MAX_SIDEBAR = 420;
const ALWAYS_ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

// Some sites (Google sign-in in particular) refuse browsers that announce Electron.
app.userAgentFallback = app.userAgentFallback
  .replace(/\sElectron\/\S+/, '')
  .replace(new RegExp(`\\s${app.getName()}\\/\\S+`, 'i'), '');

let store;
let grouper;
let extensions;
let win;
let uiView;
let overlayOpen = false;
let peeking = false;
let uiOnTop = null; // whether the UI view is above the pages (command bar, peeking sidebar)
const views = new Map(); // tabId -> WebContentsView
const loading = new Set(); // tabIds currently loading
const permissionDecisions = new Map(); // "origin|permission" -> boolean, for this run only
const configuredSessions = new Set();
const pendingUrls = []; // links opened from other apps before we were ready

// ---------------------------------------------------------------------------
// Helpers

function toUrl(input) {
  const text = input.trim();
  if (!text) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[a-z0-9.-]+:\d+/i.test(text)) return text;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(text)) return `http://${text}`;
  if (!/\s/.test(text) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(text)) return `https://${text}`;
  return store.state.settings.searchUrl.replace('%s', encodeURIComponent(text));
}

// The window behind the sidebar and page cards: the space color, darkened.
function themeBase(hex) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c * 0.22 + 14 * 0.78);
  const r = mix((n >> 16) & 255);
  const g = mix((n >> 8) & 255);
  const b = mix(n & 255);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

// ---------------------------------------------------------------------------
// Sessions: each space is its own profile, so logins and cookies stay separate.
// Favorites are shared by every space and get a profile of their own.

function sessionFor(key) {
  const partition = `persist:space-${key}`;
  const ses = session.fromPartition(partition);
  if (!configuredSessions.has(partition)) {
    configuredSessions.add(partition);
    extensions?.setup(ses);
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (ALWAYS_ALLOWED.has(permission)) return callback(true);
      let origin = 'this site';
      try {
        origin = new URL(details.requestingUrl || wc.getURL()).origin;
      } catch {}
      const key = `${origin}|${permission}`;
      if (permissionDecisions.has(key)) return callback(permissionDecisions.get(key));
      dialog
        .showMessageBox(win, {
          type: 'question',
          buttons: ['Allow', 'Block'],
          defaultId: 1,
          cancelId: 1,
          message: `${origin} wants to use: ${permission}`,
          detail: 'Your choice is remembered until Bend restarts.',
        })
        .then(({ response }) => {
          const allowed = response === 0;
          permissionDecisions.set(key, allowed);
          callback(allowed);
        });
    });
  }
  return ses;
}

function sessionKeyFor(found) {
  return found.favorite ? 'favorites' : found.space.id;
}

// ---------------------------------------------------------------------------
// Tab views

function getView(tabId) {
  if (views.has(tabId)) return views.get(tabId);
  const found = store.findTab(tabId);
  if (!found) return null;

  const view = new WebContentsView({
    webPreferences: {
      session: sessionFor(sessionKeyFor(found)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (typeof view.setBorderRadius === 'function') view.setBorderRadius(8);
  const wc = view.webContents;

  const update = (patch) => {
    const current = store.findTab(tabId);
    if (!current) return;
    Object.assign(current.tab, patch);
    store.save();
    pushState();
  };

  wc.on('page-title-updated', (_e, title) => {
    update({ title });
    store.addHistory(wc.getURL(), title);
  });
  wc.on('page-favicon-updated', (_e, favicons) => update({ favicon: favicons[0] || null }));
  wc.on('did-navigate', (_e, url) => {
    const current = store.findTab(tabId);
    if (current && !current.favorite && siteOf(current.tab.url) !== siteOf(url)) {
      // A new site gets a fresh look: drop old page details and any manual group choice.
      delete current.tab.meta;
      delete current.tab.autoGroup;
    }
    update({ url });
    store.addHistory(url, wc.getTitle());
  });
  wc.on('did-finish-load', () => readPageMeta(wc).then((meta) => meta && update({ meta })));
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame) update({ url });
  });
  wc.on('did-start-loading', () => {
    loading.add(tabId);
    pushState();
  });
  wc.on('did-stop-loading', () => {
    loading.delete(tabId);
    pushState();
  });
  wc.on('focus', () => touchTab(tabId));

  // Links that want a new window open as a new tab in the current space.
  wc.setWindowOpenHandler(({ url, disposition }) => {
    const current = store.findTab(tabId);
    const spaceId = current?.space?.id || store.state.activeSpaceId;
    const newTab = store.addTab(spaceId, url);
    if (disposition !== 'background-tab') activateTab(newTab.id);
    else pushState();
    return { action: 'deny' };
  });

  wc.on('context-menu', (_e, params) => showPageMenu(wc, params, tabId));

  views.set(tabId, view);
  if (win) extensions?.addTab(wc, win);
  wc.loadURL(found.tab.url).catch(() => {}); // load errors show as an error page in the tab
  return view;
}

// A few words about the page for tab grouping, read in an isolated world so
// the page's own scripts can't see or tamper with it.
const META_SCRIPT = `(() => {
  const m = (n) => document.querySelector('meta[name="' + n + '"], meta[property="' + n + '"]')?.content || '';
  const h1 = document.querySelector('h1');
  return {
    description: m('description') || m('og:description') || m('twitter:description'),
    siteName: m('og:site_name') || m('application-name'),
    h1: h1 ? h1.innerText : '',
  };
})()`;

async function readPageMeta(wc) {
  try {
    const raw = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: META_SCRIPT }]);
    const clip = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
    const meta = { description: clip(raw?.description, 300), siteName: clip(raw?.siteName, 60), h1: clip(raw?.h1, 140) };
    return meta.description || meta.siteName || meta.h1 ? meta : null;
  } catch {
    return null;
  }
}

function destroyView(tabId) {
  const view = views.get(tabId);
  if (!view) return;
  views.delete(tabId);
  loading.delete(tabId);
  if (win && !win.isDestroyed()) win.contentView.removeChildView(view);
  if (!view.webContents.isDestroyed()) view.webContents.close();
}

function touchTab(tabId) {
  const found = store.findTab(tabId);
  if (found) {
    found.tab.lastActive = Date.now();
    store.save();
  }
}

function activeTab() {
  const space = store.activeSpace();
  return space.activeTabId ? store.findTab(space.activeTabId)?.tab : null;
}

function activeWebContents() {
  const tab = activeTab();
  const view = tab && views.get(tab.id);
  return view ? view.webContents : null;
}

// ---------------------------------------------------------------------------
// Layout

function layout() {
  if (!win || win.isDestroyed()) return;
  const { width, height } = win.getContentBounds();
  const space = store.activeSpace();
  const { sidebarVisible, sidebarWidth } = store.state.settings;
  const sidebar = sidebarVisible ? sidebarWidth : 0;

  const shown = [space.activeTabId, space.splitTabId].filter(Boolean);
  const wanted = new Set(shown.map((id) => getView(id)).filter(Boolean));

  for (const child of [...win.contentView.children]) {
    if (child !== uiView && !wanted.has(child)) win.contentView.removeChildView(child);
  }

  // The UI view always covers the whole window. It paints the space's gradient
  // and the sidebar, and sits below the pages so they show through on top.
  // For the command bar or a peeking sidebar it moves above them.
  const onTop = overlayOpen || peeking;
  if (uiOnTop !== onTop || !win.contentView.children.includes(uiView)) {
    if (win.contentView.children.includes(uiView)) win.contentView.removeChildView(uiView);
    if (onTop) win.contentView.addChildView(uiView);
    else win.contentView.addChildView(uiView, 0);
    uiOnTop = onTop;
  }
  uiView.setBounds({ x: 0, y: 0, width, height });

  const left = sidebar || CONTENT_INSET;
  const areaW = Math.max(0, width - left - CONTENT_INSET);
  const areaH = Math.max(0, height - CONTENT_INSET * 2);
  const gap = CONTENT_INSET;
  const each = shown.length === 2 ? Math.floor((areaW - gap) / 2) : areaW;

  shown.forEach((id, i) => {
    const view = views.get(id);
    if (!view) return;
    if (!win.contentView.children.includes(view)) {
      if (onTop) win.contentView.addChildView(view, win.contentView.children.indexOf(uiView));
      else win.contentView.addChildView(view);
    }
    view.setBounds({ x: left + i * (each + gap), y: CONTENT_INSET, width: each, height: areaH });
  });

  win.setBackgroundColor(themeBase(space.color));
}

// ---------------------------------------------------------------------------
// State sent to the UI

function pushState() {
  grouper?.schedule();
  if (!uiView || uiView.webContents.isDestroyed()) return;
  const wc = activeWebContents();
  uiView.webContents.send('state', {
    ...store.state,
    history: store.state.history.slice(0, 1500),
    platform: process.platform,
    loading: [...loading],
    loaded: [...views.keys()],
    peeking,
    extensions: extensions ? extensions.list() : [],
    nav: {
      canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
      canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
    },
  });
}

function refresh() {
  layout();
  pushState();
}

// ---------------------------------------------------------------------------
// Actions (shared by IPC, menus and shortcuts)

function activateTab(tabId) {
  const found = store.findTab(tabId);
  if (!found) return;
  const space = found.favorite ? store.activeSpace() : found.space;
  store.state.activeSpaceId = space.id;
  if (space.splitTabId && space.splitTabId !== tabId && space.activeTabId !== tabId) {
    space.splitTabId = null; // picking another tab leaves split view
  }
  if (space.splitTabId !== tabId) space.activeTabId = tabId;
  found.tab.lastActive = Date.now();
  store.save();
  refresh();
  const wc = getView(tabId)?.webContents;
  if (wc) {
    extensions?.selectTab(wc);
    wc.focus();
  }
}

function openTab(input, { spaceId, background = false } = {}) {
  const url = toUrl(input);
  if (!url) return;
  const tab = store.addTab(spaceId || store.state.activeSpaceId, url);
  if (background) refresh();
  else activateTab(tab.id);
}

function navigateActive(input) {
  const url = toUrl(input);
  const wc = activeWebContents();
  if (!url) return;
  if (wc) wc.loadURL(url).catch(() => {});
  else openTab(input);
}

function closeTab(tabId) {
  if (!tabId) return;
  const found = store.findTab(tabId);
  if (!found) return;
  destroyView(tabId);
  if (found.favorite) store.forgetActive(tabId); // favorites stay; closing just unloads them
  else store.removeTab(tabId);
  refresh();
}

function togglePin(tabId) {
  const found = store.findTab(tabId);
  if (!found || found.favorite) return;
  const { space, tab } = found;
  tab.pinned = !tab.pinned;
  if (!tab.pinned) delete tab.folderId;
  // Keep pinned tabs together at the top of the list.
  space.tabs = [...space.tabs.filter((t) => t.pinned), ...space.tabs.filter((t) => !t.pinned)];
  store.save();
  refresh();
}

function moveTab(tabId, toSpaceId) {
  const found = store.findTab(tabId);
  const target = store.space(toSpaceId);
  if (!found || found.favorite || !target || found.space.id === toSpaceId) return;
  const url = found.tab.url;
  // A tab can't change session, so it reopens in the target space's profile.
  destroyView(tabId);
  store.removeTab(tabId, { archive: false });
  openTab(url, { spaceId: toSpaceId });
}

function reorderTab(tabId, beforeTabId, pinned, folderId, groupId) {
  const found = store.findTab(tabId);
  if (!found || found.favorite) return;
  const { space, tab } = found;
  tab.pinned = !!pinned || !!folderId;
  // Moving a today tab into or out of a group by hand overrides auto-grouping for it.
  const group = !tab.pinned && groupId && (space.groups || []).some((g) => g.id === groupId) ? groupId : null;
  if (tab.pinned) {
    delete tab.groupId;
    delete tab.autoGroup;
  } else if ((tab.groupId || null) !== group) {
    tab.autoGroup = false;
    if (group) tab.groupId = group;
    else delete tab.groupId;
  }
  if (folderId && space.folders.some((f) => f.id === folderId)) tab.folderId = folderId;
  else delete tab.folderId;
  const rest = space.tabs.filter((t) => t.id !== tabId);
  const idx = beforeTabId ? rest.findIndex((t) => t.id === beforeTabId) : -1;
  if (idx === -1) rest.push(tab);
  else rest.splice(idx, 0, tab);
  space.tabs = [...rest.filter((t) => t.pinned), ...rest.filter((t) => !t.pinned)];
  store.save();
  refresh();
}

function addFavorite(tabId) {
  const found = store.findTab(tabId);
  if (!found || found.favorite) return;
  const { url, title, favicon } = found.tab;
  destroyView(tabId);
  store.removeTab(tabId, { archive: false });
  // Favorites have their own profile, so the page reloads there.
  const fav = store.addFavorite(url, { title, favicon });
  activateTab(fav.id);
}

function removeFavorite(favId) {
  const fav = store.state.favorites.find((f) => f.id === favId);
  if (!fav) return;
  destroyView(favId);
  store.removeFavorite(favId);
  const tab = store.addTab(store.state.activeSpaceId, fav.url, { pinned: true });
  tab.title = fav.title;
  tab.favicon = fav.favicon;
  refresh();
}

function reorderFavorite(favId, beforeId) {
  const favs = store.state.favorites;
  const fav = favs.find((f) => f.id === favId);
  if (!fav) return;
  const rest = favs.filter((f) => f.id !== favId);
  const idx = beforeId ? rest.findIndex((f) => f.id === beforeId) : -1;
  if (idx === -1) rest.push(fav);
  else rest.splice(idx, 0, fav);
  store.state.favorites = rest;
  store.save();
  pushState();
}

function clearTodayTabs() {
  const space = store.activeSpace();
  for (const tab of space.tabs.filter((t) => !t.pinned)) {
    destroyView(tab.id);
    store.removeTab(tab.id);
  }
  refresh();
  if (!space.activeTabId) openCommandBar('new');
}

function openSplit(tabId) {
  const space = store.activeSpace();
  if (!space.activeTabId || tabId === space.activeTabId) return;
  if (!store.findTab(tabId)) return;
  space.splitTabId = tabId;
  touchTab(tabId);
  store.save();
  refresh();
}

function splitWithRecent() {
  const space = store.activeSpace();
  const other = space.tabs
    .filter((t) => t.id !== space.activeTabId)
    .sort((a, b) => b.lastActive - a.lastActive)[0];
  if (other) openSplit(other.id);
}

function closeSplit() {
  const space = store.activeSpace();
  space.splitTabId = null;
  store.save();
  refresh();
}

function switchSpace(spaceId) {
  if (!store.space(spaceId)) return;
  store.state.activeSpaceId = spaceId;
  store.save();
  refresh();
}

function switchSpaceByIndex(i) {
  const space = store.state.spaces[i];
  if (space) switchSpace(space.id);
}

function cycleSpace(step) {
  const spaces = store.state.spaces;
  const i = spaces.findIndex((s) => s.id === store.state.activeSpaceId);
  switchSpace(spaces[(i + step + spaces.length) % spaces.length].id);
}

function deleteSpace(spaceId) {
  const space = store.space(spaceId);
  if (!space || store.state.spaces.length <= 1) return;
  const choice = dialog.showMessageBoxSync(win, {
    type: 'warning',
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `Delete the space "${space.name}"?`,
    detail: 'Its tabs close and its saved logins and cookies are cleared.',
  });
  if (choice !== 0) return;
  for (const tab of space.tabs) destroyView(tab.id);
  store.removeSpace(spaceId);
  sessionFor(spaceId).clearStorageData().catch(() => {});
  refresh();
}

function createFolder() {
  const folder = store.addFolder(store.state.activeSpaceId, 'New Folder');
  pushState();
  uiView.webContents.send('rename-folder', folder.id);
}

function restoreArchived(index) {
  const entry = store.state.archive[index];
  if (!entry) return;
  store.state.archive.splice(index, 1);
  const spaceId = store.space(entry.spaceId) ? entry.spaceId : store.state.activeSpaceId;
  const tab = store.addTab(spaceId, entry.url);
  tab.title = entry.title;
  tab.favicon = entry.favicon;
  activateTab(tab.id);
}

function setOverlay(open) {
  if (!open && overlayOpen && uiView) uiView.webContents.send('command-bar-close');
  overlayOpen = open;
  layout();
  if (open) uiView.webContents.focus();
  else activeWebContents()?.focus();
}

function setSidebarWidth(px) {
  const next = Math.round(Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, Number(px) || 240)));
  if (next === store.state.settings.sidebarWidth) return;
  store.state.settings.sidebarWidth = next;
  store.save();
  refresh();
}

// Arc keeps the window buttons hidden until the pointer is over the toolbar.
function setWindowButtons(visible) {
  if (isMac && win && typeof win.setWindowButtonVisibility === 'function') win.setWindowButtonVisibility(!!visible);
}

function setPeek(open) {
  if (store.state.settings.sidebarVisible || peeking === open) return;
  peeking = open;
  refresh();
}

function openCommandBar(mode) {
  if (!win) return;
  setOverlay(true);
  const tab = activeTab();
  uiView.webContents.send('command-bar', { mode, url: mode === 'current' && tab ? tab.url : '' });
}

function setSidebar(visible) {
  store.state.settings.sidebarVisible = visible;
  peeking = false;
  if (overlayOpen) setOverlay(false);
  store.save();
  refresh();
}

function archiveStaleTabs() {
  const stale = store.staleTabs();
  if (!stale.length) return;
  for (const id of stale) {
    destroyView(id);
    store.removeTab(id);
  }
  refresh();
}

// ---------------------------------------------------------------------------
// Mini windows: a link from another app opens in a small window with just an
// address and an "Open in <space>" button, so it doesn't clutter the sidebar.

function openMiniWindow(url) {
  if (!store) {
    pendingUrls.push(url);
    return;
  }
  const space = store.activeSpace();
  const mini = new BaseWindow({
    width: 1100,
    height: 760,
    minWidth: 400,
    minHeight: 300,
    title: 'Bend',
    autoHideMenuBar: true,
    backgroundColor: themeBase(space.color),
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 13 } } : {}),
  });
  const bar = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  bar.setBackgroundColor('#00000000');
  const page = new WebContentsView({
    webPreferences: { session: sessionFor(space.id), contextIsolation: true, sandbox: true },
  });
  if (typeof page.setBorderRadius === 'function') page.setBorderRadius(8);
  mini.contentView.addChildView(page);
  mini.contentView.addChildView(bar);

  const BAR = 40;
  const place = () => {
    const { width, height } = mini.getContentBounds();
    bar.setBounds({ x: 0, y: 0, width, height: BAR });
    page.setBounds({ x: 6, y: BAR, width: width - 12, height: height - BAR - 6 });
  };
  place();
  mini.on('resize', place);

  const send = () => {
    if (bar.webContents.isDestroyed() || page.webContents.isDestroyed()) return;
    const s = store.activeSpace();
    bar.webContents.send('mini-state', {
      url: page.webContents.getURL(),
      title: page.webContents.getTitle(),
      spaceName: s.name,
      spaceColor: s.color,
      platform: process.platform,
    });
  };
  page.webContents.on('did-navigate', send);
  page.webContents.on('did-navigate-in-page', send);
  page.webContents.on('page-title-updated', send);
  page.webContents.setWindowOpenHandler(({ url: next }) => {
    page.webContents.loadURL(next).catch(() => {});
    return { action: 'deny' };
  });
  page.webContents.on('context-menu', (_e, params) => showPageMenu(page.webContents, params, null));
  bar.webContents.on('did-finish-load', send);
  bar.webContents.on('will-navigate', (e) => e.preventDefault());

  const onIpc = (handler) => (event, ...args) => {
    if (event.sender === bar.webContents) handler(...args);
  };
  const openInSpace = onIpc(() => {
    const current = page.webContents.getURL() || url;
    mini.close();
    if (!win) createWindow();
    openTab(current);
    win.focus();
  });
  const navigate = onIpc((input) => {
    const next = toUrl(input);
    if (next) page.webContents.loadURL(next).catch(() => {});
  });
  const copy = onIpc(() => clipboard.writeText(page.webContents.getURL()));
  ipcMain.on('mini:open-in-space', openInSpace);
  ipcMain.on('mini:navigate', navigate);
  ipcMain.on('mini:copy', copy);

  mini.on('closed', () => {
    ipcMain.removeListener('mini:open-in-space', openInSpace);
    ipcMain.removeListener('mini:navigate', navigate);
    ipcMain.removeListener('mini:copy', copy);
    if (!page.webContents.isDestroyed()) page.webContents.close();
    if (!bar.webContents.isDestroyed()) bar.webContents.close();
  });

  bar.webContents.loadFile(path.join(__dirname, 'ui', 'mini.html'));
  if (url) page.webContents.loadURL(url).catch(() => {});
  else page.webContents.loadURL('about:blank').catch(() => {});
  mini.focus();
}

// ---------------------------------------------------------------------------
// Context menus

function showTabMenu(tabId) {
  const found = store.findTab(tabId);
  if (!found) return;
  const { space, tab } = found;

  if (found.favorite) {
    Menu.buildFromTemplate([
      { label: 'Remove from Favorites', click: () => removeFavorite(tabId) },
      { label: 'Copy Link', click: () => clipboard.writeText(tab.url) },
      { type: 'separator' },
      { label: 'Unload', enabled: views.has(tabId), click: () => closeTab(tabId) },
    ]).popup({ window: win });
    return;
  }

  const others = store.state.spaces.filter((s) => s.id !== space.id);
  const folders = space.folders;
  const template = [
    { label: 'Add to Favorites', click: () => addFavorite(tabId) },
    { label: tab.pinned ? 'Unpin' : 'Pin', click: () => togglePin(tabId) },
    {
      label: 'Move to Folder',
      submenu: [
        ...folders.map((f) => ({
          label: f.name,
          type: 'checkbox',
          checked: tab.folderId === f.id,
          click: () => reorderTab(tabId, null, true, f.id),
        })),
        ...(folders.length ? [{ type: 'separator' }] : []),
        {
          label: 'New Folder',
          click: () => {
            const folder = store.addFolder(space.id, 'New Folder');
            reorderTab(tabId, null, true, folder.id);
            uiView.webContents.send('rename-folder', folder.id);
          },
        },
      ],
    },
    {
      label: 'Open in Split View',
      enabled: space.id === store.state.activeSpaceId && !!space.activeTabId && space.activeTabId !== tabId,
      click: () => openSplit(tabId),
    },
    {
      label: 'Move to Space',
      enabled: others.length > 0,
      submenu: others.length ? others.map((s) => ({ label: s.name, click: () => moveTab(tabId, s.id) })) : [{ label: 'none' }],
    },
    { label: 'Copy Link', click: () => clipboard.writeText(tab.url) },
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(tabId) },
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function showExtensionMenu(id) {
  const ext = extensions?.list().find((e) => e.id === id);
  if (!ext) return;
  Menu.buildFromTemplate([
    { label: ext.name, enabled: false },
    { type: 'separator' },
    {
      label: 'Remove Extension…',
      click: async () => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          buttons: ['Remove', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          message: `Remove “${ext.name}”?`,
          detail: 'It will be removed from every space, along with its saved data.',
        });
        if (response === 0) await extensions.remove(id);
      },
    },
    { label: 'Add Extensions…', click: () => openTab(WEB_STORE_URL) },
  ]).popup({ window: win });
}

// ---------------------------------------------------------------------------
// Import

async function importFromArc() {
  const isEmpty = (d) => !d || (!d.favorites.length && !d.history.length && !d.spaces.some((sp) => sp.pinned.length || sp.today.length));
  let data = null;
  let file = null;
  let problem = null;
  if (findArc()) {
    try {
      data = loadArcData();
    } catch (err) {
      problem = err;
    }
  }
  // No Arc folder, or Arc changed its format: fall back to Arc's own export file.
  if (isEmpty(data)) {
    const picked = await dialog.showOpenDialog(win, {
      title: 'Import from Arc',
      message: problem
        ? 'Bend couldn’t read Arc’s sidebar directly. Pick the file from Arc → Settings → Advanced → Export Data.'
        : 'Arc’s data folder wasn’t found. Pick the file from Arc → Settings → Advanced → Export Data, or a StorableSidebar.json.',
      properties: ['openFile'],
      filters: [{ name: 'Arc export', extensions: ['md', 'json'] }],
    });
    if (picked.canceled || !picked.filePaths[0]) return;
    file = picked.filePaths[0];
    try {
      data = loadArcData({ file });
    } catch (err) {
      dialog.showMessageBox(win, { type: 'error', message: 'Couldn’t read Arc’s data', detail: String(err.message || err) });
      return;
    }
  }
  const counts = applyImport(store, data);
  refresh();
  const where = file ? '' : `\n\nRead from ${ARC_DIR.replace(require('os').homedir(), '~')}.`;
  dialog.showMessageBox(win, {
    type: 'info',
    message: 'Imported from Arc',
    detail: `Added ${describe(counts)}.${where}\n\nPasswords aren’t imported. Export them from Arc at arc://password-manager/settings and import the file into Apple Passwords or your password manager.`,
  });
}

function showGroupMenu(groupId) {
  const space = store.activeSpace();
  const group = (space.groups || []).find((g) => g.id === groupId);
  if (!group) return;
  const members = () => space.tabs.filter((t) => !t.pinned && t.groupId === groupId);
  Menu.buildFromTemplate([
    { label: 'Rename…', click: () => uiView.webContents.send('rename-group', groupId) },
    {
      label: 'Ungroup',
      click: () => {
        for (const t of members()) {
          t.autoGroup = false; // keep them loose instead of regrouping right away
          delete t.groupId;
        }
        space.groups = space.groups.filter((g) => g.id !== groupId);
        store.save();
        refresh();
      },
    },
    {
      label: 'Close Tabs in Group',
      click: () => {
        for (const t of members()) {
          destroyView(t.id);
          store.removeTab(t.id);
        }
        refresh();
      },
    },
    { type: 'separator' },
    autoGroupMenuItem(),
  ]).popup({ window: win });
}

function autoGroupMenuItem() {
  return {
    label: 'Group Tabs Automatically',
    type: 'checkbox',
    checked: store.state.settings.autoGroup !== false,
    click: (item) => setAutoGroup(item.checked),
  };
}

function setAutoGroup(on) {
  store.state.settings.autoGroup = on;
  if (!on) {
    for (const space of store.state.spaces) {
      space.groups = [];
      for (const t of space.tabs) {
        delete t.groupId;
        delete t.autoGroup;
      }
    }
  }
  store.save();
  buildMenu();
  refresh();
}

function showFolderMenu(folderId) {
  const space = store.activeSpace();
  Menu.buildFromTemplate([
    { label: 'Rename…', click: () => uiView.webContents.send('rename-folder', folderId) },
    {
      label: 'Delete Folder',
      click: () => {
        store.removeFolder(space.id, folderId);
        refresh();
      },
    },
  ]).popup({ window: win });
}

function showSpaceMenu(spaceId) {
  const template = [
    { label: 'New Folder', click: createFolder },
    { label: 'Rename Space…', click: () => uiView.webContents.send('rename-space', spaceId) },
    { label: 'Delete Space', enabled: store.state.spaces.length > 1, click: () => deleteSpace(spaceId) },
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function showPageMenu(wc, params, tabId) {
  const template = [];
  const parent = BaseWindow.getAllWindows().find((w) => w.contentView.children.some((c) => c.webContents === wc)) || win;
  if (params.linkURL) {
    template.push(
      { label: 'Open Link in New Tab', click: () => openTab(params.linkURL, { background: true }) },
      ...(tabId
        ? [{
            label: 'Open Link in Split View',
            click: () => {
              const tab = store.addTab(store.state.activeSpaceId, params.linkURL);
              openSplit(tab.id);
            },
          }]
        : []),
      { label: 'Open Link in Mini Window', click: () => openMiniWindow(params.linkURL) },
      { label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' },
    );
  }
  if (params.selectionText) {
    const text = params.selectionText.trim();
    template.push(
      { role: 'copy' },
      { label: `Search for “${text.slice(0, 30)}${text.length > 30 ? '…' : ''}”`, click: () => openTab(text) },
      { type: 'separator' },
    );
  }
  if (params.isEditable) template.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' });
  template.push(
    { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
    { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
    { label: 'Reload', click: () => wc.reload() },
    { type: 'separator' },
    { label: 'Inspect', click: () => wc.inspectElement(params.x, params.y) },
  );
  const extItems = extensions?.contextMenuItems(wc, params) || [];
  if (extItems.length) template.push({ type: 'separator' }, ...extItems);
  Menu.buildFromTemplate(template).popup({ window: parent });
}

// ---------------------------------------------------------------------------
// App menu and keyboard shortcuts

function buildMenu() {
  const spaceItems = Array.from({ length: 9 }, (_, i) => ({
    label: `Space ${i + 1}`,
    accelerator: `CmdOrCtrl+${i + 1}`,
    click: () => switchSpaceByIndex(i),
  }));
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => openCommandBar('new') },
        { label: 'New Mini Window', accelerator: 'CmdOrCtrl+Alt+N', click: () => openMiniWindow('') },
        { label: 'Open Location…', accelerator: 'CmdOrCtrl+L', click: () => openCommandBar('current') },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => {
          const focused = BaseWindow.getFocusedWindow();
          if (focused && focused !== win) focused.close();
          else closeTab(activeTab()?.id);
        } },
        { label: 'Reopen Closed Tab', accelerator: 'CmdOrCtrl+Shift+T', click: () => restoreArchived(0) },
        { type: 'separator' },
        { label: 'Pin / Unpin Tab', accelerator: 'CmdOrCtrl+D', click: () => activeTab() && togglePin(activeTab().id) },
        { label: 'New Folder', accelerator: 'CmdOrCtrl+Alt+Shift+N', click: createFolder },
        { label: 'Clear Today’s Tabs', accelerator: 'CmdOrCtrl+Shift+K', click: clearTodayTabs },
        autoGroupMenuItem(),
        { type: 'separator' },
        { label: 'Import from Arc…', click: importFromArc },
        { label: 'Add Extensions…', click: () => openTab(WEB_STORE_URL) },
        { label: 'Copy URL', accelerator: 'CmdOrCtrl+Shift+C', click: () => activeTab() && clipboard.writeText(activeTab().url) },
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'quit' }]),
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+S', click: () => setSidebar(!store.state.settings.sidebarVisible) },
        { label: 'Split View with Last Tab', accelerator: 'CmdOrCtrl+Shift+=', click: splitWithRecent },
        { label: 'Close Split View', accelerator: 'CmdOrCtrl+Shift+-', click: closeSplit },
        { type: 'separator' },
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => activeWebContents()?.navigationHistory.goBack() },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => activeWebContents()?.navigationHistory.goForward() },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => activeWebContents()?.reload() },
        { label: 'Hard Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => activeWebContents()?.reloadIgnoringCache() },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => zoom(0.5) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom(-0.5) },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => zoom(null) },
        { type: 'separator' },
        { label: 'Developer Tools for Page', accelerator: isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I', click: () => activeWebContents()?.toggleDevTools() },
        { label: 'Developer Tools for Bend UI', click: () => uiView.webContents.openDevTools({ mode: 'detach' }) },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Spaces',
      submenu: [
        { label: 'Next Space', accelerator: 'Ctrl+Tab', click: () => cycleSpace(1) },
        { label: 'Previous Space', accelerator: 'Ctrl+Shift+Tab', click: () => cycleSpace(-1) },
        { type: 'separator' },
        ...spaceItems,
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function zoom(delta) {
  const wc = activeWebContents();
  if (!wc) return;
  wc.setZoomLevel(delta === null ? 0 : wc.getZoomLevel() + delta);
}

// ---------------------------------------------------------------------------
// IPC from the sidebar UI. Messages from any other page are ignored.

function registerIpc() {
  const fromUi = (handler) => (event, ...args) => {
    if (uiView && event.sender === uiView.webContents) handler(...args);
  };
  const on = (channel, handler) => ipcMain.on(channel, fromUi(handler));

  on('ui-ready', pushState);
  on('tab:activate', activateTab);
  on('tab:close', closeTab);
  on('tab:pin', togglePin);
  on('tab:menu', showTabMenu);
  on('tab:reorder', reorderTab);
  on('tab:open', (input) => openTab(input));
  on('tab:navigate', navigateActive);
  on('tabs:clear', clearTodayTabs);
  on('fav:add', addFavorite);
  on('fav:reorder', reorderFavorite);
  on('folder:create', createFolder);
  on('group:menu', showGroupMenu);
  on('import:arc', importFromArc);
  on('ext:activate', (id, rect) => {
    const wc = activeWebContents();
    if (!wc) return;
    const anchorRect = ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(rect?.[k])) ? rect : undefined;
    extensions?.activate(id, wc, anchorRect);
  });
  on('ext:menu', showExtensionMenu);
  on('ext:store', () => openTab(WEB_STORE_URL));
  on('group:toggle', (id) => {
    const group = (store.activeSpace().groups || []).find((g) => g.id === id);
    if (group) {
      group.collapsed = !group.collapsed;
      store.save();
      pushState();
    }
  });
  on('group:rename', (id, name) => {
    const group = (store.activeSpace().groups || []).find((g) => g.id === id);
    if (group && name.trim()) {
      group.name = name.trim();
      group.userNamed = true;
      store.save();
      pushState();
    }
  });
  on('folder:menu', showFolderMenu);
  on('folder:toggle', (id) => {
    const folder = store.activeSpace().folders.find((f) => f.id === id);
    if (folder) {
      folder.collapsed = !folder.collapsed;
      store.save();
      pushState();
    }
  });
  on('folder:rename', (id, name) => {
    const folder = store.activeSpace().folders.find((f) => f.id === id);
    if (folder && name.trim()) {
      folder.name = name.trim();
      store.save();
      pushState();
    }
  });
  on('split:open', openSplit);
  on('split:close', closeSplit);
  on('nav:back', () => activeWebContents()?.navigationHistory.goBack());
  on('nav:forward', () => activeWebContents()?.navigationHistory.goForward());
  on('nav:reload', () => activeWebContents()?.reload());
  on('space:switch', switchSpace);
  on('space:cycle', cycleSpace);
  on('space:create', (name) => {
    const space = store.addSpace(name || `Space ${store.state.spaces.length + 1}`);
    switchSpace(space.id);
  });
  on('space:rename', (id, name) => {
    const space = store.space(id);
    if (space && name.trim()) {
      space.name = name.trim();
      store.save();
      pushState();
    }
  });
  on('space:color', (id, color) => {
    const space = store.space(id);
    if (space && /^#[0-9a-f]{6}$/i.test(color)) {
      space.color = color;
      store.save();
      refresh();
    }
  });
  on('space:menu', showSpaceMenu);
  on('archive:restore', restoreArchived);
  on('archive:clear', () => {
    store.state.archive = [];
    store.save();
    pushState();
  });
  on('settings:archiveAfter', (hours) => {
    store.state.settings.archiveAfterHours = Number(hours) || 0;
    store.save();
    pushState();
  });
  on('sidebar:toggle', () => setSidebar(!store.state.settings.sidebarVisible));
  on('peek', (open) => setPeek(!!open));
  on('sidebar:width', setSidebarWidth);
  on('window-buttons', setWindowButtons);
  on('overlay', (open) => setOverlay(!!open));
  on('command-bar', openCommandBar);
  on('mini:new', () => openMiniWindow(''));
}

// ---------------------------------------------------------------------------
// Startup

function createWindow() {
  win = new BaseWindow({
    width: 1400,
    height: 900,
    minWidth: 700,
    minHeight: 400,
    title: 'Bend',
    autoHideMenuBar: true,
    backgroundColor: themeBase(store.activeSpace().color),
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 16 } } : {}),
  });

  uiView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  uiView.setBackgroundColor('#00000000');
  uiView.webContents.loadFile(path.join(__dirname, 'ui', 'index.html'));
  uiOnTop = null;
  uiView.webContents.on('will-navigate', (e) => e.preventDefault());
  uiView.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  setWindowButtons(false);
  win.on('resize', layout);
  win.on('enter-full-screen', () => uiView?.webContents.send('fullscreen', true));
  win.on('leave-full-screen', () => uiView?.webContents.send('fullscreen', false));
  win.on('closed', () => {
    for (const id of [...views.keys()]) destroyView(id);
    win = null;
    uiView = null;
  });

  // Open a starting tab on first launch.
  const space = store.activeSpace();
  if (!space.tabs.length && !space.activeTabId) {
    const tab = store.addTab(space.id, 'https://www.google.com');
    space.activeTabId = tab.id;
  }
  layout();
}

function urlFromArgs(argv) {
  return argv.find((a) => /^https?:\/\//i.test(a));
}

// Links clicked in other apps arrive here once Bend is the default browser.
app.on('open-url', (event, url) => {
  event.preventDefault();
  openMiniWindow(url);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const url = urlFromArgs(argv);
    if (url) openMiniWindow(url);
    else if (win) win.focus();
  });

  app.whenReady().then(async () => {
    store = new Store(app.getPath('userData'));
    grouper = new Grouper({
      store,
      // Packaged builds ship the model; dev runs download it once into userData.
      bundledDir: app.isPackaged ? path.join(process.resourcesPath, 'models') : path.join(__dirname, '..', 'models'),
      cacheDir: path.join(app.getPath('userData'), 'models'),
      onChange: refresh,
    });
    // Let extensions reach desktop apps (password managers) that registered
    // with other browsers on this machine.
    try {
      const hosts = syncNativeHosts(path.join(app.getPath('userData'), 'NativeMessagingHosts'));
      if (hosts.length) console.log('[bend] native messaging hosts:', hosts.join(', '));
    } catch (err) {
      console.warn('[bend] native host sync failed:', err.message);
    }
    extensions = new Extensions({
      createTab: (details) => {
        const tab = store.addTab(store.state.activeSpaceId, details.url || 'about:blank');
        if (details.active === false) refresh();
        else activateTab(tab.id);
        return [getView(tab.id).webContents, win];
      },
      selectTab: (wc) => {
        const id = [...views.entries()].find(([, v]) => v.webContents === wc)?.[0];
        if (id) activateTab(id);
      },
      removeTab: (wc) => {
        const id = [...views.entries()].find(([, v]) => v.webContents === wc)?.[0];
        if (id) closeTab(id);
      },
      onChange: () => pushState(),
    });
    registerIpc();
    buildMenu();
    // Load installed extensions into every space before any page opens, so
    // their content scripts run on the first load.
    await Promise.all([...store.state.spaces.map((s) => s.id), 'favorites'].map((key) => extensions.setup(sessionFor(key))));
    createWindow();
    setInterval(archiveStaleTabs, 60 * 1000);
    archiveStaleTabs();

    const startUrl = !isMac && urlFromArgs(process.argv.slice(1));
    for (const url of [...pendingUrls, ...(startUrl ? [startUrl] : [])]) openMiniWindow(url);
    pendingUrls.length = 0;

    app.on('activate', () => {
      if (!win) createWindow();
    });
  });
}

app.on('before-quit', () => {
  grouper?.stop();
  if (store) store.flush();
});
app.on('window-all-closed', () => {
  if (store) store.flush();
  if (!isMac) app.quit();
});
