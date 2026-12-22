import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PalatialClient } from '../src/client.js';
import { createServer } from '../src/mcp.js';
import { isUnplaced, registerPreview } from '../src/preview.js';
import { loadModel } from '../view/load.js';
import { loadLibrary } from '../view/library.js';
import { MAX_PAUSE_MS, POLL_MS, describe, follow } from '../view/follow.js';
import { heightFor } from '../view/size.js';

const ASSET = 'abcdef0123456789abcdef01';
const STORAGE = 'https://storage.example.com/model.glb?signature=private';
const glb = (size, fill = 1, scene = {}) => {
  const text = Buffer.from(JSON.stringify(scene));
  const head = Buffer.alloc(20);
  head.write('glTF');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(size, 8);
  head.writeUInt32LE(text.length, 12);
  head.write('JSON', 16);
  return Buffer.concat([head, text, Buffer.alloc(size - 20 - text.length, fill)]);
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const stored = bytes => new Response(bytes, { headers: { 'Content-Length': String(bytes.length), ETag: '"model-1"' } });

// A Palatial API and its file storage, with every request recorded.
function palatial({ model = () => glb(2000), mesh = {}, answer = stored } = {}) {
  const requests = [];
  const client = new PalatialClient({ apiKey: 'fixture-key', fetchImpl: async (input, init = {}) => {
    const url = new URL(input);
    requests.push({ url: url.href, key: init.headers?.['x-api-key'] });
    if (url.href === STORAGE) return answer(model());
    if (url.pathname.endsWith('/media/mesh')) return json({ downloadUrl: STORAGE, ...mesh });
    return json({ id: ASSET, name: 'Oak stool' });
  } });
  return { client, requests, downloads: () => requests.filter(item => item.url === STORAGE).length };
}

async function connect(t, server) {
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(() => client.close());
  return client;
}
const show = (client, asset_id = ASSET) => client.callTool({ name: 'palatial_preview_asset', arguments: { asset_id } });
const part = (client, offset, length, asset_id = ASSET) => client.callTool({ name: 'palatial_preview_part', arguments: { asset_id, offset, length } });

test('the preview tool names a page that carries no key and makes no requests', async t => {
  const client = await connect(t, createServer({ clientFactory: async () => palatial().client }));
  const tools = (await client.listTools()).tools;
  const tool = tools.find(item => item.name === 'palatial_preview_asset');
  assert.equal(tool.annotations.readOnlyHint, true);
  const { contents: [page] } = await client.readResource({ uri: tool._meta.ui.resourceUri });
  assert.equal(page.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(page._meta.ui.csp, { connectDomains: [], resourceDomains: ['https://dashboard.palatial.cloud'] });
  assert.match(page.text, /^<!doctype html>/);
  assert.equal(page.text.match(/<\/script/g).length, 1);
  assert.doesNotMatch(page.text, /<script[^>]+src=|<link|fixture-key/);
});

test('showing an asset returns its name and page, and never the key or the storage link', async t => {
  const api = palatial({ mesh: { coordinateSystem: { upAxis: 'z', frontAxis: '-y' } } });
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  const shown = await show(client);
  const { model, ...rest } = shown.structuredContent;
  assert.match(model, /^[0-9a-f]{16}$/);
  assert.deepEqual(rest, { asset_id: ASSET, name: 'Oak stool', model_bytes: 2000, viewer_url: `https://dashboard.palatial.cloud/viewer/${ASSET}` });
  const read = await part(client, 1990, 100);
  assert.equal(read.structuredContent.total, 2000);
  assert.equal(read.structuredContent.up_axis, 'z');
  assert.equal(Buffer.from(read.structuredContent.data, 'base64').length, 10);
  assert.doesNotMatch(JSON.stringify([shown, read]), /fixture-key|signature=/);
  assert.equal(api.downloads(), 1);
  assert.equal(api.requests.find(item => item.url === STORAGE).key, undefined);
});

test('several previews in one conversation do not download each other away', async t => {
  const api = palatial();
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  const ids = ['a', 'b', 'c'].map(end => ASSET.slice(0, -1) + end);
  await Promise.all(ids.map(id => show(client, id)));
  for (let offset = 0; offset < 3; offset++) await Promise.all(ids.map(id => part(client, offset, 1, id)));
  assert.equal(api.downloads(), 3);
});

test('a large model does not hold the tool call: parts wait for their own bytes', async t => {
  const model = glb(3000);
  let push;
  const body = new ReadableStream({ start(controller) { push = controller; controller.enqueue(new Uint8Array(model.subarray(0, 1000))); } });
  const api = palatial({ answer: () => new Response(body, { headers: { 'Content-Length': '3000' } }) });
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  assert.equal((await show(client)).structuredContent.model_bytes, 3000);
  assert.equal((await part(client, 0, 1000)).structuredContent.total, 3000);
  let arrived = false;
  const later = part(client, 1000, 2000).then(result => { arrived = true; return result; });
  await new Promise(done => setTimeout(done, 20));
  assert.equal(arrived, false);
  push.enqueue(new Uint8Array(model.subarray(1000)));
  push.close();
  assert.deepEqual(Buffer.from((await later).structuredContent.data, 'base64'), model.subarray(1000));
});

test('a download that breaks off fails the waiting part, and the next read starts it again', async t => {
  const model = glb(3000);
  let broken = true;
  const api = palatial({ answer: () => broken
    ? new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(model.subarray(0, 1000))); setTimeout(() => controller.close(), 10); } }), { headers: { 'Content-Length': '3000' } })
    : stored(model) });
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  await show(client);
  const failed = await part(client, 2000, 1000);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /ended early/);
  broken = false;
  assert.equal(Buffer.from((await part(client, 2000, 1000)).structuredContent.data, 'base64').length, 1000);
  assert.equal(api.downloads(), 2);
});

