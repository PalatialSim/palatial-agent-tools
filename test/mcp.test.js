import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from '../src/mcp.js';
import { PalatialClient, PalatialApiError } from '../src/client.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function connect(t, clientFactory) {
  const server = createServer({ clientFactory });
  const client = new Client({ name: 'unified-intent-test', version: '1.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  return client;
}

const TOOL_NAMES = ['palatial_check_connection', 'palatial_agent', 'palatial_archive_asset', 'palatial_unarchive_asset', 'palatial_retry_export',
  'palatial_create_scene', 'palatial_get_scene', 'palatial_message_scene', 'palatial_stop_scene', 'palatial_download_scene',
  'palatial_create_simulation', 'palatial_get_simulation', 'palatial_start_simulation', 'palatial_stop_simulation', 'palatial_download_simulation'];

test('MCP advertises the native intent tool and the direct asset lifecycle tools', async t => {
  const client = await connect(t, async () => ({}));
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name), TOOL_NAMES);
  const agent = tools.find(tool => tool.name === 'palatial_agent');
  assert.ok(agent.inputSchema.properties.request_id);
  assert.equal(agent.inputSchema.required?.includes('request_id') ?? false, false);
  assert.equal(agent.annotations.idempotentHint, false);
  assert.ok(agent.inputSchema.properties.turn_id);
  for (const field of ['execution', 'max_tokens', 'answer', 'selection', 'confirmation', 'intent']) assert.equal(agent.inputSchema.properties[field], undefined);
  assert.equal((await client.callTool({ name: 'palatial_create_asset', arguments: {} })).isError, true);
  assert.equal((await client.callTool({ name: 'palatial_doctor', arguments: {} })).isError, true);
  assert.match(client.getInstructions(), /always executes unattended/);
  for (const text of [client.getInstructions(), agent.description]) {
    assert.match(text, /statusView.actions/);
    assert.match(text, /CHECK_SOURCE/);
    assert.match(text, /MODEL_EDIT/);
  }
  assert.match(client.getInstructions(), /validation-playback/);
  assert.match(client.getInstructions(), /signed quote/);
  assert.match(agent.description, /stage ownership/);
  const message = tools.find(tool => tool.name === 'palatial_message_scene');
  assert.match(message.description, /relayed to its director/);
  assert.match(message.description, /continue: the scene ended.*requires confirm_spend=true/);
  assert.equal(message.annotations.idempotentHint, false);
});

test('scene tools reach the scene routes, and a paid continuation without confirm_spend is refused with next_message', async t => {
  const sceneId = 'abcdef0123456789abcdef01';
  const requestId = '6f1c1f9e-1d0b-4c39-9a0e-0d2b7b1b6c11';
  const nextMessage = { action: 'continue', requires_confirm_spend: true, requires_text: false, expected_head: null };
  const calls = [];
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (String(url).endsWith('/messages')) return Response.json({ statusCode: 409, code: 'confirm_spend_required', message: 'Continuing this scene starts new paid work.', next_message: nextMessage }, { status: 409 });
    return Response.json({ scene_id: sceneId, next_message: nextMessage });
  } });
  const client = await connect(t, async () => native);
  assert.deepEqual((await client.callTool({ name: 'palatial_get_scene', arguments: { scene_id: sceneId } })).structuredContent.next_message, nextMessage);
  const refused = await client.callTool({ name: 'palatial_message_scene', arguments: { scene_id: sceneId, request_id: requestId, text: 'Make the shelves oak.' } });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.code, 'confirm_spend_required');
  assert.deepEqual(refused.structuredContent.next_message, nextMessage);
  assert.equal(refused.structuredContent.request_id, requestId);
  await client.callTool({ name: 'palatial_stop_scene', arguments: { scene_id: sceneId } });
  const route = `/api/v1/external/scene-generations/${sceneId}`;
  assert.deepEqual(calls, [
    { path: route, method: 'GET', body: undefined },
    { path: `${route}/messages`, method: 'POST', body: { request_id: requestId, text: 'Make the shelves oak.' } },
    { path: `${route}/stop`, method: 'POST', body: {} }
  ]);
});

