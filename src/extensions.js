// Chrome extension support. Every tab session (one per space, plus the
// favorites session) gets the chrome.* APIs from electron-chrome-extensions
// and Chrome Web Store installs from electron-chrome-web-store. Extensions
// live in one folder and are loaded into every session, so installing once
// makes an extension available in all spaces. (Each space still keeps its
// own extension storage, the same way it keeps its own cookies.)

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
const { installChromeWebStore, uninstallExtension } = require('electron-chrome-web-store');

const WEB_STORE_URL = 'https://chromewebstore.google.com/';

class Extensions {
  constructor({ createTab, selectTab, removeTab, onChange }) {
    this.extensionsPath = path.join(app.getPath('userData'), 'Extensions');
    this.handlers = { createTab, selectTab, removeTab };
    this.onChange = onChange;
    this.sessions = new Map(); // Session -> { ext, ready }
    this.iconCache = new Map(); // extension id -> data URL
    this.first = true;
  }

  // Returns a promise that resolves once installed extensions are loaded.
  setup(ses) {
    if (this.sessions.has(ses)) return this.sessions.get(ses).ready;
    const ext = new ElectronChromeExtensions({
      session: ses,
      createTab: (details) => this.handlers.createTab(details),
      selectTab: (wc) => this.handlers.selectTab(wc),
      removeTab: (wc) => this.handlers.removeTab(wc),
    });
    const api = ses.extensions || ses;
    api.on('extension-loaded', (_e, extension) => {
      this.spread(extension);
      this.onChange();
    });
    api.on('extension-unloaded', () => this.onChange());
    const ready = installChromeWebStore({
      session: ses,
      extensionsPath: this.extensionsPath,
      autoUpdate: this.first, // one session checking for updates is enough
    }).catch((err) => console.error('Could not load extensions:', err));
    this.first = false;
    const entry = { ext, ready };
    this.sessions.set(ses, entry);
    return ready;
  }

  // An extension installed in one space's session gets loaded into the others.
  spread(extension) {
    for (const ses of this.sessions.keys()) {
      const api = ses.extensions || ses;
      if (!api.getExtension(extension.id)) {
        api.loadExtension(extension.path, { allowFileAccess: false }).catch(() => {});
      }
    }
  }

  addTab(wc, win) {
    const entry = this.sessions.get(wc.session);
    if (entry) entry.ext.addTab(wc, win);
  }

  selectTab(wc) {
    const entry = this.sessions.get(wc.session);
    if (entry) entry.ext.selectTab(wc);
  }

  contextMenuItems(wc, params) {
    const entry = this.sessions.get(wc.session);
    return entry ? entry.ext.getContextMenuItems(wc, params) : [];
  }

  // Opens the extension's popup (or sends its click event) for the given tab.
  activate(extensionId, wc, anchorRect) {
    const entry = wc && this.sessions.get(wc.session);
    if (!entry) return;
    try {
      entry.ext.api.browserAction.activateClick({ extensionId, tabId: wc.id, anchorRect, alignment: 'bottom right' });
    } catch (err) {
      console.error('Extension click failed:', err);
    }
  }

  async remove(extensionId) {
    let first = true;
    for (const ses of this.sessions.keys()) {
      if (first) {
        await uninstallExtension(extensionId, { session: ses, extensionsPath: this.extensionsPath }).catch(() => {});
        first = false;
      } else {
        const api = ses.extensions || ses;
        if (api.getExtension(extensionId)) api.removeExtension(extensionId);
      }
    }
    this.iconCache.delete(extensionId);
    this.onChange();
  }

  // Installed extensions with an icon, for the sidebar.
  list() {
    const seen = new Map();
    for (const ses of this.sessions.keys()) {
      for (const e of (ses.extensions || ses).getAllExtensions()) {
        if (seen.has(e.id) || e.manifest?.theme) continue;
        const action = e.manifest.action || e.manifest.browser_action || null;
        seen.set(e.id, { id: e.id, name: e.name, icon: this.icon(e, action), hasAction: !!action });
      }
    }
    return [...seen.values()];
  }

  icon(extension, action) {
    if (this.iconCache.has(extension.id)) return this.iconCache.get(extension.id);
    const pick = (icons) => {
      if (!icons) return null;
      if (typeof icons === 'string') return icons;
      const sizes = Object.keys(icons).map(Number).sort((a, b) => a - b);
      const size = sizes.find((s) => s >= 32) || sizes[sizes.length - 1];
      return size ? icons[size] : null;
    };
    const rel = pick(action?.default_icon) || pick(extension.manifest.icons);
    let url = null;
    if (rel) {
      try {
        const file = path.join(extension.path, rel.replace(/^\//, ''));
        if (file.startsWith(extension.path)) {
          const type = file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
          url = `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
        }
      } catch {}
    }
    this.iconCache.set(extension.id, url);
    return url;
  }
}

module.exports = { Extensions, WEB_STORE_URL };
