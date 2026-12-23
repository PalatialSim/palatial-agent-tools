// The 3D preview: one tool that shows an asset's finished model in clients that display MCP Apps, and the
// data tool its page loads the model through. The page loads the Palatial viewer
// from the Palatial site, has no other network access and never sees the API key.
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assetIdSchema, DEFAULT_API_URL } from './client.js';
import view from './preview-view.js';

export const PREVIEW_MIME = 'text/html;profile=mcp-app';
// Clients may keep a page by its address, so a changed page gets a new one.
export const PREVIEW_URI = `ui://palatial/asset-preview-${createHash('sha256').update(view).digest('hex').slice(0, 12)}.html`;
export const MAX_PART_BYTES = 768 * 1024;
export const MAX_MODEL_BYTES = 200 * 1024 ** 2;
const KEEP_MS = 10 * 60 * 1000;
const KEEP_MODELS = 4;
const KEEP_BYTES = 300 * 1024 ** 2;

const LIVE = new Set(['SUBMITTED', 'QUEUED', 'RUNNING', 'PAUSED']);

// Every build writes its files under new names, so the path tells one model from the next. Signed links differ on every read.
const keyOf = link => createHash('sha256').update(new URL(link).pathname).digest('hex').slice(0, 16);

// What a build is doing, and which model it has so far: none, then the colored one, then possibly one with joints.
async function readStatus(client, assetId) {
  const { statusView: view, processingSummary } = await client.request(`assets/${assetId}/status`);
  if (!view) return {};
  const { state, message } = view;
  const mesh = view.artifacts?.mesh;
  const live = LIVE.has(state) || (state === 'COMPLETE' && mesh === 'PENDING');
  const [run, model] = await Promise.all([
    // Stage names only add detail, so the status stands without them.
    live ? client.request(`assets/${assetId}/pipeline-runs/current`).then(answer => answer?.run, () => undefined) : undefined,
    mesh === 'AVAILABLE' ? client.request(`assets/${assetId}/media/mesh`).then(answer => keyOf(answer.downloadUrl)) : undefined
  ]);
  const stages = (run?.stages ?? []).filter(stage => typeof stage?.label === 'string').map(({ label, status }) => ({ label, status }));
  // A build can do several stages in one pass and settle them all at the end, so its stage names stand still meanwhile.
  const step = processingSummary?.activeStages?.find(stage => stage?.substep?.label)?.substep.label;
  return { state, message, live, ...(live && typeof step === 'string' ? { step } : {}), ...(stages.length ? { stages } : {}), ...(model ? { model } : {}) };
}

// A model whose file cannot be shown correctly. `unavailable` is told to the user and to the page.
class UnavailableModel extends Error {}
const UNPLACED = "This model's file does not say where its parts belong, so it would look wrong here. Open it in Palatial to see it assembled.";

const UNIT = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
const moved = node => Object.entries(UNIT).some(([key, unit]) => node[key]?.some((value, index) => value !== unit[index]));

// A model with joints keeps each part's points relative to its own joint, and its nodes put the parts together.
// Older files lack those positions, and nothing else in them gives the parts a place. A model without joints
// has its positions in the points themselves.
export function isUnplaced(link, { nodes = [] }) {
  const jointed = new URL(link).pathname.split('/').includes('articulation');
  return jointed && nodes.filter(node => node.mesh !== undefined).length > 1 && !nodes.some(moved);
}

