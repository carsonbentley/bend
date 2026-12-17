// Main process: owns the window, one WebContentsView per open tab, and the
// sidebar/command-bar UI view that sits beside (or, for the command bar, over) them.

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

const isMac = process.platform === 'darwin';
const CONTENT_INSET = 8; // gap around the page so it reads as a card on the space color
const ALWAYS_ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

// Some sites (Google sign-in in particular) refuse browsers that announce Electron.
app.userAgentFallback = app.userAgentFallback
  .replace(/\sElectron\/\S+/, '')
  .replace(new RegExp(`\\s${app.getName()}\\/\\S+`, 'i'), '');

let store;
let win;
let uiView;
let overlayOpen = false;
const views = new Map(); // tabId -> WebContentsView
const loading = new Set(); // tabIds currently loading
const permissionDecisions = new Map(); // "origin|permission" -> boolean, for this run only
const configuredSessions = new Set();

// ---------------------------------------------------------------------------
// URL helpers

function toUrl(input) {
  const text = input.trim();
  if (!text) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[a-z0-9.-]+:\d+/i.test(text)) return text;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(text)) return `http://${text}`;
  if (!/\s/.test(text) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(text)) return `https://${text}`;
  return store.state.settings.searchUrl.replace('%s', encodeURIComponent(text));
}

// ---------------------------------------------------------------------------
// Sessions: each space is its own profile, so logins and cookies stay separate.

