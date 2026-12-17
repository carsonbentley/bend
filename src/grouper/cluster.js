// Pure grouping logic: no Electron, no model. Given one embedding per tab it
// decides which tabs belong together, keeps group ids stable between runs,
// and picks candidate names. Tested by eval/run.js.

const { siteOf, prettySite, phrases } = require('./text');

const DEFAULTS = {
  threshold: 0.5, // average similarity needed to merge two clusters
  siteBonus: 0.1, // tabs from the same site are a little more alike
  stickyBonus: 0.05, // tabs already grouped together tend to stay together
  minSize: 2,
  minTabs: 4, // don't group a sidebar with only a few tabs
};

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// items: [{ id, vec (unit length), url, prevGroup? }]
// Returns arrays of item indexes, one per group, biggest first.
function clusterItems(items, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const n = items.length;
  if (n < Math.max(o.minTabs, o.minSize)) return [];

  const sites = items.map((it) => siteOf(it.url));
  const sim = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let s = dot(items[i].vec, items[j].vec);
      if (sites[i] && sites[i] === sites[j]) s += o.siteBonus;
      if (items[i].prevGroup && items[i].prevGroup === items[j].prevGroup) s += o.stickyBonus;
      sim[i][j] = sim[j][i] = s;
    }
  }

  // Average-linkage agglomerative clustering: repeatedly merge the two
  // clusters whose members are most alike on average, until no pair clears
  // the threshold. Tab counts are small, so the simple O(n^3) form is fine.
  let clusters = items.map((_, i) => [i]);
  const link = (a, b) => {
    let s = 0;
    for (const i of a) for (const j of b) s += sim[i][j];
    return s / (a.length * b.length);
  };
  while (clusters.length > 1) {
    let best = -Infinity;
    let bi = -1;
    let bj = -1;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const s = link(clusters[i], clusters[j]);
        if (s > best) {
          best = s;
          bi = i;
          bj = j;
        }
      }
    }
    if (best < o.threshold) break;
    clusters[bi] = clusters[bi].concat(clusters[bj]);
    clusters.splice(bj, 1);
  }
  return clusters.filter((c) => c.length >= o.minSize).sort((a, b) => b.length - a.length);
}

// Reuse an old group's id, name and collapsed state when a new cluster is
// mostly the same tabs, so groups don't flicker or rename as tabs come and go.
function matchPrevious(clusters, items, prevGroups) {
  const used = new Set();
  return clusters.map((members) => {
    const ids = new Set(members.map((i) => items[i].id));
    let best = null;
    let bestScore = 0;
    for (const g of prevGroups) {
      if (used.has(g.id)) continue;
      const prevIds = items.filter((it) => it.prevGroup === g.id).map((it) => it.id);
      if (!prevIds.length) continue;
      const overlap = prevIds.filter((id) => ids.has(id)).length;
      const score = overlap / (ids.size + prevIds.length - overlap);
      if (score > bestScore) {
        best = g;
        bestScore = score;
      }
    }
    if (best && bestScore >= 0.34) {
      used.add(best.id);
      return { members, prev: best, overlap: bestScore };
    }
    return { members, prev: null, overlap: 0 };
  });
}

// A site name if most of the group is one site; otherwise the phrases that
// are common inside the group but rare elsewhere (c-TF-IDF). The engine
// then picks among the candidates by embedding similarity to the group.
function nameCandidates(members, items, allItems) {
  const sites = members.map((i) => siteOf(items[i].url)).filter(Boolean);
  const counts = new Map();
  for (const s of sites) counts.set(s, (counts.get(s) || 0) + 1);
  const [topSite, topCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] || [];
  if (topSite && topCount / members.length >= 0.7) {
    const names = members
      .filter((i) => siteOf(items[i].url) === topSite)
      .map((i) => items[i].meta?.siteName)
      .filter(Boolean);
    return { site: mostCommon(names) || titleSuffix(members.map((i) => items[i].title)) || prettySite(topSite), phrases: [] };
  }

  const docPhrases = (it) => phrases(`${it.title || ''} ${it.meta?.h1 || ''} ${it.meta?.description || ''}`);
  const df = new Map();
  for (const it of allItems) for (const k of docPhrases(it).keys()) df.set(k, (df.get(k) || 0) + 1);
  const inGroup = new Map();
  const display = new Map();
  for (const i of members) {
    for (const [k, shown] of docPhrases(items[i])) {
      inGroup.set(k, (inGroup.get(k) || 0) + 1);
      if (!display.has(k)) display.set(k, shown);
    }
  }
  const N = allItems.length;
  const minHits = Math.max(2, Math.ceil(members.length * 0.3));
  const scored = [...inGroup.entries()]
    .filter(([, c]) => c >= minHits)
    .map(([k, c]) => {
      const words = k.split(' ').length;
      const coverage = c / members.length;
      return { text: display.get(k), coverage, score: coverage * Math.log(1 + N / (df.get(k) || 1)) * (words > 1 ? 1.15 : 1) };
    })
    .sort((a, b) => b.score - a.score);
  // Drop a word when a two-word phrase containing it scores as well.
  const kept = [];
  for (const p of scored) {
    if (kept.some((k) => k.text.toLowerCase().includes(p.text.toLowerCase()) && k.score >= p.score * 0.9)) continue;
    kept.push(p);
    if (kept.length >= 6) break;
  }
  return { site: null, phrases: kept.map((p) => p.text), coverage: kept.map((p) => p.coverage) };
}

function mostCommon(list) {
  const c = new Map();
  for (const x of list) c.set(x, (c.get(x) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// "Issues · foo/bar - GitHub" -> "GitHub" when most titles share the suffix.
function titleSuffix(titles) {
  const suffixes = titles.map((t) => (t || '').split(/\s[-|–—·]\s/).pop()?.trim()).filter((s) => s && s.length <= 30);
  const top = mostCommon(suffixes);
  return top && suffixes.filter((s) => s === top).length >= Math.ceil(titles.length * 0.6) ? top : null;
}

// Site name when the group is one site; otherwise the candidate phrase
// closest in meaning to the group as a whole (KeyBERT-style).
async function nameGroup(members, items, embed) {
  const { site, phrases: candidates, coverage } = nameCandidates(members, items, items);
  if (site) return site;
  if (!candidates.length) return null;
  const dim = items[members[0]].vec.length;
  const centroid = new Array(dim).fill(0);
  for (const i of members) for (let k = 0; k < dim; k++) centroid[k] += items[i].vec[k];
  const norm = Math.sqrt(centroid.reduce((a, v) => a + v * v, 0)) || 1;
  const c = centroid.map((v) => v / norm);
  const vecs = await embed(candidates);
  // Closest in meaning to the whole group, nudged toward phrases that more of
  // the group's tabs actually mention.
  const fit = (i) => dot(vecs[i], c) + 0.25 * coverage[i];
  let best = 0;
  for (let i = 1; i < candidates.length; i++) if (fit(i) > fit(best)) best = i;
  return titleCase(candidates[best]);
}

function titleCase(s) {
  return s
    .split(' ')
    .map((w) => (w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');
}

module.exports = { clusterItems, matchPrevious, nameCandidates, nameGroup, titleCase, dot, DEFAULTS };
