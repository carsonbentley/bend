// Bridge between the sidebar UI and the main process. Only these calls are exposed.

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
]);

const LISTEN_CHANNELS = new Set(['state', 'command-bar', 'rename-space']);

contextBridge.exposeInMainWorld('drift', {
  send(channel, ...args) {
    if (SEND_CHANNELS.has(channel)) ipcRenderer.send(channel, ...args);
  },
  on(channel, fn) {
    if (LISTEN_CHANNELS.has(channel)) ipcRenderer.on(channel, (_e, ...args) => fn(...args));
  },
});
