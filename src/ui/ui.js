// Sidebar and command bar. All state lives in the main process; this file only
// renders what it is sent and forwards clicks, drags and keys back.

const api = window.bend;
let state = null;
let archiveOpen = false;
let renaming = null; // { kind: 'space' | 'folder' | 'group', id }
let drag = null; // pointer drag in progress, see the drag section below
let lastSpaceId = null;
let firstRender = true;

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
    const img = h('img', { src: tab.favicon, alt: '', width: size, height: size, draggable: 'false' });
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
// Animated lists. Rows carry data-key. When a list is rebuilt, rows that stay
// glide from their old spot (FLIP), new rows grow in, and removed rows shrink
// away where they were.

function animateList(container, rows, { animate = true } = {}) {
  const old = [...container.children].filter((el) => el.dataset.key && !el.classList.contains('leaving'));
  const before = new Map(old.map((el) => [el.dataset.key, el.getBoundingClientRect()]));
  const newKeys = new Set(rows.map((r) => r.dataset.key));

  // Keep a copy of each removed row in place so it can collapse smoothly.
  const leaving = [];
  if (animate) {
    old.forEach((el, i) => {
      if (newKeys.has(el.dataset.key)) return;
      const next = old.slice(i + 1).find((o) => newKeys.has(o.dataset.key));
      const clone = el.cloneNode(true);
      clone.classList.remove('active', 'drag-hole');
      clone.classList.add('leaving');
      clone.removeAttribute('data-key');
      leaving.push({ clone, beforeKey: next?.dataset.key });
    });
  }

  container.replaceChildren(...rows);
  for (const { clone, beforeKey } of leaving) {
    const anchor = beforeKey ? rows.find((r) => r.dataset.key === beforeKey) : null;
    container.insertBefore(clone, anchor || null);
    clone.addEventListener('animationend', () => clone.remove(), { once: true });
  }
  if (!animate) return;

  for (const el of rows) {
    const prev = before.get(el.dataset.key);
    if (!prev) {
      el.classList.add('entering');
      el.addEventListener('animationend', () => el.classList.remove('entering'), { once: true });
      continue;
    }
    const now = el.getBoundingClientRect();
    const dx = prev.left - now.left;
    const dy = prev.top - now.top;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: 220,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
      });
    }
  }
}

