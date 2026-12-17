// Always-on tab grouping. Watches each space's unpinned tabs, embeds a short
// text for each tab with a small on-device model, and groups similar tabs
// into named groups in the sidebar. No network calls and no API keys once
// the model is on disk.

const path = require('path');
const crypto = require('crypto');
const { utilityProcess } = require('electron');
const { tabText, siteOf } = require('./text');
const { clusterItems, matchPrevious, nameGroup } = require('./cluster');
const { MODELS, DEFAULT_MODEL } = require('./models');

const DEBOUNCE_MS = 1500;
const CACHE_LIMIT = 3000;

class Grouper {
  constructor({ store, bundledDir, cacheDir, onChange, model = DEFAULT_MODEL }) {
    this.store = store;
    this.onChange = onChange;
    this.model = model;
    this.options = { model, bundledDir, cacheDir };
    this.cache = new Map(); // text -> vector
    this.pending = new Map(); // request id -> { resolve, reject }
    this.timer = null;
    this.running = false;
    this.rerun = false;
    this.signatures = new Map(); // spaceId -> last input signature
    this.failed = false;
    this.worker = null;
  }

  enabled() {
    return this.store.state.settings.autoGroup !== false && !this.failed;
  }

  startWorker() {
    if (this.worker) return;
    this.worker = utilityProcess.fork(path.join(__dirname, 'worker.js'), [], { serviceName: 'Bend Tab Grouping' });
    this.worker.on('message', (msg) => {
      if (msg.type === 'fatal') {
        console.error('Tab grouping is off: could not load the model:', msg.error);
        this.failed = true;
        for (const p of this.pending.values()) p.reject(new Error(msg.error));
        this.pending.clear();
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.vectors);
    });
    this.worker.on('exit', () => {
      this.worker = null;
      for (const p of this.pending.values()) p.reject(new Error('grouping worker exited'));
      this.pending.clear();
    });
    this.worker.postMessage({ type: 'init', options: this.options });
  }

  stop() {
    clearTimeout(this.timer);
    this.worker?.kill();
    this.worker = null;
  }

  // Call whenever tabs change; work is batched and skipped if nothing relevant moved.
  schedule() {
    if (!this.enabled()) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.runAll(), DEBOUNCE_MS);
  }

  async runAll() {
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    try {
      let changed = false;
      for (const space of this.store.state.spaces) changed = (await this.runSpace(space)) || changed;
      if (changed) {
        this.store.save();
        this.onChange();
      }
    } catch (err) {
      console.error('Tab grouping failed:', err);
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.schedule();
      }
    }
  }

  async embed(texts) {
    const missing = [...new Set(texts.filter((t) => !this.cache.has(t)))];
    if (missing.length) {
      this.startWorker();
      const id = crypto.randomUUID();
      const vectors = await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.worker.postMessage({ type: 'embed', id, texts: missing });
      });
      missing.forEach((t, i) => this.cache.set(t, vectors[i]));
      while (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
    }
    return texts.map((t) => this.cache.get(t));
  }

  // Returns true if the space's groups or tab assignments changed.
  async runSpace(space) {
    space.groups = space.groups || [];
    const today = space.tabs.filter((t) => !t.pinned);
    // Wait for a real title before judging a tab; a bare URL says little.
    const candidates = today.filter(
      (t) => t.autoGroup !== false && /^https?:/.test(t.url) && t.title && t.title !== t.url,
    );
    const texts = candidates.map(tabText);
    const signature = JSON.stringify([
      candidates.map((t, i) => [t.id, texts[i]]),
      today.map((t) => [t.id, t.autoGroup === false ? t.groupId : '']),
    ]);
    if (this.signatures.get(space.id) === signature) return false;
    this.signatures.set(space.id, signature);

    const vectors = await this.embed(texts);
    const items = candidates.map((t, i) => ({
      id: t.id,
      vec: vectors[i],
      url: t.url,
      title: t.title,
      meta: t.meta,
      prevGroup: t.groupId || null,
    }));
    const tuning = MODELS[this.model] || {};
    const clusters = clusterItems(items, { threshold: tuning.threshold, siteBonus: tuning.siteBonus });
    const matched = matchPrevious(clusters, items, space.groups);

    const groups = [];
    const assign = new Map(); // tab id -> group id
    for (const { members, prev, overlap } of matched) {
      let name = prev?.name;
      if (!prev || (!prev.userNamed && overlap < 0.6)) name = await nameGroup(members, items, (texts) => this.embed(texts));
      const group = {
        id: prev?.id || crypto.randomUUID(),
        name: name || 'Group',
        collapsed: prev?.collapsed || false,
        ...(prev?.userNamed ? { userNamed: true } : {}),
      };
      groups.push(group);
      for (const i of members) assign.set(items[i].id, group.id);
    }

    // Tabs the user placed by hand keep their group if it still exists, and
    // a group someone filled by hand survives even if the model drops it.
    for (const t of today) {
      if (t.autoGroup !== false || !t.groupId) continue;
      if (!groups.some((g) => g.id === t.groupId)) {
        const old = space.groups.find((g) => g.id === t.groupId);
        if (old) groups.push(old);
      }
      if (groups.some((g) => g.id === t.groupId)) assign.set(t.id, t.groupId);
    }

    // Keep existing groups in place and add new ones at the top, like Arc.
    const order = (g) => {
      const i = space.groups.findIndex((p) => p.id === g.id);
      return i === -1 ? -1 : i;
    };
    groups.sort((a, b) => order(a) - order(b));

    let changed = JSON.stringify(groups) !== JSON.stringify(space.groups);
    space.groups = groups;
    for (const t of space.tabs) {
      const next = t.pinned ? undefined : assign.get(t.id);
      if ((t.groupId || undefined) !== next) {
        changed = true;
        if (next) t.groupId = next;
        else delete t.groupId;
      }
    }
    return changed;
  }
}

module.exports = { Grouper, siteOf };
