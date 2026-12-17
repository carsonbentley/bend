// Embedding models the grouper can use, all small enough to run on-device.
// `threshold` is the merge cutoff tuned for each model by eval/run.js.

const MODELS = {
  // eval on 72 labeled tabs: precision 0.99, recall 0.79, ~15 ms per tab on CI
  'Xenova/gte-small': { pooling: 'mean', threshold: 0.8, siteBonus: 0 },
  // precision 0.94, recall 0.80, ~6 ms per tab
  'Xenova/all-MiniLM-L6-v2': { pooling: 'mean', threshold: 0.225, siteBonus: 0.1 },
  // precision 0.95, recall 0.73, ~8 ms per tab
  'Xenova/bge-small-en-v1.5': { pooling: 'cls', threshold: 0.575, siteBonus: 0 },
};

const DEFAULT_MODEL = 'Xenova/gte-small';

module.exports = { MODELS, DEFAULT_MODEL };
