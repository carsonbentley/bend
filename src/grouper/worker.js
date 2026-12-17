// Runs in an Electron utility process so model loading and inference never
// block the browser. Messages: { id, texts } -> { id, vectors } or { id, error }.

const { createEmbedder } = require('./embedder');

let embedderPromise = null;

process.parentPort.on('message', async ({ data }) => {
  if (data.type === 'init') {
    embedderPromise = createEmbedder(data.options);
    embedderPromise.catch((err) => process.parentPort.postMessage({ type: 'fatal', error: String(err?.message || err) }));
    return;
  }
  if (data.type !== 'embed') return;
  try {
    const embed = await embedderPromise;
    // Small batches keep each call short.
    const vectors = [];
    for (let i = 0; i < data.texts.length; i += 16) vectors.push(...(await embed(data.texts.slice(i, i + 16))));
    process.parentPort.postMessage({ type: 'result', id: data.id, vectors });
  } catch (err) {
    process.parentPort.postMessage({ type: 'result', id: data.id, error: String(err?.message || err) });
  }
});