// Move rows in the DOM and let the others glide to their new places.
function flip(elements, mutate) {
  const before = new Map(elements.map((el) => [el, el.getBoundingClientRect()]));
  mutate();
  for (const [el, prev] of before) {
    if (!el.isConnected || el.classList.contains('drag-hole')) continue;
    const now = el.getBoundingClientRect();
    const dx = prev.left - now.left;
    const dy = prev.top - now.top;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: 160,
        easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  if (!state || drag) return; // a drag in progress owns the lists until it ends
  const space = activeSpace();
  const root = document.documentElement;
  root.style.setProperty('--space-color', space.color);
  root.style.setProperty('--sidebar-width', `${state.settings.sidebarWidth}px`);
  document.body.classList.toggle('mac', state.platform === 'darwin');
  document.body.classList.toggle('sidebar-hidden', !state.settings.sidebarVisible);
  document.body.classList.toggle('peeking', !!state.peeking);
  document.body.classList.toggle('on-top', !!state.peeking || !$('overlay').hidden);
  document.body.classList.toggle('archive-open', archiveOpen);

  $('btn-back').disabled = !state.nav.canGoBack;
  $('btn-forward').disabled = !state.nav.canGoForward;
  $('btn-sidebar').title = state.settings.sidebarVisible ? 'Hide sidebar (⌘S)' : 'Keep sidebar open (⌘S)';

  const activeTab = space.activeTabId ? findAnyTab(space.activeTabId) : null;
  $('url-bar').textContent = activeTab ? hostOf(activeTab.url) : 'Search or Enter URL...';
  $('url-bar').classList.toggle('empty', !activeTab);
  renderExtensions();

  // Switching spaces slides the tab list sideways, like turning a page.
  const switched = lastSpaceId && lastSpaceId !== space.id;
  if (switched) {
    const from = state.spaces.findIndex((s) => s.id === lastSpaceId);
    const to = state.spaces.findIndex((s) => s.id === space.id);
    const scroll = $('scroll');
    scroll.classList.remove('slide-left', 'slide-right');
    void scroll.offsetWidth;
    scroll.classList.add(to > from || from === -1 ? 'slide-right' : 'slide-left');
    scroll.scrollTop = 0;
  }
  lastSpaceId = space.id;
  const animate = !firstRender && !switched;

  renderFavorites(space, animate);
  renderSpaceTitle(space);
  renderTabs(space, animate);
  renderSpaces();
  renderArchive();
  firstRender = false;
}

function renderFavorites(space, animate) {
  const tiles = state.favorites.map((fav) => {
    const isActive = fav.id === space.activeTabId || fav.id === space.splitTabId;
    const tile = h(
      'button',
      {
        class: `fav${isActive ? ' active' : ''}${state.loaded.includes(fav.id) ? ' loaded' : ''}`,
        title: `${fav.title}\n${fav.url}`,
        dataset: { key: fav.id, id: fav.id },
        onClick: () => clickUnlessDragged(() => api.send('tab:activate', fav.id)),
        onContextMenu: (e) => {
          e.preventDefault();
          api.send('tab:menu', fav.id);
        },
      },
      state.loading.includes(fav.id) ? h('span', { class: 'spinner' }) : favicon(fav, 20),
    );
    enableDrag(tile, 'fav', fav.id);
    return tile;
  });
  animateList($('favorites'), tiles, { animate });
}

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
  input.addEventListener('pointerdown', (e) => e.stopPropagation());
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
      title: `${tab.title}\n${tab.url}`,
      dataset: { key: tab.id, id: tab.id, pinned: tab.pinned ? '1' : '', folder: tab.folderId || '', group: (!tab.pinned && tab.groupId) || '' },
      onClick: () => clickUnlessDragged(() => api.send('tab:activate', tab.id)),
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
  enableDrag(row, 'tab', tab.id);
  return row;
}

function folderRow(folder, tabs) {
  const editing = renaming?.kind === 'folder' && renaming.id === folder.id;
  return h(
    'div',
    {
      class: `row folder${folder.collapsed ? '' : ' open'}`,
      dataset: { key: `folder-${folder.id}`, folderRow: folder.id },
      onClick: () => clickUnlessDragged(() => api.send('folder:toggle', folder.id)),
      onDblClick: () => startRename('folder', folder.id),
      onContextMenu: (e) => {
        e.preventDefault();
        api.send('folder:menu', folder.id);
      },
    },
    h('span', { class: 'chevron' }, icon('chevron', 12)),
    h('span', { class: 'folder-icon' }, icon(folder.collapsed ? 'folder' : 'folderOpen', 16)),
    editing
      ? renameInput(folder.name, (name) => api.send('folder:rename', folder.id, name))
      : h('span', { class: 'title' }, folder.name),
    folder.collapsed && tabs.length ? h('span', { class: 'count' }, tabs.length) : null,
  );
}

// Auto groups look like folders but live in today's list. Their rows aren't
// drop targets; dropping a tab among a group's tabs moves it into the group.
function groupRow(group, tabs) {
  const editing = renaming?.kind === 'group' && renaming.id === group.id;
  return h(
    'div',
    {
      class: `row folder group${group.collapsed ? '' : ' open'}`,
      title: 'Grouped automatically',
      dataset: { key: `group-${group.id}`, groupRow: group.id },
      onClick: () => clickUnlessDragged(() => api.send('group:toggle', group.id)),
      onDblClick: () => startRename('group', group.id),
      onContextMenu: (e) => {
        e.preventDefault();
        api.send('group:menu', group.id);
      },
    },
    h('span', { class: 'chevron' }, icon('chevron', 12)),
    h('span', { class: 'folder-icon' }, icon(group.collapsed ? 'folder' : 'folderOpen', 16)),
    editing
      ? renameInput(group.name, (name) => api.send('group:rename', group.id, name))
      : h('span', { class: 'title' }, group.name),
    group.collapsed && tabs.length ? h('span', { class: 'count' }, tabs.length) : null,
  );
}