test('a model sent without its length is still read', async t => {
  const client = await connect(t, createServer({ clientFactory: async () => palatial({ answer: bytes => new Response(bytes) }).client }));
  assert.equal((await show(client)).structuredContent.model_bytes, 2000);
});

test('a reopened page loads its model from a server that has not shown it', async t => {
  const api = palatial();
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  assert.equal((await part(client, 0, 100)).structuredContent.total, 2000);
});

test('an asset without a model is refused with the reason and its page, and can be tried again', async t => {
  const api = palatial();
  let refused = true;
  const original = api.client.fetch;
  api.client.fetch = (input, init) => refused && String(input).endsWith('/media/mesh')
    ? Promise.resolve(json({ code: 'MEDIA_ARTIFACT_MISSING', message: 'The model is not ready.' }, 404)) : original(input, init);
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  const result = await show(client);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, new RegExp(`viewer/${ASSET}`));
  refused = 'denied';
  api.client.fetch = (input, init) => refused ? Promise.resolve(json({ code: 'ASSET_SCOPE_DENIED', message: 'Not in this workspace.' }, 403)) : original(input, init);
  assert.doesNotMatch((await show(client)).content[0].text, /viewer/);
  refused = false;
  assert.equal((await show(client)).structuredContent.name, 'Oak stool');
});

test('a model that is too large, not a GLB or never arrives is refused', async t => {
  for (const [model, options, reason] of [[() => glb(3 * 1024 ** 2), { maxBytes: 2 * 1024 ** 2 }, /2 MiB preview limit/], [() => glb(3 * 1024 ** 2), { maxBytes: 2 * 1024 ** 2, answer: bytes => new Response(bytes) }, /2 MiB preview limit/],
    [() => Buffer.from('<html>'), {}, /format/], [() => glb(2000), { stallMs: 20, answer: () => new Response(new ReadableStream({}), { headers: { 'Content-Length': '2000' } }) }, /stopped responding/]]) {
    const server = new McpServer({ name: 'preview', version: '1' });
    const run = async action => { try { const value = await action(); return { content: [], structuredContent: value }; } catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; } };
    registerPreview(server, async () => palatial({ model, ...(options.answer ? { answer: options.answer } : {}) }).client, run, options);
    const result = await show(await connect(t, server));
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, reason);
  }
});

// The page's reader, against a source that answers like palatial_preview_part.
const source = (bytes, revision = () => 'r1') => async (offset, length) =>
  ({ total: bytes.length, revision: revision(), up_axis: 'z', data: bytes.subarray(offset, offset + length).toString('base64') });

test('the page puts parts together in order whatever order they arrive in', async () => {
  const bytes = Buffer.from(Array.from({ length: 1003 }, (_, index) => index % 251));
  const read = source(bytes);
  const progress = [];
  const result = await loadModel(async (offset, length) => { await new Promise(done => setTimeout(done, (offset * 7) % 5)); return read(offset, length); }, { sizes: [100], onProgress: share => progress.push(share) });
  assert.deepEqual(Buffer.from(result.bytes), bytes);
  assert.equal(result.upAxis, 'z');
  assert.equal(progress.at(-1), 1);
});

