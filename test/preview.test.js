import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PalatialClient } from '../src/client.js';
import { createServer } from '../src/mcp.js';
import { registerPreview } from '../src/preview.js';
import { loadModel } from '../view/load.js';
import { loadLibrary } from '../view/library.js';

const ASSET = 'abcdef0123456789abcdef01';
const STORAGE = 'https://storage.example.com/model.glb?signature=private';
const glb = (size, fill = 1) => Buffer.concat([Buffer.from('glTF'), Buffer.alloc(size - 4, fill)]);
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
  assert.deepEqual(shown.structuredContent, { asset_id: ASSET, name: 'Oak stool', model_bytes: 2000, viewer_url: `https://dashboard.palatial.cloud/viewer/${ASSET}` });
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

test('a page can call only the tool that reads its model', async t => {
  const client = await connect(t, createServer({ clientFactory: async () => palatial().client }));
  const { tools } = await client.listTools();
  assert.ok(tools.length > 10);
  for (const { name, _meta } of tools) assert.deepEqual(_meta?.ui?.visibility, [name === 'palatial_preview_part' ? 'app' : 'model'], name);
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