function renderTabs(space, animate) {
  const pinned = space.tabs.filter((t) => t.pinned);
  // Don't rebuild the pinned list while a folder name is being typed.
  const typing = renaming?.kind === 'folder' && $('pinned').querySelector('.rename-input');
  if (!typing) {
    const rows = [];
    for (const folder of space.folders) {
      const inside = pinned.filter((t) => t.folderId === folder.id);
      rows.push(folderRow(folder, inside));
      if (!folder.collapsed) rows.push(...inside.map((t) => tabRow(t, space, { inFolder: true })));
    }
    const folderIds = new Set(space.folders.map((f) => f.id));
    rows.push(...pinned.filter((t) => !folderIds.has(t.folderId)).map((t) => tabRow(t, space)));
    animateList($('pinned'), rows, { animate });
  }

  const today = space.tabs.filter((t) => !t.pinned);
  if (!(renaming?.kind === 'group' && $('tabs').querySelector('.rename-input'))) {
    const groups = (space.groups || []).filter((g) => today.some((t) => t.groupId === g.id));
    const rows = [];
    for (const group of groups) {
      const inside = today.filter((t) => t.groupId === group.id);
      rows.push(groupRow(group, inside));
      if (!group.collapsed) rows.push(...inside.map((t) => tabRow(t, space, { inFolder: true })));
    }
    const groupIds = new Set(groups.map((g) => g.id));
    rows.push(...today.filter((t) => !groupIds.has(t.groupId)).map((t) => tabRow(t, space)));
    animateList($('tabs'), rows, { animate });
  }
  $('btn-clear').hidden = today.length === 0;
}

// Extensions with a toolbar button show inside the URL field. Clicking one
// opens its popup anchored under the button.
function renderExtensions() {
  const list = (state.extensions || []).filter((e) => e.hasAction).slice(0, 4);
  const key = JSON.stringify(list.map((e) => [e.id, !!e.icon]));
  const bar = $('ext-bar');
  if (bar.dataset.key === key) return;
  bar.dataset.key = key;
  bar.replaceChildren(
    ...list.map((ext) =>
      h(
        'button',
        {
          class: 'ext-btn',
          title: ext.name,
          onClick: (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            api.send('ext:activate', ext.id, { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) });
          },
          onContextMenu: (e) => {
            e.preventDefault();
            api.send('ext:menu', ext.id);
          },
        },
        ext.icon ? h('img', { src: ext.icon, alt: '' }) : h('span', { class: 'ext-letter' }, (ext.name || '?')[0].toUpperCase()),
      ),
    ),
  );
  document.documentElement.style.setProperty('--ext-width', `${list.length * 26}px`);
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

// ---------------------------------------------------------------------------
// Drag and drop. Pointer-based so the dragged row lifts off and follows the
// pointer while the other rows slide out of its way.

let suppressClick = false;

function clickUnlessDragged(fn) {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  fn();
}

function enableDrag(el, kind, id) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.close, input')) return;
    const startX = e.clientX;
    const startY = e.clientY;
    const onMove = (ev) => {
      if (!drag) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        beginDrag(el, kind, id, startX, startY);
      }
      moveDrag(ev.clientX, ev.clientY);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (drag) finishDrag();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

function beginDrag(el, kind, id, startX, startY) {
  const rect = el.getBoundingClientRect();
  const ghost = el.cloneNode(true);
  ghost.classList.add('drag-ghost');
  ghost.classList.remove('entering');
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  ghost.style.left = `${rect.left}px`;
  ghost.style.top = `${rect.top}px`;
  document.body.append(ghost);
  ghost.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.03)' }], { duration: 120, fill: 'forwards' });
  el.classList.add('drag-hole');
  drag = {
    kind,
    id,
    el,
    ghost,
    offsetX: startX - rect.left,
    offsetY: startY - rect.top,
    target: null, // 'favorites' | { folderId } | null (a spot in a list)
  };
  document.body.classList.add('dragging', kind === 'tab' ? 'dragging-tab' : 'dragging-fav');
}

