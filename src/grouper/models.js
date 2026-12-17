// Embedding models the grouper can use, all small enough to run on-device.
// `threshold` is the merge cutoff tuned for each model by eval/run.js.

const MODELS = {
  'Xenova/all-MiniLM-L6-v2': { pooling: 'mean', threshold: 0.45, siteBonus: 0.1 },
  'Xenova/bge-small-en-v1.5': { pooling: 'cls', threshold: 0.72, siteBonus: 0.05 },
  'Xenova/gte-small': { pooling: 'mean', threshold: 0.84, siteBonus: 0.03 },
};

const DEFAULT_MODEL = 'Xenova/all-MiniLM-L6-v2';

module.exports = { MODELS, DEFAULT_MODEL };
