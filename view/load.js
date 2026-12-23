// Read a model through the server in parts. A client may cap how much one tool call returns, so a refused
// large part is tried again in small ones.
export const PART_SIZES = [768 * 1024, 64 * 1024];

export async function loadModel(readPart, { onProgress = () => {}, sizes = PART_SIZES, parallel = 4 } = {}) {
  let failure;
  for (const size of sizes) {
    // A model that changes while it is read is read again from the start, once.
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await readAll(readPart, size, parallel, onProgress); }
      catch (error) { failure = error; if (!error.changed) break; }
    }
    if (failure.changed || failure.unavailable) break;
  }
  throw failure;
}

async function readAll(readPart, size, parallel, onProgress) {
  const first = await readPart(0, size);
  const bytes = new Uint8Array(first.total);
  let done = 0;
  const keep = (part, offset) => {
    if (part.revision !== first.revision) throw Object.assign(new Error('The model changed while it was loading.'), { changed: true });
    const data = Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
    if (data.length !== Math.min(size, first.total - offset)) throw new Error('Part of the model did not arrive.');
    bytes.set(data, offset);
    done += data.length;
    onProgress(done / first.total);
  };
  keep(first, 0);
  let next = size;
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (next < first.total) {
      const offset = next;
      next += size;
      try { keep(await readPart(offset, size), offset); }
      catch (error) { next = Infinity; throw error; }
    }
  }));
  return { bytes, upAxis: first.up_axis, frontAxis: first.front_axis };
}