test('single MCP tool submits native intent then polls the same id without planning or mutation', async t => {
  const calls = [];
  const statusView = { state: 'COMPLETE', nextAction: 'WAIT_FOR_EXPORT', billing: { quoteTokens: null },
    actions: { reprocess: { texture: 'CHECK_SOURCE' }, export: 'WAIT' } };
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return Response.json(init.method === 'POST' ? { id: 'request-receipt', status: 'running' } : { id: 'request-receipt', statusView, result: { accepted: true }, media: { texture: { state: 'pending' } } }, { status: init.method === 'POST' ? 202 : 200 });
  } });
  const client = await connect(t, async () => native);
  const input = { request_id: 'request-1', asset_id: 'asset-1', conversation_id: 'conversation-1', message: 'Build the cabinet in the source.', attachments: [{ id: 'cabinet.mp4', name: 'cabinet.mp4', kind: 'video', mime_type: 'video/mp4', bytes_in_asset: true }] };
  const receipt = await client.callTool({ name: 'palatial_agent', arguments: input });
  assert.equal(receipt.isError, undefined);
  const poll = await client.callTool({ name: 'palatial_agent', arguments: { turn_id: receipt.structuredContent.id } });
  assert.equal(poll.structuredContent.result.accepted, true);
  assert.deepEqual(poll.structuredContent.statusView, statusView);
  assert.deepEqual(JSON.parse(poll.content[0].text).statusView, statusView);
  assert.equal(calls[0].url, 'https://dashboard.dev.palatial.cloud/api/v1/external/assets/asset-1/agent');
  assert.deepEqual(calls[0].body, { requestId: 'request-1', conversationId: 'conversation-1', message: input.message, attachments: [{ id: 'cabinet.mp4', name: 'cabinet.mp4', kind: 'video', mimeType: 'video/mp4', bytesInAsset: true }] });
  assert.deepEqual(calls[1], { url: 'https://dashboard.dev.palatial.cloud/api/v1/external/agent/request-receipt', method: 'GET', body: undefined });
});

test('MCP rejects mixed polling, manual checkpoints and caller execution policies before transport', async t => {
  let calls = 0;
  const client = await connect(t, async () => ({ startAgentTurn: async () => { calls++; }, getAgentTurn: async () => { calls++; } }));
  for (const input of [{}, { request_id: 'r' }, { turn_id: 't', message: 'Build' }, { turn_id: 't', request_id: 'r' }, { request_id: 'r', message: 'Build', execution: { mode: 'automatic' } }, { request_id: 'r', message: 'Build', max_tokens: 40 }, { request_id: 'r', answer: {} }, { request_id: 'r', selection: {} }, { request_id: 'r', confirmation: {} }, { request_id: 'r', message: 'Build', attachments: [{ file_path: '/private/file' }] }]) {
    assert.equal((await client.callTool({ name: 'palatial_agent', arguments: input })).isError, true);
  }
  assert.equal(calls, 0);
});