test('the page uses small parts when a client refuses large ones, and reports the last failure', async () => {
  const bytes = glb(1000);
  const read = source(bytes);
  const result = await loadModel((offset, length) => length > 64 ? Promise.reject(new Error('Too large')) : read(offset, length), { sizes: [512, 64] });
  assert.deepEqual(Buffer.from(result.bytes), bytes);
  await assert.rejects(loadModel(async () => { throw new Error('Signed out'); }, { sizes: [512, 64] }), /Signed out/);
});

test('a model that changes while it loads is read again, never mixed', async () => {
  const [before, after] = [glb(1000, 1), glb(1000, 2)];
  let calls = 0;
  const result = await loadModel((offset, length) => { const changed = ++calls > 2; return source(changed ? after : before, () => changed ? 'r2' : 'r1')(offset, length); }, { sizes: [250], parallel: 1 });
  assert.deepEqual(Buffer.from(result.bytes), after);
  let revision = 0;
  await assert.rejects(loadModel(source(before, () => String(revision++)), { sizes: [250, 50] }), /changed while it was loading/);
});

test('the page loads the viewer from the site of the asset, and refuses one it does not know', async () => {
  const viewerUrl = `https://dashboard.example.com/viewer/${ASSET}`;
  const library = { contract: 1, createViewer() {} };
  const asked = [];
  assert.equal(await loadLibrary(viewerUrl, { load: async address => { asked.push(address); return library; } }), library);
  assert.deepEqual(asked, ['https://dashboard.example.com/embed/viewer/v1/viewer.js']);
  for (const load of [async () => { throw new TypeError('Failed to fetch'); }, async () => ({ ...library, contract: 2 }), async () => ({}), () => new Promise(() => {})])
    await assert.rejects(loadLibrary(viewerUrl, { load, waitMs: 20 }), /did not load in this window/);
});

test('a page can call only the tools that read its model and its build', async t => {
  const client = await connect(t, createServer({ clientFactory: async () => palatial().client }));
  const { tools } = await client.listTools();
  assert.ok(tools.length > 10);
  for (const { name, _meta } of tools) assert.deepEqual(_meta?.ui?.visibility, [['palatial_preview_part', 'palatial_preview_status'].includes(name) ? 'app' : 'model'], name);
});

test('the page may load scripts only from the site the server is connected to', async t => {
  const page = async clientFactory => {
    const client = await connect(t, createServer({ clientFactory }));
    const { resources: [{ uri }] } = await client.listResources();
    return (await client.readResource({ uri })).contents[0]._meta.ui.csp;
  };
  const dev = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/' });
  assert.deepEqual(await page(async () => dev), { connectDomains: [], resourceDomains: ['https://dashboard.dev.palatial.cloud'] });
  assert.deepEqual(await page(async () => { throw new Error('Not signed in'); }), { connectDomains: [], resourceDomains: ['https://dashboard.palatial.cloud'] });
});

// A build seen through the API: `now` holds what the API answers at the moment.
function building(now) {
  const requests = [];
  const client = new PalatialClient({ apiKey: 'fixture-key', fetchImpl: async input => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.hostname === 'storage.example.com') return stored(now.file ?? glb(2000));
    if (url.pathname.endsWith('/media/mesh')) return now.mesh ? json({ downloadUrl: `https://storage.example.com/${now.mesh}?signature=${requests.length}` }) : json({ message: 'pending' }, 409);
    if (url.pathname.endsWith('/status')) return json({ status: 'PROCESSING', ...(now.step ? { processingSummary: { activeStages: [{ key: 'texture' }, { key: 'shape-generation', substep: { key: 'pass', label: now.step } }] } } : {}), statusView: { state: now.state, message: now.message ?? 'Processing', artifacts: { mesh: now.mesh ? 'AVAILABLE' : 'PENDING' } } });
    if (url.pathname.endsWith('/pipeline-runs/current')) return now.stages ? json({ run: { stages: now.stages } }) : json({ message: 'none' }, 404);
    return json({ id: ASSET, name: 'Oak stool' });
  } });
  return { client, requests };
}
const status = client => client.callTool({ name: 'palatial_preview_status', arguments: { asset_id: ASSET } });

test('a build without a model yet opens with its progress and downloads nothing', async t => {
  const now = { state: 'RUNNING', stages: [{ label: 'Shape generation', status: 'completed', artifacts: [{ downloadUrl: '/private' }] }, { label: 'Texture', status: 'running' }] };
  const api = building(now);
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  const shown = await show(client);
  assert.deepEqual(shown.structuredContent, {
    asset_id: ASSET, name: 'Oak stool', viewer_url: `https://dashboard.palatial.cloud/viewer/${ASSET}`, state: 'RUNNING', message: 'Processing', live: true,
    stages: [{ label: 'Shape generation', status: 'completed' }, { label: 'Texture', status: 'running' }]
  });
  assert.equal(api.requests.some(path => path.endsWith('/media/mesh')), false);
});

