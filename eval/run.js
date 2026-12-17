// Measures how well auto-grouping matches hand-labeled groups in tabs.json,
// for each candidate model and a sweep of thresholds. Needs network access to
// Hugging Face the first time (models are cached afterwards). No API keys.
//
//   node eval/run.js            # all models, threshold sweep
//   node eval/run.js --names    # also print the group names for each model's best setting

const fs = require('fs');
const path = require('path');
const { createEmbedder } = require('../src/grouper/embedder');
const { tabText } = require('../src/grouper/text');
const { clusterItems, nameGroup } = require('../src/grouper/cluster');
const { MODELS } = require('../src/grouper/models');

const tabs = JSON.parse(fs.readFileSync(path.join(__dirname, 'tabs.json'), 'utf8'));
const truth = tabs.map((t) => (t.label.startsWith('single-') ? null : t.label));

// Pairwise precision/recall: of the tab pairs we put together, how many belong
// together, and of the pairs that belong together, how many we found.
function score(groupOf) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < tabs.length; i++) {
    for (let j = i + 1; j < tabs.length; j++) {
      const same = truth[i] && truth[i] === truth[j];
      const together = groupOf[i] !== -1 && groupOf[i] === groupOf[j];
      if (together && same) tp++;
      else if (together) fp++;
      else if (same) fn++;
    }
  }
  const p = tp / (tp + fp || 1);
  const r = tp / (tp + fn || 1);
  const f05 = (1.25 * p * r) / (0.25 * p + r || 1); // precision weighted: wrong groups annoy more than missed ones
  return { p, r, f05 };
}

async function main() {
  const showNames = process.argv.includes('--names');
  const lines = ['| model | threshold | site bonus | precision | recall | F0.5 | groups | ms/tab |', '|---|---|---|---|---|---|---|---|'];
  const summary = [];
  for (const model of Object.keys(MODELS)) {
    const embed = await createEmbedder({ model, cacheDir: path.join(__dirname, '.cache') });
    const texts = tabs.map(tabText);
    const t0 = Date.now();
    const vecs = [];
    for (let i = 0; i < texts.length; i += 16) vecs.push(...(await embed(texts.slice(i, i + 16))));
    const msPerTab = (Date.now() - t0) / texts.length;
    const items = tabs.map((t, i) => ({ id: String(i), vec: vecs[i], url: t.url, title: t.title, meta: t.meta }));

    let best = null;
    for (let th = 0.2; th <= 0.95; th += 0.025) {
      for (const siteBonus of [0, 0.03, 0.05, 0.1]) {
        const clusters = clusterItems(items, { threshold: th, siteBonus });
        const groupOf = new Array(tabs.length).fill(-1);
        clusters.forEach((c, g) => c.forEach((i) => (groupOf[i] = g)));
        const s = { ...score(groupOf), th, siteBonus, clusters };
        if (!best || s.f05 > best.f05) best = s;
      }
    }
    // Also report the currently configured setting.
    const cfg = MODELS[model];
    const cfgClusters = clusterItems(items, { threshold: cfg.threshold, siteBonus: cfg.siteBonus });
    const cfgOf = new Array(tabs.length).fill(-1);
    cfgClusters.forEach((c, g) => c.forEach((i) => (cfgOf[i] = g)));
    const cs = score(cfgOf);
    const row = (label, th, sb, s, n) =>
      `| ${model}${label} | ${th.toFixed(3)} | ${sb} | ${s.p.toFixed(3)} | ${s.r.toFixed(3)} | ${s.f05.toFixed(3)} | ${n} | ${msPerTab.toFixed(1)} |`;
    lines.push(row(' (best)', best.th, best.siteBonus, best, best.clusters.length));
    lines.push(row(' (configured)', cfg.threshold, cfg.siteBonus, cs, cfgClusters.length));
    summary.push({ model, best: { threshold: +best.th.toFixed(3), siteBonus: best.siteBonus, f05: +best.f05.toFixed(3) } });

    if (showNames) {
      console.log(`\n### ${model} groups at threshold ${best.th.toFixed(3)}, site bonus ${best.siteBonus}`);
      for (const c of best.clusters) {
        const name = await nameGroup(c, items, embed);
        const labels = [...new Set(c.map((i) => tabs[i].label))].join(', ');
        console.log(`- **${name}** (${c.length}) [${labels}]: ${c.map((i) => tabs[i].title.slice(0, 40)).join(' / ')}`);
      }
      const loose = tabs.filter((_, i) => !best.clusters.some((c) => c.includes(i))).map((t) => t.title.slice(0, 30));
      console.log(`- loose: ${loose.join(' / ')}`);
    }
  }
  const table = lines.join('\n');
  console.log('\n' + table);
  console.log('\nBEST ' + JSON.stringify(summary));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Tab grouping eval\n\n${table}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