test('MCP preserves structured owning-service blockers without retrying or fallback', async t => {
  let calls = 0;
  const client = await connect(t, async () => ({ startAgentTurn: async () => {
    calls++; throw new PalatialApiError('Required source unavailable', { http_status: 409, code: 'AGENT_INPUT_REQUIRED', retryable: false });
  } }));
  const result = await client.callTool({ name: 'palatial_agent', arguments: { request_id: 'r', message: 'Build it.' } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'AGENT_INPUT_REQUIRED');
  assert.equal(calls, 1);
});

test('packaged stdio discovery exposes the tools without login or startup network', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-one-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = new Client({ name: 'stdio-contract', version: '1.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url)), 'mcp'], env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: dir, XDG_CONFIG_HOME: dir, PALATIAL_API_KEY: '' }, stderr: 'pipe' }));
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), TOOL_NAMES);
  const result = await client.callTool({ name: 'palatial_agent', arguments: { turn_id: 'receipt-1' } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not authenticated/);
});

test('MCP intent tool sends one multipart POST and repeats only the digest manifest after response loss', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'palatial-multipart-photo-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'bin.png');
  const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await writeFile(filename, photo);
  const calls = [];
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', receiptDir: path.join(directory, 'receipts'), fetchImpl: async (url, init) => {
    assert.equal(new URL(url).pathname, '/api/v1/external/agent');
    if (typeof init.body !== 'string') {
      const chunks = [];
      for await (const chunk of init.body) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      calls.push({ method: init.method, bytes, headers: init.headers });
      assert.equal(init.duplex, 'half');
      throw new Error('response lost after native admission');
    }
    calls.push({ method: init.method, body: JSON.parse(init.body) });
    return Response.json({ id: 'photo-1', replayed: true }, { status: 202 });
  } });
  const client = await connect(t, async () => native);
  const args = { request_id: 'small-photo', message: 'Create the bin in this photo.', files: [filename] };
  // No verified host limit: the lost response is returned as an unknown outcome carrying the caller's ID.
  const lost = await client.callTool({ name: 'palatial_agent', arguments: args });
  assert.equal(lost.isError, true);
  assert.equal(lost.structuredContent.code, 'AGENT_TURN_OUTCOME_UNKNOWN');
  assert.equal(lost.structuredContent.request_id, 'small-photo');
  assert.equal(calls.length, 1);
  const result = await client.callTool({ name: 'palatial_agent', arguments: args });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.replayed, true);
  assert.equal(result.structuredContent.request_id, 'small-photo');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].headers['Content-Type'], /^multipart\/form-data/);
  assert.ok(calls[0].bytes.includes(photo));
  assert.equal(calls[1].body.requestId, 'small-photo');
  assert.equal(calls[1].body.files[0].originalName, 'bin.png');
  assert.equal(calls[1].body.files[0].sizeBytes, photo.length);
  assert.equal(calls[1].body.files[0].sha256.length, 64);
  assert.equal(calls[1].body.attachments, undefined);
  const replay = await client.callTool({ name: 'palatial_agent', arguments: args });
  assert.equal(replay.structuredContent.replayed, true);
  assert.deepEqual(calls[2].body, calls[1].body);
  await writeFile(filename, Buffer.from('changed-source'));
  assert.equal((await client.callTool({ name: 'palatial_agent', arguments: args })).isError, true);
  assert.equal(calls.length, 3);
});

test('message-only MCP calls omit request identity and remain new requests, while explicit IDs stay unchanged', async t => {
  const posts = [];
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: async (_url, init) => {
    posts.push(JSON.parse(init.body));
    return Response.json({ id: `receipt-${posts.length}`, status: 'running' }, { status: 202 });
  } });
  const client = await connect(t, async () => native);
  const args = Object.freeze({ message: 'Inspect this project.' });
  const first = await client.callTool({ name: 'palatial_agent', arguments: args });
  const second = await client.callTool({ name: 'palatial_agent', arguments: args });
  assert.equal(first.isError, undefined);
  assert.equal(second.isError, undefined);
  assert.notEqual(first.structuredContent.id, second.structuredContent.id);
  assert.notEqual(posts[0].requestId, posts[1].requestId);
  assert.deepEqual([first.structuredContent.request_id, second.structuredContent.request_id], posts.map(post => post.requestId));
  assert.deepEqual(posts.map(post => post.message), [args.message, args.message]);
  assert.equal(Object.hasOwn(args, 'request_id'), false);
  const explicit = { ...args, request_id: 'preserve-this-id' };
  await client.callTool({ name: 'palatial_agent', arguments: explicit });
  await client.callTool({ name: 'palatial_agent', arguments: explicit });
  assert.deepEqual(posts.slice(2), [0, 1].map(() => ({ requestId: explicit.request_id, message: args.message })));
  for (const request_id of ['', null, '../escape', 'x'.repeat(129)]) assert.equal((await client.callTool({ name: 'palatial_agent', arguments: { message: args.message, request_id } })).isError, true);
  assert.equal(posts.length, 4);
});