function sessionFor(spaceId) {
  const partition = `persist:space-${spaceId}`;
  const ses = session.fromPartition(partition);
  if (!configuredSessions.has(partition)) {
    configuredSessions.add(partition);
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
          detail: 'Your choice is remembered until Drift restarts.',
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

// ---------------------------------------------------------------------------
// Tab views

function getView(tabId) {
  if (views.has(tabId)) return views.get(tabId);
  const found = store.findTab(tabId);
  if (!found) return null;
  const { space, tab } = found;

  const view = new WebContentsView({
    webPreferences: {
      session: sessionFor(space.id),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (typeof view.setBorderRadius === 'function') view.setBorderRadius(10);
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
    update({ url });
    store.addHistory(url, wc.getTitle());
  });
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

  // Links that want a new window open as a new tab in the same space.
  wc.setWindowOpenHandler(({ url, disposition }) => {
    const current = store.findTab(tabId);
    if (current) {
      const newTab = store.addTab(current.space.id, url);
      if (disposition !== 'background-tab') activateTab(newTab.id);
      else pushState();
    }
    return { action: 'deny' };
  });

  wc.on('context-menu', (_e, params) => showPageMenu(tabId, params));

  views.set(tabId, view);
  wc.loadURL(tab.url).catch(() => {}); // load errors show as an error page in the tab
  return view;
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

  const left = sidebar + (sidebar ? 0 : CONTENT_INSET);
  const areaW = Math.max(0, width - left - CONTENT_INSET);
  const areaH = Math.max(0, height - CONTENT_INSET * 2);
  const gap = CONTENT_INSET;
  const each = shown.length === 2 ? Math.floor((areaW - gap) / 2) : areaW;

  shown.forEach((id, i) => {
    const view = views.get(id);
    if (!view) return;
    win.contentView.addChildView(view);
    view.setBounds({ x: left + i * (each + gap), y: CONTENT_INSET, width: each, height: areaH });
  });

  // The UI view goes on top so the command bar can draw over pages.
  win.contentView.addChildView(uiView);
  uiView.setBounds(overlayOpen ? { x: 0, y: 0, width, height } : { x: 0, y: 0, width: sidebar, height });
  win.setBackgroundColor(space.color);
}

// ---------------------------------------------------------------------------
// State sent to the UI

function pushState() {
  if (!uiView || uiView.webContents.isDestroyed()) return;
  const wc = activeWebContents();
  uiView.webContents.send('state', {
    ...store.state,
    platform: process.platform,
    loading: [...loading],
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
  const { space, tab } = found;
  store.state.activeSpaceId = space.id;
  if (space.splitTabId === tabId) {
    // Clicking the right-hand pane's tab just focuses it.
  } else if (space.splitTabId && space.activeTabId !== tabId) {
    space.splitTabId = null; // picking another tab leaves split view
  }
  if (space.splitTabId !== tabId) space.activeTabId = tabId;
  tab.lastActive = Date.now();
  store.save();
  refresh();
  getView(tabId)?.webContents.focus();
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
  destroyView(tabId);
  store.removeTab(tabId);
  refresh();
}

function togglePin(tabId) {
  const found = store.findTab(tabId);
  if (!found) return;
  const { space, tab } = found;
  tab.pinned = !tab.pinned;
  // Keep pinned tabs together at the top of the list.
  space.tabs = [...space.tabs.filter((t) => t.pinned), ...space.tabs.filter((t) => !t.pinned)];
  store.save();
  refresh();
}

function moveTab(tabId, toSpaceId) {
  const found = store.findTab(tabId);
  const target = store.space(toSpaceId);
  if (!found || !target || found.space.id === toSpaceId) return;
  const url = found.tab.url;
  // A tab can't change session, so it reopens in the target space's profile.
  destroyView(tabId);
  store.removeTab(tabId, { archive: false });
  openTab(url, { spaceId: toSpaceId });
}

function reorderTab(tabId, beforeTabId, pinned) {
  const found = store.findTab(tabId);
  if (!found) return;
  const { space, tab } = found;
  tab.pinned = !!pinned;
  const rest = space.tabs.filter((t) => t.id !== tabId);
  const idx = beforeTabId ? rest.findIndex((t) => t.id === beforeTabId) : -1;
  if (idx === -1) rest.push(tab);
  else rest.splice(idx, 0, tab);
  space.tabs = [...rest.filter((t) => t.pinned), ...rest.filter((t) => !t.pinned)];
  store.save();
  refresh();
}

function openSplit(tabId) {
  const space = store.activeSpace();
  if (!space.activeTabId || tabId === space.activeTabId) return;
  if (!space.tabs.some((t) => t.id === tabId)) return;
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
  overlayOpen = open;
  layout();
  if (open) uiView.webContents.focus();
  else activeWebContents()?.focus();
}

function openCommandBar(mode) {
  setOverlay(true);
  const tab = activeTab();
  uiView.webContents.send('command-bar', { mode, url: mode === 'current' && tab ? tab.url : '' });
}

function setSidebar(visible) {
  store.state.settings.sidebarVisible = visible;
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
// Context menus

function showTabMenu(tabId) {
  const found = store.findTab(tabId);
  if (!found) return;
  const { space, tab } = found;
  const others = store.state.spaces.filter((s) => s.id !== space.id);
  const template = [
    { label: tab.pinned ? 'Unpin' : 'Pin', click: () => togglePin(tabId) },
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

function showSpaceMenu(spaceId) {
  const template = [
    { label: 'Rename…', click: () => uiView.webContents.send('rename-space', spaceId) },
    { label: 'Delete Space', enabled: store.state.spaces.length > 1, click: () => deleteSpace(spaceId) },
  ];
  Menu.buildFromTemplate(template).popup({ window: win });
}

function showPageMenu(tabId, params) {
  const wc = views.get(tabId)?.webContents;
  if (!wc) return;
  const template = [];
  if (params.linkURL) {
    template.push(
      { label: 'Open Link in New Tab', click: () => openTab(params.linkURL, { background: true }) },
      { label: 'Open Link in Split View', click: () => {
        const found = store.findTab(tabId);
        const tab = store.addTab(found.space.id, params.linkURL);
        openSplit(tab.id);
      } },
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
  Menu.buildFromTemplate(template).popup({ window: win });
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
        { label: 'Open Location…', accelerator: 'CmdOrCtrl+L', click: () => openCommandBar('current') },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => closeTab(activeTab()?.id) },
        { label: 'Reopen Closed Tab', accelerator: 'CmdOrCtrl+Shift+T', click: () => restoreArchived(0) },
        { type: 'separator' },
        { label: 'Pin / Unpin Tab', accelerator: 'CmdOrCtrl+D', click: () => activeTab() && togglePin(activeTab().id) },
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
        { label: 'Developer Tools for Drift UI', click: () => uiView.webContents.openDevTools({ mode: 'detach' }) },
        { role: 'togglefullscreen' },
      ],
    },
    { label: 'Spaces', submenu: spaceItems },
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
// IPC from the UI

function registerIpc() {
  ipcMain.on('ui-ready', pushState);
  ipcMain.on('tab:activate', (_e, id) => activateTab(id));
  ipcMain.on('tab:close', (_e, id) => closeTab(id));
  ipcMain.on('tab:pin', (_e, id) => togglePin(id));
  ipcMain.on('tab:menu', (_e, id) => showTabMenu(id));
  ipcMain.on('tab:reorder', (_e, id, beforeId, pinned) => reorderTab(id, beforeId, pinned));
  ipcMain.on('tab:open', (_e, input) => openTab(input));
  ipcMain.on('tab:navigate', (_e, input) => navigateActive(input));
  ipcMain.on('split:open', (_e, id) => openSplit(id));
  ipcMain.on('split:close', closeSplit);
  ipcMain.on('nav:back', () => activeWebContents()?.navigationHistory.goBack());
  ipcMain.on('nav:forward', () => activeWebContents()?.navigationHistory.goForward());
  ipcMain.on('nav:reload', () => activeWebContents()?.reload());
  ipcMain.on('space:switch', (_e, id) => switchSpace(id));
  ipcMain.on('space:create', (_e, name) => {
    const space = store.addSpace(name || `Space ${store.state.spaces.length + 1}`);
    switchSpace(space.id);
  });
  ipcMain.on('space:rename', (_e, id, name) => {
    const space = store.space(id);
    if (space && name.trim()) {
      space.name = name.trim();
      store.save();
      pushState();
    }
  });
  ipcMain.on('space:color', (_e, id, color) => {
    const space = store.space(id);
    if (space && /^#[0-9a-f]{6}$/i.test(color)) {
      space.color = color;
      store.save();
      refresh();
    }
  });
  ipcMain.on('space:menu', (_e, id) => showSpaceMenu(id));
  ipcMain.on('archive:restore', (_e, index) => restoreArchived(index));
  ipcMain.on('archive:clear', () => {
    store.state.archive = [];
    store.save();
    pushState();
  });
  ipcMain.on('settings:archiveAfter', (_e, hours) => {
    store.state.settings.archiveAfterHours = Number(hours) || 0;
    store.save();
    pushState();
  });
  ipcMain.on('sidebar:toggle', () => setSidebar(!store.state.settings.sidebarVisible));
  ipcMain.on('overlay', (_e, open) => setOverlay(!!open));
  ipcMain.on('command-bar', (_e, mode) => openCommandBar(mode));
}

// ---------------------------------------------------------------------------
// Startup

function createWindow() {
  win = new BaseWindow({
    width: 1400,
    height: 900,
    minWidth: 700,
    minHeight: 400,
    title: 'Drift',
    backgroundColor: store.activeSpace().color,
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 } } : {}),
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
  uiView.webContents.on('will-navigate', (e) => e.preventDefault());
  uiView.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('resize', layout);
  win.on('closed', () => {
    win = null;
  });

  // Open a starting tab on first launch.
  const space = store.activeSpace();
  if (!space.tabs.length) {
    const tab = store.addTab(space.id, 'https://www.google.com');
    space.activeTabId = tab.id;
  }
  layout();
}

app.whenReady().then(() => {
  store = new Store(app.getPath('userData'));
  registerIpc();
  buildMenu();
  createWindow();
  setInterval(archiveStaleTabs, 60 * 1000);
  archiveStaleTabs();

  app.on('activate', () => {
    if (!win) createWindow();
  });
});

app.on('before-quit', () => store && store.flush());
app.on('window-all-closed', () => {
  for (const id of [...views.keys()]) destroyView(id);
  store.flush();
  if (!isMac) app.quit();
});
