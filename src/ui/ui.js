// Sidebar and command bar. All state lives in the main process; this file only
// renders what it is sent and forwards clicks and keys back.

const api = window.drift;
let state = null;
let archiveOpen = false;
let renamingSpaceId = null;
let draggingTabId = null;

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
    return u.hostname.replace(/^www\./, '') || url;
  } catch {
    return url || '';
  }
}

function favicon(tab) {
  const fallback = (hostOf(tab.url)[0] || '•').toUpperCase();
  const box = h('span', { class: 'icon' });
  if (tab.favicon && /^(https?|data):/.test(tab.favicon)) {
    const img = h('img', { src: tab.favicon, alt: '' });
    img.addEventListener('error', () => {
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

// ---------------------------------------------------------------------------
// Sidebar rendering

function render() {
  if (!state) return;
  const space = activeSpace();
  const root = document.documentElement;
  root.style.setProperty('--space-color', space.color);
  root.style.setProperty('--sidebar-width', `${state.settings.sidebarWidth}px`);
  document.body.classList.toggle('mac', state.platform === 'darwin');
  document.body.classList.toggle('sidebar-hidden', !state.settings.sidebarVisible);
  document.body.classList.toggle('archive-open', archiveOpen);

  $('btn-back').disabled = !state.nav.canGoBack;
  $('btn-forward').disabled = !state.nav.canGoForward;

  const activeTab = space.tabs.find((t) => t.id === space.activeTabId);
  $('url-pill').textContent = activeTab ? hostOf(activeTab.url) : 'Search or enter address';

  renderSpaceTitle(space);
  renderTabs(space);
  renderSpaces();
  renderArchive();
}

function renderSpaceTitle(space) {
  const box = $('space-title');
  // Don't rebuild the rename box while someone is typing in it.
  if (renamingSpaceId === space.id && box.querySelector('input')) return;
  box.replaceChildren();
  if (renamingSpaceId === space.id) {
    const input = h('input', { class: 'rename-input', value: space.name });
    const finish = (save) => {
      if (renamingSpaceId !== space.id) return;
      renamingSpaceId = null;
      if (save) api.send('space:rename', space.id, input.value);
      render();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    box.append(input);
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  } else {
    box.textContent = space.name;
    box.title = 'Double-click to rename, right-click for options';
  }
}

function tabRow(tab, space) {
  const isActive = tab.id === space.activeTabId;
  const isSplit = tab.id === space.splitTabId;
  const isLoading = state.loading.includes(tab.id);
  const row = h(
    'div',
    {
      class: `row tab${isActive ? ' active' : ''}${isSplit ? ' split' : ''}`,
      draggable: 'true',
      title: `${tab.title}\n${tab.url}`,
      dataset: { id: tab.id },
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
    isSplit || (isActive && space.splitTabId) ? h('span', { class: 'badge' }, '◫') : null,
    h(
      'button',
      {
        class: 'close',
        title: tab.pinned ? 'Unpin' : 'Close (⌘/Ctrl+W)',
        onClick: (e) => {
          e.stopPropagation();
          api.send(tab.pinned ? 'tab:pin' : 'tab:close', tab.id);
        },
      },
      tab.pinned ? '–' : '×',
    ),
  );

  row.addEventListener('dragstart', (e) => {
    draggingTabId = tab.id;
    e.dataTransfer.effectAllowed = 'move';
  });
  row.addEventListener('dragend', () => {
    draggingTabId = null;
    clearDropMarks();
  });
  row.addEventListener('dragover', (e) => {
    if (!draggingTabId || draggingTabId === tab.id) return;
    e.preventDefault();
    clearDropMarks();
    row.classList.add('drop-before');
  });
  row.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (draggingTabId && draggingTabId !== tab.id) {
      api.send('tab:reorder', draggingTabId, tab.id, tab.pinned);
    }
    clearDropMarks();
  });
  return row;
}

function clearDropMarks() {
  document.querySelectorAll('.drop-before').forEach((el) => el.classList.remove('drop-before'));
}

function renderTabs(space) {
  $('pinned').replaceChildren(...space.tabs.filter((t) => t.pinned).map((t) => tabRow(t, space)));
  $('tabs').replaceChildren(...space.tabs.filter((t) => !t.pinned).map((t) => tabRow(t, space)));
}

// Dropping on empty space in a section moves the tab to the end of it.
for (const id of ['pinned', 'tabs']) {
  const section = $(id);
  section.addEventListener('dragover', (e) => {
    if (draggingTabId) e.preventDefault();
  });
  section.addEventListener('drop', (e) => {
    e.preventDefault();
    if (draggingTabId) api.send('tab:reorder', draggingTabId, null, section.dataset.pinned === 'true');
    clearDropMarks();
  });
}

function renderSpaces() {
  $('spaces').replaceChildren(
    ...state.spaces.map((space, i) =>
      h('button', {
        class: `space-dot${space.id === state.activeSpaceId ? ' active' : ''}`,
        style: `background:${space.color}`,
        title: `${space.name} (⌘/Ctrl+${i + 1})`,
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
      h('span', { class: 'title', style: 'flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis' }, entry.title || entry.url),
      h('span', { class: 'when' }, timeAgo(entry.archivedAt)),
    ),
  );
  if (!list.length) list.push(h('div', { class: 'row ghost' }, 'Nothing archived yet'));
  $('archive-list').replaceChildren(...list);
}

// ---------------------------------------------------------------------------
// Command bar

const palette = {
  mode: 'new',
  results: [],
  selected: 0,
};

const COLORS = ['#7c6cf2', '#e8735a', '#3fa37a', '#3a8ee6', '#d4a72c', '#c95fa8', '#5b6170'];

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
    { label: `Rename Space “${space.name}”`, run: () => startRename(space.id) },
    {
      label: 'Change Space Color',
      run: () => {
        const next = COLORS[(COLORS.indexOf(space.color) + 1) % COLORS.length];
        api.send('space:color', space.id, next);
      },
    },
    { label: 'Toggle Sidebar', run: () => api.send('sidebar:toggle') },
    { label: 'Reopen Closed Tab', run: () => api.send('archive:restore', 0) },
    { label: 'Show Archived Tabs', run: () => toggleArchive(true) },
    { label: 'Clear Archive', run: () => api.send('archive:clear') },
    ...archiveOptions.map(([hours, text]) => ({
      label: `Archive Unpinned Tabs After ${text}${state.settings.archiveAfterHours === hours ? ' ✓' : ''}`,
      run: () => api.send('settings:archiveAfter', hours),
    })),
  ];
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
    results.push({
      kind: looksLikeUrl(raw.trim()) ? 'Open' : 'Search',
      text: raw.trim(),
      icon: '↵',
      run: () => api.send(navAction, raw.trim()),
    });
  }

  const seen = new Set();
  for (const space of state.spaces) {
    for (const tab of space.tabs) {
      if (query && !matches(tab.title, query) && !matches(tab.url, query)) continue;
      seen.add(tab.url);
      results.push({
        kind: space.id === state.activeSpaceId ? 'Switch to Tab' : `Tab in ${space.name}`,
        text: tab.title || tab.url,
        sub: hostOf(tab.url),
        tab,
        run: () => api.send('tab:activate', tab.id),
      });
    }
  }
  if (!query) results.sort((a, b) => (b.tab?.lastActive || 0) - (a.tab?.lastActive || 0));
  results.splice(query ? 9 : 8);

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
    results.push({ kind: 'Command', text: cmd.label, icon: '⌘', run: cmd.run });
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
      r.tab ? favicon(r.tab) : h('span', { class: 'icon' }, r.icon || '•'),
      h('span', { class: 'text' }, r.text, r.sub ? h('span', { class: 'sub' }, `— ${r.sub}`) : null),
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
  input.placeholder = mode === 'current' ? 'Enter address or search' : 'Search, open a tab, or run a command';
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

function startRename(spaceId) {
  if (spaceId !== state.activeSpaceId) api.send('space:switch', spaceId);
  renamingSpaceId = spaceId;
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
$('url-pill').addEventListener('click', () => api.send('command-bar', 'current'));
$('new-tab').addEventListener('click', () => api.send('command-bar', 'new'));
$('btn-new-space').addEventListener('click', () => api.send('space:create'));
$('btn-archive').addEventListener('click', () => toggleArchive());
$('archive-clear').addEventListener('click', () => api.send('archive:clear'));
$('space-title').addEventListener('dblclick', () => startRename(state.activeSpaceId));
$('space-title').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  api.send('space:menu', state.activeSpaceId);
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
api.on('rename-space', startRename);
api.send('ui-ready');