test('asset lifecycle tools call their public routes and return the settled result', async t => {
  const calls = [];
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init.method, body: init.body });
    const route = new URL(url).pathname.split('/').pop();
    return Response.json(route === 'retry-export' ? { success: true, export: { status: 'READY' } } : { success: true, status: route === 'archive' ? 'ARCHIVED' : 'READY' });
  } });
  const client = await connect(t, async () => native);
  const id = '68d579ff8078a0b049f7ce9f';
  const archived = await client.callTool({ name: 'palatial_archive_asset', arguments: { asset_id: id } });
  const restored = await client.callTool({ name: 'palatial_unarchive_asset', arguments: { asset_id: id } });
  const exported = await client.callTool({ name: 'palatial_retry_export', arguments: { asset_id: id } });
  assert.deepEqual(archived.structuredContent, { success: true, status: 'ARCHIVED' });
  assert.deepEqual(restored.structuredContent, { success: true, status: 'READY' });
  assert.deepEqual(exported.structuredContent, { success: true, export: { status: 'READY' } });
  assert.deepEqual(calls, [
    { path: `/api/v1/external/assets/${id}/archive`, method: 'DELETE', body: undefined },
    { path: `/api/v1/external/assets/${id}/unarchive`, method: 'POST', body: undefined },
    { path: `/api/v1/external/assets/${id}/retry-export`, method: 'POST', body: undefined }
  ]);
});

test('asset lifecycle tools preserve the plan refusal code and reject bad IDs before transport', async t => {
  let calls = 0;
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: async () => {
    calls++;
    return Response.json({ statusCode: 403, code: 'PLAN_ARCHIVE_NOT_INCLUDED', message: 'Your plan does not include archiving.', correlationId: 'corr-1' }, { status: 403 });
  } });
  const client = await connect(t, async () => native);
  for (const name of ['palatial_archive_asset', 'palatial_unarchive_asset']) {
    const result = await client.callTool({ name, arguments: { asset_id: '68d579ff8078a0b049f7ce9f' } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'PLAN_ARCHIVE_NOT_INCLUDED');
    assert.equal(result.structuredContent.http_status, 403);
    assert.equal(result.structuredContent.correlationId, 'corr-1');
    assert.match(result.structuredContent.message, /Your plan does not include archiving/);
  }
  assert.equal(calls, 2);
  for (const asset_id of ['../agent', '']) {
    assert.equal((await client.callTool({ name: 'palatial_retry_export', arguments: { asset_id } })).isError, true);
  }
  assert.equal(calls, 2);
});

test('a caller request_id survives a lost result: the next call with it returns the same turn, and a generated ID is reported on errors', async t => {
  const posts = [];
  let lose = true;
  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', hostTimeoutMs: 600_000, sleep: async () => {}, fetchImpl: async (_url, init) => {
    posts.push(JSON.parse(init.body));
    if (lose) throw new Error('host gave up; connection closed');
    return Response.json({ id: 'turn-kept', status: 'running', replayed: posts.length > 1 }, { status: 202 });
  } });
  const client = await connect(t, async () => native);
  const args = { request_id: 'chosen-before-submit', message: 'Build a red bin.' };
  const first = await client.callTool({ name: 'palatial_agent', arguments: args });
  assert.equal(first.isError, true);
  assert.equal(first.structuredContent.code, 'AGENT_TURN_OUTCOME_UNKNOWN');
  assert.equal(first.structuredContent.request_id, 'chosen-before-submit');
  assert.equal(posts.length, 4);
  lose = false;
  const second = await client.callTool({ name: 'palatial_agent', arguments: args });
  assert.equal(second.structuredContent.id, 'turn-kept');
  assert.equal(second.structuredContent.request_id, 'chosen-before-submit');
  assert.equal(new Set(posts.map(post => JSON.stringify(post))).size, 1);
  lose = true;
  const generated = await client.callTool({ name: 'palatial_agent', arguments: { message: 'Build a blue bin.' } });
  assert.equal(generated.structuredContent.code, 'AGENT_TURN_OUTCOME_UNKNOWN');
  assert.equal(generated.structuredContent.request_id, posts.at(-1).requestId);
  assert.equal(posts.length, 6);
});

