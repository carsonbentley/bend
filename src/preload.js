// Bridge between Bend's own UI pages (sidebar, mini-window bar) and the main process. Only these calls are exposed.

const { contextBridge, ipcRenderer } = require('electron');

const SEND_CHANNELS = new Set([
  'ui-ready',
  'tab:activate',
  'tab:close',
  'tab:pin',
  'tab:menu',
  'tab:reorder',
  'tab:open',
  'tab:navigate',
  'split:open',
  'split:close',
  'nav:back',
  'nav:forward',
  'nav:reload',
  'space:switch',
  'space:create',
  'space:rename',
  'space:color',
  'space:menu',
  'archive:restore',
  'archive:clear',
  'settings:archiveAfter',
  'sidebar:toggle',
  'overlay',
  'command-bar',
  'tabs:clear',
  'fav:add',
  'fav:reorder',
  'folder:create',
  'folder:menu',
  'folder:toggle',
  'folder:rename',
  'group:menu',
  'group:toggle',
  'group:rename',
  'import:arc',
  'ext:activate',
  'ext:menu',
  'ext:store',
  'space:cycle',
  'peek',
  'mini:new',
  'mini:open-in-space',
  'mini:navigate',
  'mini:copy',
  'sidebar:width',
  'window-buttons',
]);

const LISTEN_CHANNELS = new Set(['state', 'command-bar', 'rename-space', 'rename-folder', 'rename-group', 'mini-state', 'command-bar-close', 'fullscreen']);

contextBridge.exposeInMainWorld('bend', {
  send(channel, ...args) {
    if (SEND_CHANNELS.has(channel)) ipcRenderer.send(channel, ...args);
  },
  on(channel, fn) {
    if (LISTEN_CHANNELS.has(channel)) ipcRenderer.on(channel, (_e, ...args) => fn(...args));
  },
});