// Starts the download and answers once its size and format are known, so a large model does not hold the
// tool call. read() waits for the bytes it is asked for.
async function openModel(client, assetId, maxBytes, stallMs) {
  const mesh = await client.request(`assets/${assetId}/media/mesh`);
  const url = new URL(mesh?.downloadUrl);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('The model download requires a credential-free HTTPS URL.');
  const abort = new AbortController();
  let stall;
  const tooLarge = () => new Error(`This model is larger than the ${Math.floor(maxBytes / 1024 ** 2)} MiB preview limit.`);
  let bytes;
  let total;
  let received = 0;
  let failure;
  let waiting = [];
  const settle = () => { const ready = waiting; waiting = []; for (const wake of ready) wake(); };
  const until = async count => {
    while (!failure && received < Math.min(count, total ?? Infinity)) await new Promise(wake => { waiting.push(wake); });
    if (failure) throw failure;
  };
  const alive = () => {
    clearTimeout(stall);
    stall = setTimeout(() => {
      failure ??= new Error('The model download stopped responding. Try again.');
      settle();
      abort.abort(failure);
    }, stallMs);
  };
  alive();
  let response;
  try {
    // Signed storage link: the API key is not sent.
    response = await client.fetch(url, { signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`The model could not be downloaded (HTTP ${response.status}).`);
    // The length of a compressed answer is not the length of the model.
    const length = response.headers.get('content-encoding') ? NaN : Number(response.headers.get('content-length') ?? NaN);
    if (length > maxBytes) throw tooLarge();
    if (length > 0) { total = length; bytes = Buffer.alloc(length); }
  } catch (error) {
    clearTimeout(stall);
    abort.abort();
    throw error;
  }
  const finished = (async () => {
    const chunks = [];
    try {
      for await (const chunk of response.body) {
        alive();
        const end = received + chunk.byteLength;
        if (end > (total ?? maxBytes)) throw total ? new Error('The model download was longer than announced.') : tooLarge();
        if (bytes) bytes.set(chunk, received); else chunks.push(chunk);
        received = end;
        settle();
      }
      if (received < (total ?? 1)) throw new Error('The model download ended early. Try again.');
      bytes ??= Buffer.concat(chunks);
      total = received;
    } catch (error) {
      failure ??= error;
      abort.abort();
    } finally {
      clearTimeout(stall);
      settle();
    }
    if (failure) throw failure;
  })();
  finished.catch(() => {});
  if (!total) await finished;
  // The description of the parts comes first in the file, before their points and pictures.
  await until(20);
  const end = bytes.length < 20 ? Infinity : 20 + bytes.readUInt32LE(12);
  let scene;
  if (bytes.subarray(0, 4).toString('latin1') === 'glTF' && end <= total) {
    await until(end);
    try { scene = JSON.parse(bytes.subarray(20, end).toString()); } catch {}
  }
  if (!scene) { abort.abort(); throw new Error('This model is not in a format the preview can show.'); }
  if (isUnplaced(mesh.downloadUrl, scene)) { abort.abort(); throw new UnavailableModel(UNPLACED); }
  const { upAxis } = mesh.coordinateSystem ?? {};
  return {
    key: keyOf(mesh.downloadUrl),
    total,
    finished,
    read: async (offset, length) => { const end = Math.min(offset + length, total); await until(end); return bytes.subarray(offset, end); },
    about: {
      total,
      revision: response.headers.get('etag') || randomUUID(),
      ...(typeof upAxis === 'string' ? { up_axis: upAxis } : {})
    }
  };
}

export function registerPreview(server, client, run, { maxBytes = MAX_MODEL_BYTES, stallMs = 30000 } = {}) {
  // A page reads its parts right after the tool shows it, so the last few models stay in memory for a while.
  // A page that is reopened later, or after a restart, makes its model load again.
  const kept = new Map();
  // `wanted` is the model a page is loading. One kept from before a rebuild is replaced.
  const model = async (assetId, wanted) => {
    const c = await client();
    const id = [c.base.href, c.apiKey, assetId].join(' ');
    const now = Date.now();
    for (const [key, item] of kept) if (item.until <= now) kept.delete(key);
    let entry = kept.get(id);
    if (!entry || (wanted && wanted !== entry.wanted && wanted !== entry.key)) {
      entry = { until: now + KEEP_MS, size: 0, wanted };
      const forget = () => { if (kept.get(id) === entry) kept.delete(id); };
      entry.value = openModel(c, assetId, maxBytes, stallMs).then(value => {
        entry.size = value.total;
        entry.key = value.key;
        trim();
        // A download that breaks off later is started again by the next read.
        value.finished.catch(forget);
        return value;
      }, error => { forget(); throw error; });
    }
    // The most recently used model is last.
    kept.delete(id);
    kept.set(id, entry);
    trim();
    return entry.value;
  };
  const trim = () => {
    let total = [...kept.values()].reduce((sum, item) => sum + item.size, 0);
    for (const [key, item] of kept) {
      if (kept.size <= 1 || (kept.size <= KEEP_MODELS && total <= KEEP_BYTES)) break;
      kept.delete(key);
      total -= item.size;
    }
  };
  const viewerUrl = async assetId => new URL(`/viewer/${assetId}`, (await client()).base).href;
  const assetId = assetIdSchema.describe('ID of an asset in the API key workspace.');
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

  server.registerResource('Asset preview', PREVIEW_URI, { mimeType: PREVIEW_MIME }, async () => {
    // Without a sign-in there is no asset to show, but the page is still readable.
    const site = await client().then(c => c.base.origin, () => new URL(DEFAULT_API_URL).origin);
    return { contents: [{ uri: PREVIEW_URI, mimeType: PREVIEW_MIME, text: view, _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [site] } } } }] };
  });
  server.registerTool('palatial_preview_asset', {
    description: 'Show the 3D model of an existing Palatial asset in the conversation, where the user can rotate and zoom it. Free and read-only. Use it when the user asks to see, show or look at an asset, and once after a build has started: while an asset is being built, the preview follows its progress by itself and shows the model as soon as its colors are ready, so one call is enough. It shows the model only: it does not run a simulation, move joints or edit. Returns name and viewer_url; clients that cannot display it show the text, so give the user viewer_url there. live is true while the asset is still being built. unavailable says why a model is not shown: tell the user and give viewer_url. Scenes are not supported.',
    inputSchema: z.object({ asset_id: assetId }).strict(),
    annotations: { title: 'Show an asset in 3D', ...annotations },
    _meta: { ui: { resourceUri: PREVIEW_URI, visibility: ['model'] } }
  }, ({ asset_id }) => run(async () => {
    const viewer_url = await viewerUrl(asset_id);
    let name;
    let status;
    try {
      const c = await client();
      // Without a status the model itself says whether it can be shown.
      const [asset, state] = await Promise.all([c.request(`assets/${asset_id}`), readStatus(c, asset_id).catch(() => ({}))]);
      status = state;
      name = typeof asset?.name === 'string' && asset.name.trim() ? asset.name.trim().slice(0, 200) : 'Palatial asset';
      if (status.live && !status.model) return { asset_id, name, viewer_url, ...status };
      const { key, total } = await model(asset_id, status.model);
      return { asset_id, name, viewer_url, model_bytes: total, ...status, model: key };
    } catch (error) {
      if (error instanceof UnavailableModel) return { asset_id, name, viewer_url, ...status, model: undefined, unavailable: error.message };
      // A page the key cannot read is no help.
      if (error instanceof Error && !error.toJSON && ![401, 403].includes(error.status)) error.message += ` The asset's page is ${viewer_url}`;
      throw error;
    }
  }));
  server.registerTool('palatial_preview_status', {
    description: 'Used only by the 3D preview page to follow a build. Do not call it; use palatial_preview_asset to show an asset.',
    inputSchema: z.object({ asset_id: assetId }).strict(),
    annotations: { title: 'Follow the build', ...annotations },
    _meta: { ui: { resourceUri: PREVIEW_URI, visibility: ['app'] } }
  }, ({ asset_id }) => run(async () => readStatus(await client(), asset_id)));
  server.registerTool('palatial_preview_part', {
    description: 'Used only by the 3D preview page to load its model. Do not call it; use palatial_preview_asset to show an asset.',
    inputSchema: z.object({ asset_id: assetId, model: z.string().regex(/^[0-9a-f]{16}$/).optional(), offset: z.number().int().min(0), length: z.number().int().min(1).max(MAX_PART_BYTES) }).strict(),
    annotations: { title: 'Load the 3D preview', ...annotations },
    _meta: { ui: { resourceUri: PREVIEW_URI, visibility: ['app'] } }
  }, async ({ asset_id, model: wanted, offset, length }) => {
    const result = await run(async () => {
      try {
        const { about, read } = await model(asset_id, wanted);
        return { ...about, data: (await read(offset, length)).toString('base64') };
      } catch (error) {
        if (error instanceof UnavailableModel) return { unavailable: error.message };
        throw error;
      }
    });
    // The bytes travel once, not again as text.
    return result.isError ? result : { ...result, content: [{ type: 'text', text: 'Model data for the preview.' }] };
  });
}