test('a status names the same model across reads, a new one when it changes, and never its link', async t => {
  const now = { state: 'RUNNING', mesh: 'texture.glb' };
  const client = await connect(t, createServer({ clientFactory: async () => building(now).client }));
  const first = (await status(client)).structuredContent;
  assert.equal(first.live, true);
  assert.equal((await status(client)).structuredContent.model, first.model);
  Object.assign(now, { state: 'COMPLETE', mesh: 'jointed.glb' });
  const last = (await status(client)).structuredContent;
  assert.equal(last.live, false);
  assert.notEqual(last.model, first.model);
  assert.doesNotMatch(JSON.stringify([first, last]), /storage|signature|fixture-key/);
});

test('a status names the step under way inside a stage, until the build ends', async t => {
  const now = { state: 'RUNNING', step: 'Validating in Isaac Sim' };
  const client = await connect(t, createServer({ clientFactory: async () => building(now).client }));
  assert.equal((await status(client)).structuredContent.step, 'Validating in Isaac Sim');
  now.state = 'FAILED';
  assert.equal('step' in (await status(client)).structuredContent, false);
});

test('a page that asks for a newer model gets its bytes, not those kept from the one before', async t => {
  const now = { state: 'RUNNING', mesh: 'texture.glb', file: glb(2000, 1) };
  const api = building(now);
  const client = await connect(t, createServer({ clientFactory: async () => api.client }));
  const read = async model => (await client.callTool({ name: 'palatial_preview_part', arguments: { asset_id: ASSET, model, offset: 1990, length: 5 } })).structuredContent.data;
  const before = await read((await show(client)).structuredContent.model);
  Object.assign(now, { mesh: 'jointed.glb', file: glb(2000, 2) });
  const { model } = (await status(client)).structuredContent;
  assert.notEqual(await read(model), before);
  await read(model);
  assert.equal(api.requests.filter(path => path === '/jointed.glb').length, 1);
});

// Plays a list of statuses to the page. An error in the list is a read that fails.
async function played(first, answers, show = async () => {}) {
  const abort = new AbortController();
  const [reports, waits, models] = [[], [], []];
  const outcome = await follow(first, {
    signal: abort.signal,
    read: async () => { const next = answers.shift(); if (next === 'stop') abort.abort(); if (next instanceof Error) throw next; return next; },
    show: async item => { await show(item); models.push(item.model); },
    report: (item, shown) => reports.push([item.state, shown]),
    wait: async ms => { waits.push(ms); }
  }).catch(error => error);
  return { outcome, reports, waits, models, left: answers.length };
}
const run = (state, model) => ({ state, live: state === 'RUNNING', ...(model ? { model } : {}) });

test('the page follows a build to its end and shows each model once', async () => {
  const seen = await played(run('RUNNING'), [run('RUNNING'), run('RUNNING', 'colored'), run('RUNNING', 'colored'), run('COMPLETE', 'jointed')]);
  assert.deepEqual(seen.models, ['colored', 'jointed']);
  assert.equal(seen.outcome.state, 'COMPLETE');
  // The first answer may be an old one from a reopened conversation, so it is checked without a wait.
  assert.deepEqual(seen.waits, [POLL_MS, POLL_MS, POLL_MS]);
});

test('the page stops asking once a build fails, and for a finished asset never asks', async () => {
  const failed = await played(run('RUNNING'), [run('FAILED'), run('RUNNING')]);
  assert.equal(failed.outcome.state, 'FAILED');
  assert.equal(failed.left, 1);
  const finished = await played(run('COMPLETE', 'a'), [run('RUNNING')]);
  assert.deepEqual([finished.models, finished.left, finished.waits.length], [['a'], 1, 0]);
});

test('failed reads wait longer each time and end, and one good read starts over', async () => {
  const down = () => new Error('offline');
  const lost = await played(run('RUNNING', 'a'), Array.from({ length: 20 }, down));
  assert.equal(lost.outcome.message, 'offline');
  assert.equal(lost.outcome.shown, true);
  assert.equal(lost.left, 12);
  assert.equal(Math.max(...lost.waits), MAX_PAUSE_MS);
  const back = await played(run('RUNNING'), [down(), down(), run('RUNNING'), run('COMPLETE', 'a')]);
  assert.deepEqual(back.waits, [2 * POLL_MS, 4 * POLL_MS, POLL_MS]);
});