function within(rect, x, y, pad = 0) {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}

function moveDrag(x, y) {
  const { ghost, el, kind } = drag;
  ghost.style.left = `${x - drag.offsetX}px`;
  ghost.style.top = `${y - drag.offsetY}px`;

  document.querySelectorAll('.drop-into').forEach((n) => n.classList.remove('drop-into'));
  $('favorites').classList.remove('drop-target');
  drag.target = null;

  if (kind === 'fav') {
    // Reorder within the favorites grid by finding the tile under the pointer.
    const tiles = [...$('favorites').children].filter((t) => t !== el && t.dataset.key);
    const over = tiles.find((t) => within(t.getBoundingClientRect(), x, y, 4));
    if (over) {
      const r = over.getBoundingClientRect();
      const after = x > r.left + r.width / 2;
      const ref = after ? over.nextSibling : over;
      if (ref !== el && el.nextSibling !== ref) flip([...$('favorites').children], () => $('favorites').insertBefore(el, ref));
    }
    return;
  }

  // Tabs: over the favorites grid adds a favorite.
  const favRect = $('favorites').getBoundingClientRect();
  if (favRect.height && within(favRect, x, y, 6)) {
    $('favorites').classList.add('drop-target');
    drag.target = 'favorites';
    return;
  }

  // Over the middle of a folder row drops into that folder.
  const folder = [...document.querySelectorAll('[data-folder-row]')].find((f) => {
    const r = f.getBoundingClientRect();
    return x >= r.left && x <= r.right && y > r.top + r.height * 0.25 && y < r.bottom - r.height * 0.25;
  });
  if (folder) {
    folder.classList.add('drop-into');
    drag.target = { folderId: folder.dataset.folderRow };
    return;
  }

  // Otherwise the hole moves to the spot under the pointer, above or below the divider.
  const dividerY = $('divider').getBoundingClientRect().top + 11;
  const section = y < dividerY ? $('pinned') : $('tabs');
  const rows = [...section.children].filter((r) => r !== el && r.dataset.key && !r.classList.contains('leaving'));
  const before = rows.find((r) => {
    const rr = r.getBoundingClientRect();
    return y < rr.top + rr.height / 2;
  });
  const ref = before || null;
  if (el.parentNode !== section || el.nextSibling !== ref) {
    const all = [...$('pinned').children, ...$('tabs').children];
    flip(all, () => section.insertBefore(el, ref));
  }
  // A hole placed among a folder's rows joins that folder.
  const neighbor = before && before.classList.contains('in-folder') ? before : el.previousElementSibling;
  const folderId = section.id === 'pinned' && neighbor && (neighbor.dataset.folder || neighbor.dataset.folderRow);
  const groupId = section.id === 'tabs' && neighbor && (neighbor.dataset.group || neighbor.dataset.groupRow);
  el.classList.toggle('in-folder', !!(folderId || groupId));
  el.dataset.folder = folderId || '';
  el.dataset.group = groupId || '';
}

