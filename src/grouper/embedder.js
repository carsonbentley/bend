// Loads a sentence-embedding model with transformers.js and turns text into
// unit-length vectors. Runs fully on-device: the model is read from a bundled
// folder when present, otherwise downloaded once from Hugging Face (no API
// key) into a local cache.

const fs = require('fs');
const path = require('path');
const { MODELS } = require('./models');

async function createEmbedder({ model, bundledDir, cacheDir }) {
  const { pipeline, env } = await import('@huggingface/transformers');
  const bundled = bundledDir && fs.existsSync(path.join(bundledDir, model, 'config.json'));
  env.allowLocalModels = !!bundled;
  if (bundled) env.localModelPath = bundledDir;
  env.allowRemoteModels = !bundled;
  if (cacheDir) env.cacheDir = cacheDir;

  const extract = await pipeline('feature-extraction', model, { dtype: 'q8' });
  const pooling = MODELS[model]?.pooling || 'mean';

  return async function embed(texts) {
    if (!texts.length) return [];
    const out = await extract(texts, { pooling, normalize: true });
    const dim = out.dims[out.dims.length - 1];
    return texts.map((_, i) => Array.from(out.data.subarray(i * dim, (i + 1) * dim)));
  };
}

module.exports = { createEmbedder };