test('a page that was closed or shows another asset reports nothing more', async () => {
  const seen = await played(run('RUNNING'), [run('RUNNING'), 'stop', run('COMPLETE', 'a')]);
  assert.equal(seen.outcome, undefined);
  assert.equal(seen.reports.length, 2);
  assert.equal(seen.left, 1);
});

test('a window that cannot draw is reported at once instead of retried', async () => {
  const seen = await played(run('RUNNING', 'a'), [run('RUNNING', 'a')], async () => { throw Object.assign(new Error('no 3D'), { final: true }); });
  assert.equal(seen.outcome.message, 'no 3D');
  assert.equal(seen.waits.length, 0);
});

test('progress is told in stage names, or in the words of the API without them', () => {
  const stages = [{ label: 'Shape generation', status: 'completed' }, { label: 'Parts generation', status: 'skipped' }, { label: 'Texture', status: 'running' }, { label: 'Physics', status: 'pending' }];
  assert.equal(describe({ state: 'RUNNING', message: 'Processing texture', stages }), 'Building: Texture (1 of 3 stages done)');
  assert.equal(describe({ state: 'QUEUED', message: 'Waiting for capacity', stages }), 'Waiting for capacity');
  assert.equal(describe({ state: 'RUNNING', message: 'Processing' }), 'Processing');
  assert.equal(describe({ state: 'RUNNING', message: 'Processing shape-generation', step: 'Validating in Isaac Sim', stages }), 'Validating in Isaac Sim');
  assert.equal(describe({ state: 'QUEUED', message: 'Waiting for capacity', step: 'Validating in Isaac Sim' }), 'Waiting for capacity');
});

test('the page is low where the host limits its height, and roomy where it does not', () => {
  assert.equal(heightFor({ width: 731, maxHeight: 5000 }), 280);
  assert.equal(heightFor({ maxHeight: 200 }), 200);
  assert.equal(heightFor({ maxHeight: undefined, maxWidth: 731 }), 440);
  assert.equal(heightFor(undefined), 440);
  assert.equal(heightFor({ width: 731, height: 600 }), 600);
});

// Two parts of a jointed model, as written before and after files carried the place of each part.
const parts = place => ({ nodes: [{ name: 'body', mesh: 0 }, { name: 'door', mesh: 1, ...place }] });
const UNIT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

test('only a jointed model of several parts without any place for them is unplaced', () => {
  const jointed = 'https://storage.example.com/run/articulation/textured_parts.glb?signature=1';
  assert.equal(isUnplaced(jointed, parts()), true);
  assert.equal(isUnplaced(jointed, parts({ translation: [0, 0, 0], matrix: UNIT })), true);
  for (const place of [{ translation: [0, 0.2, 0] }, { matrix: [...UNIT.slice(0, 12), 0, 0.2, 0, 1] }, { rotation: [0.7071, 0, 0, 0.7071] }]) assert.equal(isUnplaced(jointed, parts(place)), false);
  assert.equal(isUnplaced(jointed, { nodes: [{ mesh: 0 }] }), false);
  assert.equal(isUnplaced(jointed, {}), false);
  assert.equal(isUnplaced('https://storage.example.com/run/parts/articulation.glb', parts()), false);
});

test('a model whose parts have no place is not shown: the agent and the page get the reason and the link', async t => {
  const now = { state: 'COMPLETE', mesh: 'articulation/textured_parts.glb', file: glb(2000, 1, parts()) };
  const client = await connect(t, createServer({ clientFactory: async () => building(now).client }));
  const shown = await show(client);
  assert.notEqual(shown.isError, true);
  const { unavailable, model, viewer_url } = shown.structuredContent;
  assert.match(unavailable, /where its parts belong/);
  assert.equal(model, undefined);
  assert.match(viewer_url, new RegExp(`/viewer/${ASSET}$`));
  const read = await part(client, 0, 2000);
  assert.deepEqual(read.structuredContent, { unavailable });
  now.file = glb(2000, 1, parts({ translation: [0, 0.2, 0] }));
  assert.equal((await show(client)).structuredContent.unavailable, undefined);
});

test('a build keeps the colored model on screen when a later file cannot be shown', async () => {
  const refuse = async ({ model }) => { if (model === 'jointed') throw Object.assign(new Error('no places'), { unavailable: true }); };
  const kept = await played(run('RUNNING', 'colored'), [run('RUNNING', 'jointed'), run('RUNNING', 'jointed'), run('COMPLETE', 'jointed')], refuse);
  assert.deepEqual([kept.models, kept.outcome.shown], [['colored'], true]);
  const none = await played(run('RUNNING'), [run('COMPLETE', 'jointed')], refuse);
  assert.deepEqual([none.outcome.shown, none.outcome.reason], [false, 'no places']);
});
