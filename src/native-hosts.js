// Native messaging hosts let an extension talk to a desktop app, for example
// the Bitwarden or 1Password extension unlocking through its app. Desktop apps
// register a host by writing a small JSON manifest into each browser's
// NativeMessagingHosts folder, and they only know about real browsers.
//
// electron-chrome-extensions looks for manifests in Chrome's folders and in
// Bend's own userData/NativeMessagingHosts. This copies the manifests other
// browsers already have (Chrome, Arc, Brave, Edge, Chromium, Vivaldi) into
// Bend's folder at startup, so a password app that was set up for any of them
// also works here. Nothing is copied over a manifest the user put there by hand.

const fs = require('fs');
const os = require('os');
const path = require('path');

const MARKER = '_copiedByBend';

function sourceDirs(home = os.homedir()) {
  if (process.platform === 'darwin') {
    const support = path.join(home, 'Library', 'Application Support');
    return [
      '/Library/Google/Chrome/NativeMessagingHosts',
      path.join(support, 'Google', 'Chrome', 'NativeMessagingHosts'),
      path.join(support, 'Arc', 'User Data', 'NativeMessagingHosts'),
      path.join(support, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(support, 'Microsoft Edge', 'NativeMessagingHosts'),
      path.join(support, 'Chromium', 'NativeMessagingHosts'),
      path.join(support, 'Vivaldi', 'NativeMessagingHosts'),
    ];
  }
  if (process.platform === 'linux') {
    const config = path.join(home, '.config');
    return [
      '/etc/opt/chrome/native-messaging-hosts',
      path.join(config, 'google-chrome', 'NativeMessagingHosts'),
      '/etc/chromium/native-messaging-hosts',
      path.join(config, 'chromium', 'NativeMessagingHosts'),
      path.join(config, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(config, 'microsoft-edge', 'NativeMessagingHosts'),
      path.join(config, 'vivaldi', 'NativeMessagingHosts'),
    ];
  }
  return []; // Windows hosts are found through the registry by the library.
}

function readManifest(file) {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ok = m && typeof m.name === 'string' && typeof m.path === 'string' &&
      m.type === 'stdio' && Array.isArray(m.allowed_origins);
    return ok ? m : null;
  } catch {
    return null;
  }
}

// Copies host manifests into targetDir. Earlier source folders win when two
// browsers have the same host. Returns the host names now available.
function syncNativeHosts(targetDir, { dirs = sourceDirs() } = {}) {
  const found = new Map(); // file name -> manifest
  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json') || found.has(name)) continue;
      const m = readManifest(path.join(dir, name));
      if (m && fs.existsSync(m.path)) found.set(name, m);
    }
  }
  if (!found.size) return [];
  fs.mkdirSync(targetDir, { recursive: true });
  const synced = [];
  for (const [name, m] of found) {
    const dest = path.join(targetDir, name);
    const existing = fs.existsSync(dest) ? readManifest(dest) : null;
    if (fs.existsSync(dest) && !(existing && existing[MARKER])) continue; // hand-made: leave it
    const next = JSON.stringify({ ...m, [MARKER]: true }, null, 2);
    try {
      if (!existing || fs.readFileSync(dest, 'utf8') !== next) fs.writeFileSync(dest, next);
      synced.push(m.name);
    } catch (err) {
      console.warn(`[bend] couldn't copy native host ${name}:`, err.message);
    }
  }
  return synced;
}

module.exports = { syncNativeHosts, sourceDirs };
