// Sidebar and command bar. All state lives in the main process; this file only
// renders what it is sent and forwards clicks, drags and keys back.

const api = window.bend;
let state = null;
let archiveOpen = false;
let renaming = null; // { kind: 'space' | 'folder', id }
let drag = null; // { kind: 'tab' | 'fav', id }

const $ = (id) => document.getElementById(id);

// Small DOM builder so page titles are always inserted as text, never as HTML.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'style') el.style.cssText = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return u.protocol.replace(':', '');
    return u.hostname.replace(/^www\./, '') || url;
  } catch {
    return url || '';
  }
}

function favicon(tab, size = 16) {
  const fallback = (hostOf(tab.url)[0] || '•').toUpperCase();
  const box = h('span', { class: 'favicon' });
  if (tab.favicon && /^(https?|data):/.test(tab.favicon)) {
    box.classList.add('has-img');
    const img = h('img', { src: tab.favicon, alt: '', width: size, height: size });
    img.addEventListener('error', () => {
      box.classList.remove('has-img');
      box.textContent = fallback;
    });
    box.append(img);
  } else {
    box.textContent = fallback;
  }
  return box;
}

function timeAgo(ms) {
  const mins = Math.round((Date.now() - ms) / 60000);
  if (mins < 60) return `${Math.max(mins, 1)}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function activeSpace() {
  return state.spaces.find((s) => s.id === state.activeSpaceId);
}

function findAnyTab(id) {
  for (const space of state.spaces) {
    const tab = space.tabs.find((t) => t.id === id);
    if (tab) return tab;
  }
  return state.favorites.find((f) => f.id === id) || null;
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  if (!state) return;
  const space = activeSpace();
  const root = document.documentElement;
  root.style.setProperty('--space-color', space.color);
  root.style.setProperty('--sidebar-width', `${state.settings.sidebarWidth}px`);
  document.body.classList.toggle('mac', state.platform === 'darwin');
  document.body.classList.toggle('sidebar-hidden', !state.settings.sidebarVisible);
  document.body.classList.toggle('peeking', !!state.peeking);
  document.body.classList.toggle('archive-open', archiveOpen);

  $('btn-back').disabled = !state.nav.canGoBack;
  $('btn-forward').disabled = !state.nav.canGoForward;
  $('btn-sidebar').title = state.settings.sidebarVisible ? 'Hide sidebar (⌘S)' : 'Keep sidebar open (⌘S)';

  const activeTab = space.activeTabId ? findAnyTab(space.activeTabId) : null;
  $('url-bar').textContent = activeTab ? hostOf(activeTab.url) : 'Search or enter URL…';
  $('url-bar').classList.toggle('empty', !activeTab);

  renderFavorites(space);
  renderSpaceTitle(space);
  renderTabs(space);
  renderSpaces();
  renderArchive();
}

function renderFavorites(space) {
  const tiles = state.favorites.map((fav) => {
    const isActive = fav.id === space.activeTabId || fav.id === space.splitTabId;
    const tile = h(
      'button',
      {
        class: `fav${isActive ? ' active' : ''}${state.loaded.includes(fav.id) ? ' loaded' : ''}`,
        title: `${fav.title}\n${fav.url}`,
        draggable: 'true',
        onClick: () => api.send('tab:activate', fav.id),
        onContextMenu: (e) => {
          e.preventDefault();
          api.send('tab:menu', fav.id);
        },
      },
      state.loading.includes(fav.id) ? h('span', { class: 'spinner' }) : favicon(fav, 20),
    );
    tile.addEventListener('dragstart', (e) => startDrag(e, 'fav', fav.id));
    tile.addEventListener('dragend', endDrag);
    tile.addEventListener('dragover', (e) => {
      if (drag?.kind !== 'fav' || drag.id === fav.id) return;
      e.preventDefault();
      clearDropMarks();
      tile.classList.add('drop-before');
    });
    tile.addEventListener('drop', (e) => {
      if (drag?.kind !== 'fav') return;
      e.preventDefault();
      e.stopPropagation();
      api.send('fav:reorder', drag.id, fav.id);
      endDrag();
    });
    return tile;
  });
  $('favorites').replaceChildren(...tiles);
}

const favZone = $('favorites');
favZone.addEventListener('dragover', (e) => {
  if (!drag) return;
  e.preventDefault();
  if (drag.kind === 'tab') favZone.classList.add('drop-target');
});
favZone.addEventListener('dragleave', () => favZone.classList.remove('drop-target'));
favZone.addEventListener('drop', (e) => {
  e.preventDefault();
  if (drag?.kind === 'tab') api.send('fav:add', drag.id);
  else if (drag?.kind === 'fav') api.send('fav:reorder', drag.id, null);
  endDrag();
});

function renameInput(value, onDone) {
  const input = h('input', { class: 'rename-input', value });
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    renaming = null;
    if (save && input.value.trim()) onDone(input.value.trim());
    render();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
  return input;
}

function renderSpaceTitle(space) {
  const box = $('space-title');
  if (renaming?.kind === 'space' && renaming.id === space.id) {
    if (!box.querySelector('input')) {
      box.replaceChildren(renameInput(space.name, (name) => api.send('space:rename', space.id, name)));
    }
    return;
  }
  box.textContent = space.name;
  box.title = 'Double-click to rename, right-click for options';
}

function tabRow(tab, space, { inFolder = false } = {}) {
  const isActive = tab.id === space.activeTabId;
  const isSplit = tab.id === space.splitTabId;
  const isLoading = state.loading.includes(tab.id);
  const loaded = state.loaded.includes(tab.id);
  const row = h(
    'div',
    {
      class: `row tab${isActive ? ' active' : ''}${isSplit ? ' split' : ''}${inFolder ? ' in-folder' : ''}${
        tab.pinned && !loaded ? ' unloaded' : ''
      }`,
      draggable: 'true',
      title: `${tab.title}\n${tab.url}`,
      onClick: () => api.send('tab:activate', tab.id),
      onAuxClick: (e) => {
        if (e.button === 1) api.send('tab:close', tab.id);
      },
      onContextMenu: (e) => {
        e.preventDefault();
        api.send('tab:menu', tab.id);
      },
    },
    isLoading ? h('span', { class: 'spinner' }) : favicon(tab),
    h('span', { class: 'title' }, tab.title || hostOf(tab.url)),
    isSplit || (isActive && space.splitTabId) ? h('span', { class: 'badge', title: 'In Split View' }, icon('split', 14)) : null,
    h(
      'button',
      {
        class: 'close',
        title: tab.pinned ? 'Unload' : 'Close (⌘W)',
        onClick: (e) => {
          e.stopPropagation();
          api.send('tab:close', tab.id);
        },
      },
      icon(tab.pinned ? 'minus' : 'close', 13),
    ),
  );

  row.addEventListener('dragstart', (e) => startDrag(e, 'tab', tab.id));
  row.addEventListener('dragend', endDrag);
  row.addEventListener('dragover', (e) => {
    if (drag?.kind !== 'tab' || drag.id === tab.id) return;
    e.preventDefault();
    clearDropMarks();
    row.classList.add('drop-before');
  });
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (drag?.kind === 'tab' && drag.id !== tab.id) {
      api.send('tab:reorder', drag.id, tab.id, tab.pinned, tab.folderId || null);
    }
    endDrag();
  });
  return row;
}

function folderRow(folder, tabs) {
  const editing = renaming?.kind === 'folder' && renaming.id === folder.id;
  const row = h(
    'div',
    {
      class: `row folder${folder.collapsed ? '' : ' open'}`,
      onClick: () => api.send('folder:toggle', folder.id),
      onDblClick: () => startRename('folder', folder.id),
      onContextMenu: (e) => {
        e.preventDefault();
        api.send('folder:menu', folder.id);
      },
    },
    h('span', { class: 'chevron' }, icon('chevron', 12)),
    icon(folder.collapsed ? 'folder' : 'folderOpen', 16),
    editing
      ? renameInput(folder.name, (name) => api.send('folder:rename', folder.id, name))
      : h('span', { class: 'title' }, folder.name),
    folder.collapsed && tabs.length ? h('span', { class: 'count' }, tabs.length) : null,
  );
  row.addEventListener('dragover', (e) => {
    if (drag?.kind !== 'tab') return;
    e.preventDefault();
    clearDropMarks();
    row.classList.add('drop-into');
  });
  row.addEventListener('dragleave', () => row.classList.remove('drop-into'));
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (drag?.kind === 'tab') api.send('tab:reorder', drag.id, null, true, folder.id);
    endDrag();
  });
  return row;
}

function renderTabs(space) {
  const pinned = space.tabs.filter((t) => t.pinned);
  // Don't rebuild the pinned list while a folder name is being typed.
  const typing = renaming?.kind === 'folder' && $('pinned').querySelector('.rename-input');
  if (!typing) renderPinned(space, pinned);
  const today = space.tabs.filter((t) => !t.pinned);
  $('tabs').replaceChildren(...today.map((t) => tabRow(t, space)));
  $('btn-clear').hidden = today.length === 0;
}

function renderPinned(space, pinned) {
  const rows = [];
  for (const folder of space.folders) {
    const inside = pinned.filter((t) => t.folderId === folder.id);
    rows.push(folderRow(folder, inside));
    if (!folder.collapsed) rows.push(...inside.map((t) => tabRow(t, space, { inFolder: true })));
  }
  const folderIds = new Set(space.folders.map((f) => f.id));
  rows.push(...pinned.filter((t) => !folderIds.has(t.folderId)).map((t) => tabRow(t, space)));
  $('pinned').replaceChildren(...rows);
}

// Dropping on empty space in a section moves the tab to the end of it.
for (const id of ['pinned', 'tabs']) {
  const section = $(id);
  section.addEventListener('dragover', (e) => {
    if (drag?.kind === 'tab') e.preventDefault();
  });
  section.addEventListener('drop', (e) => {
    e.preventDefault();
    if (drag?.kind === 'tab') api.send('tab:reorder', drag.id, null, section.dataset.pinned === 'true', null);
    endDrag();
  });
}

function startDrag(e, kind, id) {
  drag = { kind, id };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', id);
  requestAnimationFrame(() => document.body.classList.add('dragging'));
}

function endDrag() {
  drag = null;
  document.body.classList.remove('dragging');
  favZone.classList.remove('drop-target');
  clearDropMarks();
}

function clearDropMarks() {
  document.querySelectorAll('.drop-before, .drop-into').forEach((el) => el.classList.remove('drop-before', 'drop-into'));
}

function renderSpaces() {
  $('spaces').replaceChildren(
    ...state.spaces.map((space, i) =>
      h('button', {
        class: `space-dot${space.id === state.activeSpaceId ? ' active' : ''}`,
        title: `${space.name} (⌘${i + 1})`,
        onClick: () => api.send('space:switch', space.id),
        onContextMenu: (e) => {
          e.preventDefault();
          api.send('space:menu', space.id);
        },
      }),
    ),
  );
}

function renderArchive() {
  $('archive-panel').hidden = !archiveOpen;
  if (!archiveOpen) return;
  const list = state.archive.map((entry, index) =>
    h(
      'div',
      {
        class: 'row archive-item',
        title: entry.url,
        onClick: () => {
          archiveOpen = false;
          api.send('archive:restore', index);
        },
      },
      favicon(entry),
      h('span', { class: 'title' }, entry.title || entry.url),
      h('span', { class: 'when' }, timeAgo(entry.archivedAt)),
    ),
  );
  if (!list.length) list.push(h('div', { class: 'row ghost' }, 'Nothing archived yet'));
  $('archive-list').replaceChildren(...list);
}

// Swipe two fingers sideways over the sidebar to change space.
let swipe = 0;
let swipeTimer = null;
$('sidebar').addEventListener(
  'wheel',
  (e) => {
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    swipe += e.deltaX;
    clearTimeout(swipeTimer);
    swipeTimer = setTimeout(() => (swipe = 0), 200);
    if (Math.abs(swipe) > 120) {
      api.send('space:cycle', swipe > 0 ? 1 : -1);
      swipe = 0;
      clearTimeout(swipeTimer);
      swipeTimer = setTimeout(() => {}, 0);
    }
  },
  { passive: true },
);

// ---------------------------------------------------------------------------
// Command bar

const palette = {
  mode: 'new',
  results: [],
  selected: 0,
};

const COLORS = ['#7c6cf2', '#e8735a', '#3fa37a', '#3a8ee6', '#d4a72c', '#c95fa8', '#8a8f98'];

function commands() {
  const space = activeSpace();
  const archiveOptions = [
    [12, '12 hours'],
    [24, '24 hours'],
    [168, '7 days'],
    [720, '30 days'],
    [0, 'never'],
  ];
  const list = [
    { label: 'New Space', run: () => api.send('space:create') },
    { label: 'New Folder', run: () => api.send('folder:create') },
    { label: 'New Mini Window', run: () => api.send('mini:new') },
    { label: `Rename Space “${space.name}”`, run: () => startRename('space', space.id) },
    {
      label: 'Change Space Color',
      run: () => {
        const next = COLORS[(COLORS.indexOf(space.color) + 1) % COLORS.length];
        api.send('space:color', space.id, next);
      },
    },
    { label: 'Toggle Sidebar', run: () => api.send('sidebar:toggle') },
    { label: 'Clear Today’s Tabs', run: () => api.send('tabs:clear') },
    { label: 'Reopen Closed Tab', run: () => api.send('archive:restore', 0) },
    { label: 'Show Archived Tabs', run: () => toggleArchive(true) },
    { label: 'Clear Archive', run: () => api.send('archive:clear') },
    ...archiveOptions.map(([hours, text]) => ({
      label: `Archive Tabs After ${text}${state.settings.archiveAfterHours === hours ? ' ✓' : ''}`,
      run: () => api.send('settings:archiveAfter', hours),
    })),
  ];
  if (space.activeTabId && state.favorites.every((f) => f.id !== space.activeTabId)) {
    list.unshift({ label: 'Add Current Tab to Favorites', run: () => api.send('fav:add', space.activeTabId) });
  }
  if (space.splitTabId) list.unshift({ label: 'Close Split View', run: () => api.send('split:close') });
  for (const tab of space.tabs) {
    if (tab.id !== space.activeTabId && tab.id !== space.splitTabId && space.activeTabId) {
      list.push({ label: `Split View with “${tab.title || hostOf(tab.url)}”`, run: () => api.send('split:open', tab.id) });
    }
  }
  return list;
}

function looksLikeUrl(text) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || (!/\s/.test(text) && /\.[a-z]{2,}(\/|:|$)/i.test(text)) || /^localhost/i.test(text);
}

function matches(text, query) {
  return text && text.toLowerCase().includes(query);
}

function buildResults(raw) {
  const query = raw.trim().toLowerCase();
  const results = [];
  const navAction = palette.mode === 'current' ? 'tab:navigate' : 'tab:open';

  if (query) {
    const isUrl = looksLikeUrl(raw.trim());
    results.push({
      kind: isUrl ? 'Open' : 'Search',
      text: raw.trim(),
      lead: isUrl ? 'globe' : 'search',
      run: () => api.send(navAction, raw.trim()),
    });
  }

  const seen = new Set();
  const tabResults = [];
  const add = (tab, kind) => {
    seen.add(tab.url);
    tabResults.push({
      kind,
      text: tab.title || tab.url,
      sub: hostOf(tab.url),
      tab,
      run: () => api.send('tab:activate', tab.id),
    });
  };
  for (const fav of state.favorites) {
    if (!query || matches(fav.title, query) || matches(fav.url, query)) add(fav, 'Favorite');
  }
  for (const space of state.spaces) {
    for (const tab of space.tabs) {
      if (query && !matches(tab.title, query) && !matches(tab.url, query)) continue;
      add(tab, space.id === state.activeSpaceId ? 'Switch to Tab' : `Tab in ${space.name}`);
    }
  }
  if (!query) tabResults.sort((a, b) => (b.tab.lastActive || 0) - (a.tab.lastActive || 0));
  results.push(...tabResults.slice(0, query ? 8 : 7));

  if (query) {
    let added = 0;
    for (const entry of state.history) {
      if (added >= 6) break;
      if (seen.has(entry.url)) continue;
      if (!matches(entry.title, query) && !matches(entry.url, query)) continue;
      seen.add(entry.url);
      added++;
      results.push({
        kind: 'History',
        text: entry.title || entry.url,
        sub: hostOf(entry.url),
        tab: entry,
        run: () => api.send(navAction, entry.url),
      });
    }
  }

  const cmds = commands().filter((c) => !query || matches(c.label, query));
  for (const cmd of cmds.slice(0, query ? 6 : 4)) {
    results.push({ kind: 'Command', text: cmd.label, lead: 'command', run: cmd.run });
  }
  return results;
}

function renderPalette() {
  const rows = palette.results.map((r, i) =>
    h(
      'div',
      {
        class: `result${i === palette.selected ? ' selected' : ''}`,
        onMouseMove: () => {
          if (palette.selected !== i) {
            palette.selected = i;
            renderPalette();
          }
        },
        onClick: () => runResult(i),
      },
      r.tab ? favicon(r.tab) : h('span', { class: 'lead' }, icon(r.lead || 'globe', 16)),
      h('span', { class: 'text' }, r.text, r.sub ? h('span', { class: 'sub' }, r.sub) : null),
      h('span', { class: 'kind' }, r.kind),
    ),
  );
  $('palette-results').replaceChildren(...rows);
  $('palette-results').children[palette.selected]?.scrollIntoView({ block: 'nearest' });
}

function updatePalette() {
  palette.results = buildResults($('palette-input').value);
  palette.selected = 0;
  renderPalette();
}

function openPalette({ mode, url }) {
  palette.mode = mode;
  const input = $('palette-input');
  input.value = url || '';
  input.placeholder = mode === 'current' ? 'Enter URL or search' : 'Search or enter URL…';
  $('overlay').hidden = false;
  updatePalette();
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

function closePalette() {
  if ($('overlay').hidden) return;
  $('overlay').hidden = true;
  api.send('overlay', false);
}

function runResult(i) {
  const result = palette.results[i];
  closePalette();
  if (result) result.run();
}

$('palette-input').addEventListener('input', updatePalette);
$('palette-input').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
    e.preventDefault();
    palette.selected = Math.min(palette.selected + 1, palette.results.length - 1);
    renderPalette();
  } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
    e.preventDefault();
    palette.selected = Math.max(palette.selected - 1, 0);
    renderPalette();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    runResult(palette.selected);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closePalette();
  }
});
$('overlay').addEventListener('mousedown', (e) => {
  if (e.target === $('overlay')) closePalette();
});

// ---------------------------------------------------------------------------
// Sidebar controls

function startRename(kind, id) {
  if (kind === 'space' && id !== state.activeSpaceId) api.send('space:switch', id);
  renaming = { kind, id };
  render();
}

function toggleArchive(open = !archiveOpen) {
  archiveOpen = open;
  render();
}

$('btn-back').addEventListener('click', () => api.send('nav:back'));
$('btn-forward').addEventListener('click', () => api.send('nav:forward'));
$('btn-reload').addEventListener('click', () => api.send('nav:reload'));
$('btn-sidebar').addEventListener('click', () => api.send('sidebar:toggle'));
$('url-bar').addEventListener('click', () => api.send('command-bar', 'current'));
$('new-tab').addEventListener('click', () => api.send('command-bar', 'new'));
$('btn-clear').addEventListener('click', () => api.send('tabs:clear'));
$('btn-new-space').addEventListener('click', () => api.send('space:create'));
$('btn-archive').addEventListener('click', () => toggleArchive());
$('archive-clear').addEventListener('click', () => api.send('archive:clear'));
$('space-title').addEventListener('dblclick', () => startRename('space', state.activeSpaceId));
$('space-title').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  api.send('space:menu', state.activeSpaceId);
});

// Peeking: hover the left edge to slide the hidden sidebar out, leave it to hide again.
$('hotzone').addEventListener('mouseenter', () => api.send('peek', true));
$('sidebar').addEventListener('mouseleave', (e) => {
  if (state?.peeking && !document.body.classList.contains('dragging')) api.send('peek', false);
});

// ---------------------------------------------------------------------------
// Wiring

api.on('state', (next) => {
  state = next;
  render();
  if (!$('overlay').hidden) {
    const keep = palette.selected;
    palette.results = buildResults($('palette-input').value);
    palette.selected = Math.min(keep, Math.max(palette.results.length - 1, 0));
    renderPalette();
  }
});
api.on('command-bar', openPalette);
api.on('command-bar-close', () => {
  $('overlay').hidden = true;
});
api.on('rename-space', (id) => startRename('space', id));
api.on('rename-folder', (id) => startRename('folder', id));
api.send('ui-ready');