test('MCP palatial_create_scene handles 202 preparing, palatial_get_scene preserves progress/step/timestamps, and palatial_download_scene supports viewer and draft_views', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-mcp-scene-downloads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sceneId = 'abcdef0123456789abcdef01';
  const workspace = '0123456789abcdef01234567';
  const requestId = '43292215-7330-489c-83b5-324c3b337e9a';
  const glb = Buffer.from('676c5446020000001000000000000000', 'hex');
  const glbVersion = `sha256:${createHash('sha256').update(glb).digest('hex')}`;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pngVersion = `sha256:${createHash('sha256').update(png).digest('hex')}`;
  const pubVersion = `sha256:${createHash('sha256').update('mcp-draft-1').digest('hex')}`;

  const native = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/start')) {
      return new Response(JSON.stringify({
        scene_id: sceneId, status: 'preparing', phase: 'preparing', progress: 0, step: null,
        created_at: '2026-12-07T10:00:00.000Z', updated_at: '2026-12-07T10:00:00.000Z', completed_at: null, uploads: []
      }), { status: 202, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.endsWith('/viewer-download')) {
      return new Response(glb, { headers: { 'content-type': 'model/gltf-binary', etag: `"${glbVersion}"`, 'content-length': String(glb.length) } });
    }
    if (parsed.pathname.endsWith('/draft-views/file')) {
      return new Response(png, { headers: { 'content-type': 'image/png', etag: `"${pngVersion}"`, 'content-length': String(png.length) } });
    }
    return Response.json({
      scene_id: sceneId,
      status: 'delivered',
      phase: 'delivered',
      progress: 100,
      step: 'delivery',
      created_at: '2026-12-07T10:00:00.000Z',
      updated_at: '2026-12-07T11:46:00.000Z',
      completed_at: '2026-12-07T11:46:00.000Z',
      viewer_download: { version: glbVersion, size: glb.length, media_type: 'model/gltf-binary' },
      latest_draft: {
        version: pubVersion,
        observed_at: '2026-12-07T11:45:44.000Z',
        views: [{ id: 'overview', name: 'Overview', image: { version: pngVersion, size: png.length, media_type: 'image/png' } }]
      }
    });
  } });

  const client = await connect(t, async () => native);
  const tools = (await client.listTools()).tools;
  const dlTool = tools.find(tool => tool.name === 'palatial_download_scene');
  assert.ok(dlTool.inputSchema.properties.viewer);
  assert.ok(dlTool.inputSchema.properties.draft_views);
  assert.ok(dlTool.inputSchema.properties.kind);

  const started = await client.callTool({
    name: 'palatial_create_scene',
    arguments: { workspace, request_id: requestId, description: 'Reconstruct this lab.', confirm_spend: true }
  });
  assert.equal(started.isError, undefined);
  assert.equal(started.structuredContent.status, 'preparing');
  assert.equal(started.structuredContent.progress, 0);

  const read = await client.callTool({ name: 'palatial_get_scene', arguments: { scene_id: sceneId } });
  assert.equal(read.isError, undefined);
  assert.equal(read.structuredContent.progress, 100);
  assert.equal(read.structuredContent.step, 'delivery');
  assert.equal(read.structuredContent.completed_at, '2026-12-07T11:46:00.000Z');

  const viewerRes = await client.callTool({
    name: 'palatial_download_scene',
    arguments: { scene_id: sceneId, output_dir: path.join(dir, 'viewer'), viewer: true }
  });
  assert.equal(viewerRes.isError, undefined);
  assert.equal(viewerRes.structuredContent.package_kind, 'viewer');
  assert.equal(viewerRes.structuredContent.media_type, 'model/gltf-binary');
  assert.equal(viewerRes.structuredContent.version, glbVersion);

  const draftsRes = await client.callTool({
    name: 'palatial_download_scene',
    arguments: { scene_id: sceneId, output_dir: path.join(dir, 'drafts'), kind: 'draft_views' }
  });
  assert.equal(draftsRes.isError, undefined);
  assert.equal(draftsRes.structuredContent.package_kind, 'draft_views');
  assert.equal(draftsRes.structuredContent.count, 1);

  const conflict = await client.callTool({
    name: 'palatial_download_scene',
    arguments: { scene_id: sceneId, output_dir: path.join(dir, 'bad'), viewer: true, draft_views: true }
  });
  assert.equal(conflict.isError, true);
});