function finishDrag() {
  const { kind, id, el, ghost, target } = drag;
  suppressClick = true;
  setTimeout(() => (suppressClick = false), 0);

  // Settle the ghost into the hole, then reveal the real row.
  const dest = target === 'favorites' || target?.folderId ? null : el.getBoundingClientRect();
  const finish = () => {
    ghost.remove();
    el.classList.remove('drag-hole');
    document.body.classList.remove('dragging', 'dragging-tab', 'dragging-fav');
    document.querySelectorAll('.drop-into').forEach((n) => n.classList.remove('drop-into'));
    $('favorites').classList.remove('drop-target');
    drag = null;
    render();
  };
  if (dest) {
    ghost
      .animate(
        [
          { left: ghost.style.left, top: ghost.style.top, transform: 'scale(1.03)' },
          { left: `${dest.left}px`, top: `${dest.top}px`, transform: 'scale(1)' },
        ],
        { duration: 140, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      )
      .finished.then(finish, finish);
  } else {
    ghost.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(0.9)' }], { duration: 120 }).finished.then(finish, finish);
  }

  if (kind === 'fav') {
    const next = el.nextElementSibling;
    api.send('fav:reorder', id, next?.dataset.key || null);
    return;
  }
  if (target === 'favorites') {
    api.send('fav:add', id);
    return;
  }
  if (target?.folderId) {
    api.send('tab:reorder', id, null, true, target.folderId);
    return;
  }
  const section = el.parentNode;
  let next = el.nextElementSibling;
  while (next && !next.dataset.id) next = next.nextElementSibling;
  api.send('tab:reorder', id, next?.dataset.id || null, section?.id === 'pinned', el.dataset.folder || null, el.dataset.group || null);
}

// ---------------------------------------------------------------------------
// Sidebar resizing, window buttons, and swiping between spaces

$('resize-handle').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const handle = e.currentTarget;
  handle.setPointerCapture(e.pointerId);
  document.body.classList.add('resizing');
  const onMove = (ev) => {
    const width = Math.min(420, Math.max(190, ev.clientX));
    document.documentElement.style.setProperty('--sidebar-width', `${width}px`);
    api.send('sidebar:width', width);
  };
  const onUp = () => {
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', onUp);
    document.body.classList.remove('resizing');
  };
  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onUp);
});
$('resize-handle').addEventListener('dblclick', () => api.send('sidebar:width', 240));

// Like Arc, the window buttons only appear while the pointer is near them.
$('toolbar').addEventListener('mouseenter', () => {
  document.body.classList.add('lights');
  api.send('window-buttons', true);
});
$('sidebar').addEventListener('mouseleave', () => {
  document.body.classList.remove('lights');
  api.send('window-buttons', false);
});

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
      swipe = -Infinity * 0; // reset, and ignore the rest of this gesture's momentum
      swipe = 0;
      clearTimeout(swipeTimer);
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
    { label: 'Import from Arc', run: () => api.send('import:arc') },
    { label: 'Add Extensions', run: () => api.send('ext:store') },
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
      kind: isUrl ? 'Open URL' : 'Search',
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
      tab,
      run: () => api.send('tab:activate', tab.id),
    });
  };
  for (const fav of state.favorites) {
    if (!query || matches(fav.title, query) || matches(fav.url, query)) add(fav, 'Switch to Tab');
  }
  for (const space of state.spaces) {
    for (const tab of space.tabs) {
      if (query && !matches(tab.title, query) && !matches(tab.url, query)) continue;
      add(tab, space.id === state.activeSpaceId ? 'Switch to Tab' : `Tab in ${space.name}`);
    }
  }
  if (!query) tabResults.sort((a, b) => (b.tab.lastActive || 0) - (a.tab.lastActive || 0));
  results.push(...tabResults.slice(0, query ? 8 : 4));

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
  for (const cmd of cmds.slice(0, query ? 6 : 1)) {
    results.push({ text: cmd.label, lead: 'command', run: cmd.run });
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
      r.kind ? h('span', { class: 'kind' }, r.kind, h('span', { class: 'go' }, icon('forward', 14))) : null,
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
  input.placeholder = mode === 'current' ? 'Enter URL or search' : 'Search or Enter URL...';
  $('overlay').hidden = false;
  document.body.classList.add('on-top');
  updatePalette();
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

function hidePalette() {
  $('overlay').hidden = true;
  document.body.classList.toggle('on-top', !!state?.peeking);
}

function closePalette() {
  if ($('overlay').hidden) return;
  hidePalette();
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
$('sidebar').addEventListener('mouseleave', () => {
  if (state?.peeking && !drag) api.send('peek', false);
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
api.on('command-bar-close', hidePalette);
api.on('rename-space', (id) => startRename('space', id));
api.on('rename-folder', (id) => startRename('folder', id));
api.on('rename-group', (id) => startRename('group', id));
api.on('fullscreen', (on) => document.body.classList.toggle('fullscreen', on));
api.send('ui-ready');
