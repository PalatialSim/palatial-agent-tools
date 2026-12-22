import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PalatialClient } from '../src/client.js';
import { createServer } from '../src/mcp.js';
import { createSceneSchema, createSceneLegacy, answerSceneSchema, sceneSourceSchema } from '../src/scenes.js';

const workspace = '0123456789abcdef01234567';
const sceneId = 'abcdef0123456789abcdef01';
const requestId = '43292215-7330-489c-83b5-324c3b337e9a';
const zip = Buffer.from('504b030400000000', 'hex');
const version = `sha256:${createHash('sha256').update(zip).digest('hex')}`;
const input = { workspace, request_id: requestId, description: 'Reconstruct this workshop.', confirm_spend: true, options: { object_build_mode: 'mock_mad_max' } };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const source = { key: 'owned/source', filename: 'room.png', mediaType: 'image/png', sha256: hash(Buffer.from('photo')), bytes: 5 };
const response = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
function api(fetchImpl, opts = {}) { return new PalatialClient({ apiKey: 'test-key', baseUrl: 'https://dev.example/api/v1/external/', fetchImpl, ...opts }); }
async function temporary(t) { const dir = await mkdtemp(path.join(tmpdir(), 'palatial-scenes-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
async function connect(t, client) {
  const server = createServer({ clientFactory: async () => client });
  const mcp = new Client({ name: 'scene-contract', version: '1.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await mcp.connect(b);
  t.after(async () => { await mcp.close(); await server.close(); });
  return mcp;
}

test('all local input files are checked before creating a scene draft', async t => {
  const directory = await temporary(t);
  const photo = path.join(directory, 'photo.png'); await writeFile(photo, 'valid');
  let requests = 0;
  await assert.rejects(api(async () => { requests++; }).createScene({ ...input, source_paths: [photo, path.join(directory, 'missing.png')] }), { code: 'ENOENT' });
  assert.equal(requests, 0);
  const invalidName = path.join(directory, 'invalid filename.png'); await writeFile(invalidName, 'photo');
  await assert.rejects(api(async () => { requests++; }).createScene({ ...input, source_paths: [invalidName] }), /source filename/);
  assert.equal(requests, 0);
});

test('started replay sends original expected revision and matching owned sources to server validation', async t => {
  const directory = await temporary(t); const photo = path.join(directory, 'room.png'); await writeFile(photo, 'photo');
  const calls = [];
  const state = { scene_id: sceneId, status: 'running', revision: 9, confirmed_request_revision: 2, sources: [source] };
  const client = api(async (url, opts) => { calls.push({ route: url.pathname, body: opts.body && JSON.parse(opts.body) }); return response(state); });
  assert.equal((await createSceneLegacy(client, { ...input, source_paths: [photo] })).scene_id, sceneId);
  const generate = calls.find(call => call.route.endsWith('/generate'));
  assert.equal(generate.body.expected_revision, 2);
  assert.deepEqual(generate.body.sources, [source]);
  assert.ok(!calls.some(call => call.route.endsWith('/sources')));
});

test('request_id reuse with changed local content conflicts without another upload or generation', async t => {
  const directory = await temporary(t); const photo = path.join(directory, 'room.png'); await writeFile(photo, 'changed');
  const calls = [];
  const client = api(async url => { calls.push(url.pathname); return response({ scene_id: sceneId, status: 'running', revision: 2, confirmed_request_revision: 1, sources: [source] }); });
  await assert.rejects(createSceneLegacy(client, { ...input, source_paths: [photo] }), /request_id conflicts/);
  assert.ok(!calls.some(call => /sources|generate$/.test(call)));
});

test('server rejects changed replay options and the error preserves the scene handle', async () => {
  const state = { scene_id: sceneId, status: 'running', confirmed_request_revision: 1, sources: [] };
  const client = api(async url => url.pathname.endsWith('/generate') ? new Response(JSON.stringify({ code: 'SCENE_REQUEST_CONFLICT', message: 'The request ID belongs to different scene input.' }), { status: 409 }) : response(state));
  await assert.rejects(createSceneLegacy(client, input), error => { assert.match(error.message, /SCENE_REQUEST_CONFLICT/); assert.match(error.message, new RegExp(sceneId)); assert.match(error.message, /No automatic retry/); return true; });
});

test('multipart uploads resume completed parts with exact binary lengths and complete checksum', async t => {
  const directory = await temporary(t); const filename = path.join(directory, 'video.mp4');
  const bytes = Buffer.alloc(33 * 1024 ** 2, 7); await writeFile(filename, bytes);
  const parts = [];
  let uploadId;
  const client = api(async (url, options) => {
    if (url.pathname.endsWith('/start')) { const body = JSON.parse(options.body); assert.equal(body.bytes, bytes.length); assert.match(body.uploadRequestId, /^[a-f0-9-]{36}$/); uploadId = 'a'.repeat(32); return response({ uploadId, partSizeBytes: 16 * 1024 ** 2, partCount: 3, completedParts: [{ partNumber: 1, etag: 'first' }] }); }
    if (url.pathname.includes('/parts/')) { const partNumber = Number(url.pathname.split('/').pop()); assert.equal(options.headers['Content-Type'], 'application/octet-stream'); assert.equal(options.headers['Content-Length'], String(options.body.byteLength)); parts.push(partNumber); assert.equal(hash(options.body), hash(bytes.subarray((partNumber - 1) * 16 * 1024 ** 2, partNumber * 16 * 1024 ** 2))); return response({ partNumber, etag: `part-${partNumber}` }); }
    if (url.pathname.endsWith('/complete')) { const body = JSON.parse(options.body); assert.equal(body.sha256, hash(bytes)); assert.deepEqual(body.parts.map(part => part.partNumber), [1, 2, 3]); return response({ source: { ...source, filename: 'video.mp4', mediaType: 'video/mp4', sha256: hash(bytes), bytes: bytes.length } }); }
    return response({ scene_id: sceneId, status: 'draft', revision: 0 });
  });
  await createSceneLegacy(client, { ...input, source_paths: [filename] });
  assert.deepEqual(parts, [2, 3]);
  assert.match(uploadId, /^[a-f0-9]{32}$/);
});

test('failed upload returns recoverable identity without starting or automatically retrying', async t => {
  const directory = await temporary(t); const filename = path.join(directory, 'room.png'); await writeFile(filename, 'photo');
  const calls = [];
  const client = api(async url => { calls.push(url.pathname); if (url.pathname.endsWith('/sources')) throw new Error('upload connection lost test-key https://storage.example/file?token=secret'); return response({ scene_id: sceneId, status: 'draft', revision: 0 }); });
  await assert.rejects(createSceneLegacy(client, { ...input, source_paths: [filename] }), error => { assert.match(error.message, new RegExp(sceneId)); assert.match(error.message, new RegExp(requestId)); assert.doesNotMatch(error.message, /test-key|token=secret/); return true; });
  assert.equal(calls.filter(route => route.endsWith('/sources')).length, 1);
  assert.ok(!calls.some(route => route.endsWith('/generate')));
});

test('read preserves unknown costs and cancellation partial failures', async () => {
  const value = { scene_id: sceneId, cost: { director: null, objects: null, total: null }, cancellation: { requested: true, failures: ['child'] } };
  assert.deepEqual(await api(async () => response(value)).getScene(sceneId), value);
});

test('versioned scene download caches verified receipts and preserves existing output', async t => {
  const directory = await temporary(t); let requests = 0;
  const client = api(async url => {
    requests++;
    if (String(url).includes('/download')) return new Response(zip, { headers: { 'content-type': 'application/zip', etag: `"${version}"`, 'content-length': String(zip.length) } });
    return response({ download: { version } });
  });
  const args = { scene_id: sceneId, version, output_dir: directory };
  const first = await client.downloadScene(args); assert.equal(first.cached, false);
  assert.equal((await client.downloadScene(args)).cached, true); assert.equal(requests, 2);
  await writeFile(first.file, 'modified');
  await assert.rejects(client.downloadScene(args), /already exists/);
  assert.equal(requests, 2);
  assert.equal(await readFile(first.file, 'utf8'), 'modified');
});

test('invalid scene downloads clean reserved output and bound their redirects', async t => {
  for (const [payload, options] of [['not a zip', {}]]) {
    const directory = await temporary(t);
    const payloadVersion = `sha256:${hash(Buffer.from(payload))}`;
    const client = api(async () => new Response(payload, { headers: { etag: `"${payloadVersion}"`, 'content-length': String(payload.length) } }), options);
    await assert.rejects(client.downloadScene({ scene_id: sceneId, version: payloadVersion, output_dir: directory }), /ZIP|download limit/);
    assert.deepEqual(await readdir(directory), []);
  }
  // A JSON answer that names no URL is not an archive.
  const jsonDir = await temporary(t);
  const jsonOnly = api(async () => response({ status: 'ready' }));
  await assert.rejects(jsonOnly.downloadScene({ scene_id: sceneId, version, output_dir: jsonDir }), /did not return an archive/);
  assert.deepEqual(await readdir(jsonDir), []);
  // Redirects are bounded and must stay HTTPS without credentials.
  for (const [location, expected, calls] of [['https://loop.example/again', /Too many download redirects/, 6], ['http://insecure.example/x', /credential-free HTTPS/, 1], ['https://user:pass@r2.example/x', /credential-free HTTPS/, 1]]) {
    const directory = await temporary(t); let seen = 0;
    const client = api(async () => { seen++; return new Response(null, { status: 302, headers: { location } }); });
    await assert.rejects(client.downloadScene({ scene_id: sceneId, version, output_dir: directory }), expected);
    assert.equal(seen, calls);
    assert.deepEqual(await readdir(directory), []);
  }
  // A JSON answer that never finishes is abandoned at the JSON deadline and cancelled.
  const slowDir = await temporary(t); let cancelled = false;
  const slow = api(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('{"url":')); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } }), { timeoutMs: 50 });
  await assert.rejects(slow.downloadScene({ scene_id: sceneId, version, output_dir: slowDir }), /timed out/);
  assert.equal(cancelled, true);
  assert.deepEqual(await readdir(slowDir), []);
});

test('scene downloads follow a presigned redirect or JSON url without sending the API key off the API', async t => {
  const storage = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/scenes/archive.zip?X-Amz-Signature=abc';
  for (const kind of ['simulator', 'checkpoint', 'viewer']) {
    const endpoint = { simulator: 'download', checkpoint: 'checkpoint-download', viewer: 'viewer-download' }[kind];
    const payload = kind === 'viewer' ? Buffer.concat([Buffer.from('glTF'), Buffer.alloc(8)]) : zip;
    const payloadVersion = `sha256:${hash(payload)}`;
    for (const style of ['redirect', 'json']) {
      const directory = await temporary(t), seen = [];
      const client = api(async (url, options) => {
        const parsed = new URL(url);
        seen.push({ url: parsed, key: options.headers?.['x-api-key'], headers: options.headers });
        if (parsed.origin !== 'https://dev.example') return new Response(payload, { headers: { etag: '"r2-md5-etag"', 'content-length': String(payload.length), 'content-type': 'application/octet-stream' } });
        if (parsed.pathname.endsWith(`/${endpoint}`)) {
          return style === 'redirect'
            ? new Response(null, { status: 302, headers: { location: storage, etag: `"${payloadVersion}"` } })
            : response({ url: storage, expiresAt: '2026-12-21T00:05:00Z', size: payload.length });
        }
        return response({ download: { version: payloadVersion }, checkpoint_download: { version: payloadVersion }, viewer_download: { version: payloadVersion } });
      });
      const result = await client.downloadScene({ scene_id: sceneId, output_dir: directory, kind });
      assert.equal(result.version, payloadVersion);
      assert.equal(result.sha256, payloadVersion.slice(7));
      const storageCalls = seen.filter(call => call.url.origin !== 'https://dev.example');
      assert.equal(storageCalls.length, 1, `${kind}/${style}`);
      assert.deepEqual(storageCalls[0].headers, {}, 'storage gets no API key or any other header');
      assert.ok(seen.filter(call => call.url.origin === 'https://dev.example').every(call => call.key === 'test-key'));
    }
  }
  // Storage cannot steer the key back to the API: a redirect from storage gets no credentials.
  const bounced = await temporary(t), bouncedCalls = [];
  const bounce = api(async (url, options) => {
    const parsed = new URL(url);
    bouncedCalls.push({ path: parsed.pathname, origin: parsed.origin, headers: options.headers });
    if (parsed.origin !== 'https://dev.example') return new Response(null, { status: 302, headers: { location: 'https://dev.example/api/v1/external/workspaces' } });
    if (bouncedCalls.length === 1) return new Response(null, { status: 302, headers: { location: storage } });
    return new Response(zip, { headers: { etag: `"${version}"`, 'content-length': String(zip.length) } });
  });
  await bounce.downloadScene({ scene_id: sceneId, version, output_dir: bounced });
  assert.deepEqual(bouncedCalls.slice(1).map(call => call.headers), [{}, {}]);
  // The JSON document's own ETag header is not the file version; a body version names it, quoted or not.
  for (const body of [{ url: storage }, { url: storage, etag: version }, { url: storage, version }]) {
    const dir = await temporary(t);
    const client = api(async url => new URL(url).origin === 'https://dev.example'
      ? new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', etag: 'W/"12-abc"' } })
      : new Response(zip, { headers: { 'content-length': String(zip.length) } }));
    assert.equal((await client.downloadScene({ scene_id: sceneId, version, output_dir: dir })).version, version);
  }
  const unversioned = await temporary(t);
  const named = api(async url => {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://dev.example') return new Response(zip, { headers: { 'content-length': String(zip.length) } });
    if (parsed.pathname.endsWith('/download')) return response({ url: storage, etag: version });
    return response({ download: { size: zip.length } });
  });
  assert.equal((await named.downloadScene({ scene_id: sceneId, output_dir: unversioned })).version, version);
  // An expired or refused link says so.
  const refusedDir = await temporary(t);
  const refused = api(async url => new URL(url).origin === 'https://dev.example'
    ? new Response(null, { status: 302, headers: { location: storage } })
    : new Response('<Error>AccessDenied</Error>', { status: 403 }));
  await assert.rejects(refused.downloadScene({ scene_id: sceneId, version, output_dir: refusedDir }), /Storage refused the download link \(HTTP 403\)/);
  assert.deepEqual(await readdir(refusedDir), []);
  // The digest the API declared is still enforced on bytes served by storage.
  const tampered = await temporary(t);
  const client = api(async url => new URL(url).origin === 'https://dev.example'
    ? new Response(null, { status: 302, headers: { location: storage } })
    : new Response(Buffer.from('504b030400000001', 'hex'), { headers: { 'content-length': '8' } }));
  await assert.rejects(client.downloadScene({ scene_id: sceneId, version, output_dir: tampered }), /SHA-256/);
  assert.deepEqual(await readdir(tampered), []);
  // A JSON size that disagrees with storage is refused.
  const sized = await temporary(t);
  const wrongSize = api(async url => new URL(url).origin === 'https://dev.example'
    ? response({ url: storage, size: zip.length + 1 })
    : new Response(zip, { headers: { 'content-length': String(zip.length) } }));
  await assert.rejects(wrongSize.downloadScene({ scene_id: sceneId, version, output_dir: sized }), /Content-Length/);
  // Without a requested version, only the API's own ETag can name it, never storage's.
  const unnamed = await temporary(t);
  const noApiEtag = api(async url => {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://dev.example') return new Response(zip, { headers: { etag: `"${version}"`, 'content-length': String(zip.length) } });
    if (parsed.pathname.endsWith('/download')) return new Response(null, { status: 302, headers: { location: storage } });
    return response({ download: { size: zip.length } });
  });
  await assert.rejects(noApiEtag.downloadScene({ scene_id: sceneId, output_dir: unnamed }), /ETag/);
});

test('draft view images follow a presigned redirect without the API key', async t => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(8)]);
  const imageVersion = `sha256:${hash(png)}`;
  const directory = await temporary(t), seen = [];
  const client = api(async (url, options) => {
    const parsed = new URL(url);
    seen.push({ origin: parsed.origin, key: options.headers?.['x-api-key'] });
    if (parsed.origin !== 'https://dev.example') return new Response(png, { headers: { 'content-type': 'image/png', 'content-length': String(png.length) } });
    if (parsed.pathname.endsWith('/draft-views/file')) return new Response(null, { status: 302, headers: { location: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/v.png?sig=1' } });
    return response({ latest_draft: { version, views: [{ id: 'front', image: { version: imageVersion, media_type: 'image/png' } }] } });
  });
  const result = await client.downloadScene({ scene_id: sceneId, output_dir: directory, kind: 'draft_views' });
  assert.equal(result.count, 1);
  assert.equal(result.views[0].sha256, imageVersion.slice(7));
  assert.deepEqual(seen.filter(call => call.origin !== 'https://dev.example').map(call => call.key), [undefined]);
});

test('scene download is independent of asset limits and verifies the declared stream length', async t => {
  const directory = await temporary(t);
  const client = api(async (url, options) => {
    if (String(url).includes('/download')) {
      assert.ok(options.signal instanceof AbortSignal);
      return new Response(zip, { headers: { etag: `"${version}"`, 'content-length': String(zip.length) } });
    }
    assert.ok(options.signal);
    return response({ download: { version } });
  }, { maxDownloadBytes: 4 });
  const args = { scene_id: sceneId, version, output_dir: directory };
  assert.equal((await client.downloadScene(args)).cached, false);
  assert.equal((await client.downloadScene(args)).cached, true);
  const largeDir = await temporary(t);
  const declaredLarge = api(async () => new Response(zip, { headers: { etag: `"${version}"`, 'content-length': String(3 * 1024 ** 3) } }));
  await assert.rejects(declaredLarge.downloadScene({ ...args, output_dir: largeDir }), /byte count/);
  assert.deepEqual(await readdir(largeDir), []);
  const excessiveDir = await temporary(t);
  const excessive = api(async () => new Response(zip, { headers: { etag: `"${version}"`, 'content-length': '4' } }));
  await assert.rejects(excessive.downloadScene({ ...args, output_dir: excessiveDir }), /exceeds Content-Length/);
  assert.deepEqual(await readdir(excessiveDir), []);
});

test('checkpoint download uses only the current scene report version and fixed same-origin route', async t => {
  const directory = await temporary(t), seen = [];
  const client = api(async url => {
    seen.push(new URL(url));
    if (url.pathname.endsWith('/checkpoint-download')) return new Response(zip, { headers: { etag: `"${version}"`, 'content-length': String(zip.length) } });
    return response({ checkpoint_download: { version, size: zip.length, url: 'https://untrusted.example/steal', simulator_readiness: 'unverified' } });
  });
  const args = { scene_id: sceneId, output_dir: directory, checkpoint: true };
  const result = await client.downloadScene(args);
  assert.equal(result.version, version); assert.equal(result.package_kind, 'checkpoint');
  assert.equal(seen.length, 2);
  assert.equal(seen[1].origin, 'https://dev.example');
  assert.equal(seen[1].pathname, `/api/v1/external/scene-generations/${sceneId}/checkpoint-download`);
  assert.equal(seen[1].searchParams.get('version'), version);
  assert.equal((await client.downloadScene(args)).cached, true);
  assert.equal(seen.length, 3); // cache reuse still verifies the workspace-scoped current report
  const stale = await temporary(t);
  await assert.rejects(client.downloadScene({ ...args, output_dir: stale, version: `sha256:${'a'.repeat(64)}` }), /version changed/);
  assert.deepEqual(await readdir(stale), []);
  const other = await temporary(t);
  const forbidden = api(async () => new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(forbidden.downloadScene({ ...args, output_dir: other }));
  assert.deepEqual(await readdir(other), []);
});

test('scene inputs follow shared Backend instruction, selection and upload bounds', async t => {
  assert.equal(createSceneSchema.safeParse({ ...input, description: 'a'.repeat(4000) }).success, true);
  assert.equal(createSceneSchema.safeParse({ ...input, description: 'a'.repeat(4001) }).success, false);
  assert.equal(answerSceneSchema.safeParse({ scene_id: sceneId, expected_head: version, instruction: 'a'.repeat(4000) }).success, true);
  assert.equal(answerSceneSchema.safeParse({ scene_id: sceneId, expected_head: version, instruction: 'a'.repeat(4001) }).success, false);
  assert.equal(createSceneSchema.safeParse({ ...input, source_paths: Array.from({ length: 32 }, (_, index) => `source-${index}.png`) }).success, true);
  assert.equal(createSceneSchema.safeParse({ ...input, source_paths: Array.from({ length: 33 }, (_, index) => `source-${index}.png`) }).success, false);
  assert.equal(createSceneSchema.safeParse({ ...input, source_paths: Array.from({ length: 32 }, (_, index) => `source-${index}.png`), sources: [source] }).success, false);
  assert.equal(sceneSourceSchema.safeParse({ ...source, bytes: 1_000_000_000 }).success, true);
  assert.equal(sceneSourceSchema.safeParse({ ...source, bytes: 1_000_000_001 }).success, false);
  const directory = await temporary(t); const filename = path.join(directory, 'oversized.mp4');
  const file = await import('node:fs/promises').then(fs => fs.open(filename, 'w'));
  await file.truncate(1_000_000_001); await file.close();
  let requests = 0;
  await assert.rejects(api(async () => { requests++; }).createScene({ ...input, source_paths: [filename] }), /1 GB/);
  assert.equal(requests, 0);
});

test('scene download rejects ETag, Content-Length and package digest mismatches and cleans output', async t => {
  const validHeaders = { 'content-type': 'application/zip', etag: `"${version}"`, 'content-length': String(zip.length) };
  const changedZip = Buffer.from(zip); changedZip[changedZip.length - 1] = 1;
  for (const [body, headers, expected] of [
    [zip, { ...validHeaders, etag: `"sha256:${'b'.repeat(64)}"` }, /ETag/],
    [zip, { ...validHeaders, etag: undefined }, /ETag/],
    [zip, { ...validHeaders, 'content-length': undefined }, /Content-Length/],
    [zip, { ...validHeaders, 'content-length': String(zip.length + 1) }, /byte count/],
    [changedZip, validHeaders, /SHA-256/]
  ]) {
    const directory = await temporary(t);
    const filteredHeaders = Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
    const client = api(async () => new Response(body, { headers: filteredHeaders }));
    await assert.rejects(client.downloadScene({ scene_id: sceneId, version, output_dir: directory }), expected);
    assert.deepEqual(await readdir(directory), []);
  }
});

test('scene download aborts and cancels the response on invalid headers or stream failure', async t => {
  const valid = { 'content-type': 'application/zip', etag: `"${version}"`, 'content-length': String(zip.length) };
  for (const headers of [
    { ...valid, etag: '"wrong"' },
    { ...valid, 'content-length': 'invalid' },
    { ...valid, 'content-length': '1' }, // stream exceeds its declared size while writing
  ]) {
    const directory = await temporary(t);
    let signal, cancelled = false;
    const client = api(async (_url, options) => {
      signal = options.signal;
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(zip); }, cancel() { cancelled = true; } }), { headers });
    });
    await assert.rejects(client.downloadScene({ scene_id: sceneId, version, output_dir: directory }));
    assert.equal(signal.aborted, true);
    assert.equal(cancelled, true);
    assert.deepEqual(await readdir(directory), []);
  }
});

test('scene download cancels the response and deletes its partial file on write failure', async t => {
  const directory = await temporary(t), probePath = path.join(directory, 'probe');
  const probe = await open(probePath, 'w');
  const prototype = Object.getPrototypeOf(probe), write = prototype.writeFile;
  await probe.close(); await rm(probePath);
  let signal, cancelled = false;
  const client = api(async (_url, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(zip); }, cancel() { cancelled = true; } }),
      { headers: { etag: `"${version}"`, 'content-length': String(zip.length) } });
  });
  try {
    prototype.writeFile = async () => { throw new Error('disk full'); };
    await assert.rejects(client.downloadScene({ scene_id: sceneId, version, output_dir: directory }), /disk full/);
  } finally { prototype.writeFile = write; }
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
  assert.deepEqual(await readdir(directory), []);
});

test('cached archive cannot claim another version even when its receipt matches the modified file', async t => {
  const directory = await temporary(t);
  const client = api(async () => new Response(zip, { headers: { etag: `"${version}"`, 'content-length': String(zip.length) } }));
  const args = { scene_id: sceneId, version, output_dir: directory };
  const first = await client.downloadScene(args);
  const changedZip = Buffer.from(zip); changedZip[changedZip.length - 1] = 1;
  await writeFile(first.file, changedZip);
  const receipt = JSON.parse(await readFile(first.receipt_file, 'utf8'));
  receipt.sha256 = hash(changedZip);
  await writeFile(first.receipt_file, JSON.stringify(receipt));
  await assert.rejects(client.downloadScene(args), /already exists/);
});

test('deprecated recovery client methods remain callable without advertising recovery tools', async () => {
  const calls = [];
  const client = api(async (url, options) => { calls.push({ path: url.pathname, body: JSON.parse(options.body) }); return response({ scene_id: sceneId, status: 'running' }); });
  await client.recoverScene({ scene_id: sceneId, expected_head: version, confirm_spend: true });
  await client.retrySceneStart({ scene_id: sceneId, confirm_spend: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.confirm_spend, true);
});

test('messageScene posts one message with its request identity to the messages route', async () => {
  const calls = [];
  const client = api(async (url, options) => { calls.push({ path: url.pathname, method: options.method, body: JSON.parse(options.body) }); return response({ scene_id: sceneId, message: { action: 'continued' } }); });
  await client.messageScene(sceneId, { text: ' Make the shelves oak. ', requestId, confirmSpend: true, expectedHead: version, regenerateObjects: ['chair-2'] });
  await client.messageScene(sceneId, { text: 'Add a rug.' });
  assert.deepEqual(calls[0], { path: `/api/v1/external/scene-generations/${sceneId}/messages`, method: 'POST',
    body: { request_id: requestId, text: 'Make the shelves oak.', confirm_spend: true, expected_head: version, regenerate_objects: ['chair-2'] } });
  assert.deepEqual(Object.keys(calls[1].body), ['request_id', 'text']);
  assert.match(calls[1].body.request_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  await assert.rejects(client.messageScene(sceneId, { regenerateObjects: ['chair-2'] }), /confirmSpend/);
  assert.equal(calls.length, 2);
});

test('messageScene tells a refused message, which starts nothing and never resumes, from an unknown outcome', async () => {
  const refusal = api(async () => Response.json({ statusCode: 403, code: 'insufficient_tokens', reason: 'scene_message_insufficient_tokens', message: 'There are not enough tokens for this message. Nothing was recorded or started: add tokens, then send the message again.' }, { status: 403 }));
  await assert.rejects(refusal.messageScene(sceneId, { text: 'Add a rug.', requestId, confirmSpend: true }), error => {
    assert.equal(error.request_id, requestId);
    assert.equal(error.reason, 'scene_message_insufficient_tokens');
    assert.match(error.billing_guidance.message, /Nothing was sent to the scene/);
    assert.doesNotMatch(error.message, /resumes automatically/);
    assert.match(error.message, /nothing was recorded/);
    return true;
  });
  const unconfirmed = api(async () => Response.json({ statusCode: 503, code: 'scene_message_unconfirmed', message: 'The message outcome could not be confirmed.' }, { status: 503 }));
  await assert.rejects(unconfirmed.messageScene(sceneId, { text: 'Add a rug.', requestId }), /outcome is unknown; send the same request_id and body again/);
});

test('one-shot URL start forwards autoContinue and never calls legacy endpoints', async () => {
  const calls = [];
  const client = api(async (url, options) => { calls.push({ path: url.pathname, body: JSON.parse(options.body) }); return response({ scene_id: sceneId, status: 'running' }); });
  await client.createScene({ ...input, auto_continue: true, sources: [{ filename: 'room.png', media_type: 'image/png', url: 'https://example.com/room.png' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, `/api/v1/external/workspaces/${workspace}/scene-generations/start`);
  assert.equal(calls[0].body.autoContinue, true);
  assert.equal(calls[0].body.sources[0].url, 'https://example.com/room.png');
  assert.equal(createSceneSchema.safeParse({ ...input, sources: [{ filename: 'room.png', media_type: 'image/png', url: 'file:///private/photo' }] }).success, false);
});

test('large source streams only to signed storage and upload completion needs no generate', async t => {
  const directory = await temporary(t); const filename = path.join(directory, 'video.mp4');
  const bytes = Buffer.alloc(33 * 1024 ** 2, 7); await writeFile(filename, bytes);
  const calls = [];
  const client = api(async (url, options) => {
    const uri = new URL(url); calls.push(uri.pathname);
    if (uri.pathname.endsWith('/start')) {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.sources, [{ filename: 'video.mp4', media_type: 'video/mp4', bytes: bytes.length, sha256: hash(bytes) }]);
      return response({ scene_id: sceneId, status: 'uploading', uploads: [{ filename: 'video.mp4', method: 'PUT', url: 'https://storage.example/video', headers: { 'Content-Type': 'video/mp4' }, expires_in: 3600 }] });
    }
    if (uri.host === 'storage.example') {
      assert.equal(options.headers['x-api-key'], undefined); assert.equal(options.redirect, 'error');
      let size = 0; const digest = createHash('sha256');
      for await (const chunk of options.body) { size += chunk.length; digest.update(chunk); }
      assert.equal(size, bytes.length); assert.equal(digest.digest('hex'), hash(bytes));
      return new Response(null, { status: 200 });
    }
    return response({ scene_id: sceneId, status: 'running' });
  });
  assert.equal((await client.createScene({ ...input, source_paths: [filename] })).status, 'running');
  assert.equal(calls.length, 3);
  assert.ok(!calls.some(route => /source-uploads|generate$/.test(route)));
});

test('download without a version resolves the current accepted delivery', async t => {
  const directory = await temporary(t); const calls = [];
  const client = api(async url => { calls.push(url.pathname); return url.pathname.endsWith('/download') ? new Response(zip, { headers: { 'content-type': 'application/zip', etag: `"${version}"`, 'content-length': String(zip.length) } }) : response({ download: { version } }); });
  assert.equal((await client.downloadScene({ scene_id: sceneId, output_dir: directory })).version, version);
  assert.equal(calls.length, 2);
});

test('signed upload failure preserves identity without retries or leaking storage URL', async t => {
  const directory = await temporary(t); const filename = path.join(directory, 'video.mp4');
  const file = await import('node:fs/promises').then(fs => fs.open(filename, 'w'));
  await file.truncate(33 * 1024 ** 2); await file.close();
  let requests = 0;
  const client = api(async (url, options) => {
    requests++;
    if (new URL(url).pathname.endsWith('/start')) return response({ scene_id: sceneId, uploads: [{ filename: 'video.mp4', method: 'PUT', url: 'https://storage.example/video?signature=private', headers: { 'Content-Type': 'video/mp4' } }] });
    throw new Error('Storage failed https://storage.example/video?signature=private');
  });
  await assert.rejects(client.createScene({ ...input, source_paths: [filename] }), error => {
    assert.match(error.message, new RegExp(sceneId)); assert.match(error.message, new RegExp(requestId));
    assert.doesNotMatch(error.message, /signature|storage.example/); return true;
  });
  assert.equal(requests, 2);
});

test('combined inline bytes stay bounded and remaining small files use signed uploads', async t => {
  const directory = await temporary(t);
  const filenames = [path.join(directory, 'one.mp4'), path.join(directory, 'two.mp4')];
  for (const filename of filenames) {
    const file = await import('node:fs/promises').then(fs => fs.open(filename, 'w'));
    await file.truncate(20 * 1024 ** 2); await file.close();
  }
  let uploaded = 0;
  const client = api(async (url, options) => {
    if (new URL(url).pathname.endsWith('/start')) {
      const sources = JSON.parse(options.body).sources;
      assert.ok(sources[0].base64); assert.equal(sources[1].base64, undefined);
      return response({ scene_id: sceneId, uploads: [{ filename: 'two.mp4', method: 'PUT', url: 'https://storage.example/two', headers: { 'Content-Type': 'video/mp4' } }] });
    }
    if (new URL(url).host === 'storage.example') {
      for await (const chunk of options.body) uploaded += chunk.length;
      return new Response(null, { status: 200 });
    }
    return response({ scene_id: sceneId, status: 'running' });
  });
  await client.createScene({ ...input, source_paths: filenames });
  assert.equal(uploaded, 20 * 1024 ** 2);
});

test('a stable release does not accept the Dev-only mock_mad_max scene option', async () => {
  const { version: packageVersion } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const accepted = createSceneSchema.safeParse({ ...input, options: { object_build_mode: 'mock_mad_max' } }).success;
  assert.ok(packageVersion.includes('-') || !accepted, `${packageVersion} is a stable release, but options.object_build_mode 'mock_mad_max' is still accepted; remove it from sceneOptionsSchema before releasing`);
});

test('scene sources accept extended images, videos, photometric data, point clouds and splats while rejecting unsupported files', async t => {
  const expectedLocal = [
    ['photo.heic', 'image/heic'],
    ['photo.heif', 'image/heif'],
    ['scan.tif', 'image/tiff'],
    ['scan.tiff', 'image/tiff'],
    ['raw.dng', 'image/x-adobe-dng'],
    ['clip.mkv', 'video/x-matroska'],
    ['capture.insv', 'video/x-insv'],
    ['lux.csv', 'text/csv'],
    ['photometry.json', 'application/json'],
    ['readings.tsv', 'text/tab-separated-values'],
    ['mesh.ply', 'application/x-ply'],
    ['scene.splat', 'application/x-splat'],
    ['scene.spz', 'application/x-spz'],
    ['scene.ksplat', 'application/x-ksplat'],
    ['points.npy', 'application/x-npy'],
    ['cloud.pcd', 'application/x-pcd'],
    ['lidar.las', 'application/vnd.las'],
    ['lidar.laz', 'application/x-laszip'],
    ['scan.e57', 'application/x-e57'],
    ['cloud.xyz', 'application/x-xyz'],
    ['cloud.pts', 'application/x-pts']
  ];
  const directory = await temporary(t);
  for (const [name] of expectedLocal) await writeFile(path.join(directory, name), `data:${name}`);
  const seen = [];
  const client = api(async (_url, options) => {
    seen.push(JSON.parse(options.body));
    return response({ scene_id: sceneId, status: 'running' });
  });
  await client.createScene({ ...input, source_paths: expectedLocal.map(([name]) => path.join(directory, name)) });
  assert.deepEqual(
    seen[0].sources.map(({ filename, media_type }) => [filename, media_type]),
    expectedLocal
  );
  const upperDir = await temporary(t);
  const upperCsv = path.join(upperDir, 'UPPER.CSV');
  await writeFile(upperCsv, 'x,y,lux\n0,0,500\n');
  await client.createScene({ ...input, source_paths: [upperCsv] });
  assert.equal(seen[1].sources[0].media_type, 'text/csv');

  const urlTypes = [...new Set(expectedLocal.map(([, mediaType]) => mediaType)), 'application/octet-stream'];
  for (const media_type of urlTypes) {
    assert.equal(
      createSceneSchema.safeParse({
        ...input,
        sources: [{ filename: 'source.dat', media_type, url: 'https://example.com/source.dat' }]
      }).success,
      true,
      `Expected HTTPS URL media_type ${media_type} to be accepted`
    );
  }

  let rejectedRequests = 0;
  const rejectClient = api(async () => { rejectedRequests++; return response({ scene_id: sceneId }); });
  for (const bad of ['notes.txt', 'blob.bin', 'run.exe']) {
    const file = path.join(directory, bad);
    await writeFile(file, 'unsupported');
    await assert.rejects(rejectClient.createScene({ ...input, source_paths: [file] }), /Scene sources support/);
  }
  assert.equal(rejectedRequests, 0);
  for (const media_type of ['text/plain', 'application/x-executable', 'image/gif']) {
    assert.equal(
      createSceneSchema.safeParse({
        ...input,
        sources: [{ filename: 'bad.txt', media_type, url: 'https://example.com/bad.txt' }]
      }).success,
      false,
      `Expected HTTPS URL media_type ${media_type} to be rejected`
    );
  }
});

test('viewer GLB download verifies magic bytes, ETag, Content-Length and SHA-256 with caching and optional version', async t => {
  const glb = Buffer.from('676c5446020000001000000000000000', 'hex');
  const glbVersion = `sha256:${hash(glb)}`;
  const directory = await temporary(t);
  const seen = [];
  const client = api(async url => {
    const parsed = new URL(url);
    seen.push(parsed);
    if (parsed.pathname.endsWith('/viewer-download')) {
      return new Response(glb, { headers: { 'content-type': 'model/gltf-binary', etag: `"${glbVersion}"`, 'content-length': String(glb.length) } });
    }
    return response({
      scene_id: sceneId,
      status: 'delivered',
      viewer_download: { version: glbVersion, size: glb.length, media_type: 'model/gltf-binary', url: 'https://untrusted.example/steal.glb' }
    });
  });

  const first = await client.downloadScene({ scene_id: sceneId, output_dir: directory, viewer: true });
  assert.equal(first.cached, false);
  assert.equal(first.package_kind, 'viewer');
  assert.equal(first.media_type, 'model/gltf-binary');
  assert.equal(first.version, glbVersion);
  assert.equal(first.sha256, glbVersion.slice(7));
  assert.equal(first.bytes, glb.length);
  assert.ok(first.file.endsWith('.glb'));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].origin, 'https://dev.example');
  assert.equal(seen[1].pathname, `/api/v1/external/scene-generations/${sceneId}/viewer-download`);
  assert.equal(seen[1].searchParams.get('version'), glbVersion);

  const second = await client.downloadScene({ scene_id: sceneId, output_dir: directory, kind: 'viewer' });
  assert.equal(second.cached, true);
  assert.equal(second.package_kind, 'viewer');
  assert.equal(seen.length, 3); // confirmed via GET /scene without re-downloading

  // Explicit version pins /viewer-download?version=... directly.
  const explicitDir = await temporary(t);
  const explicitCalls = [];
  const explicitClient = api(async url => {
    explicitCalls.push(new URL(url));
    return new Response(glb, { headers: { 'content-type': 'model/gltf-binary', etag: `"${glbVersion}"`, 'content-length': String(glb.length) } });
  });
  const explicit = await explicitClient.downloadScene({ scene_id: sceneId, output_dir: explicitDir, viewer: true, version: glbVersion });
  assert.equal(explicit.cached, false);
  assert.equal(explicitCalls.length, 1);
  assert.equal(explicitCalls[0].searchParams.get('version'), glbVersion);

  // Optional ?version= fallback when report indicates availability without a pre-known version string.
  const optionalDir = await temporary(t);
  const optionalCalls = [];
  const optionalClient = api(async url => {
    const parsed = new URL(url);
    optionalCalls.push(parsed);
    if (parsed.pathname.endsWith('/viewer-download')) {
      return new Response(glb, { headers: { 'content-type': 'model/gltf-binary', etag: `"${glbVersion}"`, 'content-length': String(glb.length) } });
    }
    return response({ scene_id: sceneId, status: 'delivered', viewer_download: { media_type: 'model/gltf-binary' } });
  });
  const optionalFirst = await optionalClient.downloadScene({ scene_id: sceneId, output_dir: optionalDir, viewer: true });
  assert.equal(optionalFirst.cached, false);
  assert.equal(optionalFirst.version, glbVersion);
  assert.equal(optionalCalls[1].pathname, `/api/v1/external/scene-generations/${sceneId}/viewer-download`);
  assert.equal(optionalCalls[1].searchParams.get('version'), null);
  const optionalSecond = await optionalClient.downloadScene({ scene_id: sceneId, output_dir: optionalDir, viewer: true });
  assert.equal(optionalSecond.cached, true);
  assert.equal(optionalSecond.version, glbVersion);
});

test('viewer GLB download rejects invalid magic, header/digest mismatches, missing availability and conflicting flags', async t => {
  const glb = Buffer.from('676c5446020000001000000000000000', 'hex');
  const glbVersion = `sha256:${hash(glb)}`;
  const badZipAsGlb = Buffer.from('504b030400000000', 'hex');
  const badZipVersion = `sha256:${hash(badZipAsGlb)}`;
  const validHeaders = { 'content-type': 'model/gltf-binary', etag: `"${glbVersion}"`, 'content-length': String(glb.length) };
  const changedGlb = Buffer.from(glb); changedGlb[changedGlb.length - 1] = 0xff;

  for (const [body, headers, reqVersion, expected] of [
    [badZipAsGlb, { 'content-type': 'model/gltf-binary', etag: `"${badZipVersion}"`, 'content-length': String(badZipAsGlb.length) }, badZipVersion, /not a GLB/],
    [glb, { ...validHeaders, etag: `"sha256:${'c'.repeat(64)}"` }, glbVersion, /ETag/],
    [glb, { ...validHeaders, 'content-length': undefined }, glbVersion, /Content-Length/],
    [glb, { ...validHeaders, 'content-length': String(glb.length + 2) }, glbVersion, /byte count/],
    [changedGlb, validHeaders, glbVersion, /SHA-256/]
  ]) {
    const dir = await temporary(t);
    const filtered = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined));
    const client = api(async () => new Response(body, { headers: filtered }));
    await assert.rejects(client.downloadScene({ scene_id: sceneId, output_dir: dir, viewer: true, version: reqVersion }), expected);
    assert.deepEqual(await readdir(dir), []);
  }

  const missingDir = await temporary(t);
  const unavailable = api(async () => response({ scene_id: sceneId, status: 'running', viewer_download: null }));
  await assert.rejects(unavailable.downloadScene({ scene_id: sceneId, output_dir: missingDir, viewer: true }), /No viewer model download/);

  let conflictCalls = 0;
  const conflictClient = api(async () => { conflictCalls++; return response({}); });
  await assert.rejects(conflictClient.downloadScene({ scene_id: sceneId, output_dir: missingDir, checkpoint: true, viewer: true }), /at most one/);
  await assert.rejects(conflictClient.downloadScene({ scene_id: sceneId, output_dir: missingDir, kind: 'viewer', draft_views: true }), /conflicts/);
  assert.equal(conflictCalls, 0);
});

test('draft-views download streams latest_draft PNGs via fixed same-origin route, sanitizes names, caches and cleans up on failure', async t => {
  const pngA = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pngB = Buffer.from('89504e470d0a1a0a0000000d49484453', 'hex');
  const digestA = `sha256:${hash(pngA)}`;
  const digestB = `sha256:${hash(pngB)}`;
  const pubVersion = `sha256:${hash(Buffer.from('draft-publication-1'))}`;
  const observedAt = '2026-12-07T11:45:44.000Z';
  const capturedAt = '2026-12-07T11:45:40.000Z';
  const draftReport = {
    scene_id: sceneId,
    status: 'running',
    latest_draft: {
      version: pubVersion,
      observed_at: observedAt,
      captured_at: capturedAt,
      views: [
        { id: '../../Overview Main', name: 'Overview Main', camera: { near: 0.1, far: 100 }, image: { version: digestA, size: pngA.length, media_type: 'image/png', url: 'https://untrusted.example/steal-a.png' } },
        { id: 'corner_north', name: 'North Corner', camera: { near: 0.1, far: 100 }, image: { version: digestB, size: pngB.length, media_type: 'image/png', url: 'https://untrusted.example/steal-b.png' } }
      ]
    }
  };

  const directory = await temporary(t);
  const seen = [];
  const client = api(async url => {
    const parsed = new URL(url);
    seen.push(parsed);
    if (parsed.pathname.endsWith('/draft-views/file')) {
      assert.equal(parsed.origin, 'https://dev.example');
      assert.equal(parsed.searchParams.get('publication'), pubVersion);
      const body = parsed.searchParams.get('digest') === digestA ? pngA : pngB;
      const digest = parsed.searchParams.get('digest');
      return new Response(body, { headers: { 'content-type': 'image/png', etag: `"${digest}"`, 'content-length': String(body.length) } });
    }
    return response(draftReport);
  });

  const first = await client.downloadScene({ scene_id: sceneId, output_dir: directory, draft_views: true });
  assert.equal(first.cached, false);
  assert.equal(first.package_kind, 'draft_views');
  assert.equal(first.version, pubVersion);
  assert.equal(first.observed_at, observedAt);
  assert.equal(first.captured_at, capturedAt);
  assert.equal(first.count, 2);
  assert.equal(first.views.length, 2);
  for (const view of first.views) {
    assert.equal(path.dirname(view.file), path.resolve(directory));
    assert.ok(view.file.endsWith('.png'));
    assert.equal(view.cached, false);
  }
  assert.deepEqual(await readFile(first.views[0].file), pngA);
  assert.deepEqual(await readFile(first.views[1].file), pngB);
  assert.equal(seen.length, 3); // 1 GET scene + 2 GET draft-views/file

  // Cached re-run reads scene report once and downloads 0 images.
  const second = await client.downloadDraftViews({ scene_id: sceneId, output_dir: directory });
  assert.equal(second.cached, true);
  assert.equal(second.count, 2);
  assert.ok(second.views.every(v => v.cached === true));
  assert.equal(seen.length, 4);

  // Stale publication version is rejected before downloading.
  const staleDir = await temporary(t);
  await assert.rejects(client.downloadDraftViews({ scene_id: sceneId, output_dir: staleDir, version: `sha256:${'d'.repeat(64)}` }), /draft version changed/);
  assert.deepEqual(await readdir(staleDir), []);

  // Existing modified file is preserved without overwriting.
  await writeFile(first.views[0].file, 'user-edited');
  await assert.rejects(client.downloadDraftViews({ scene_id: sceneId, output_dir: directory }), /already exists/);
  assert.equal(await readFile(first.views[0].file, 'utf8'), 'user-edited');

  // Mid-batch failure (view 2 fails signature check) cleans up view 1 too.
  const failDir = await temporary(t);
  const failing = api(async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/draft-views/file')) {
      if (parsed.searchParams.get('digest') === digestA) {
        return new Response(pngA, { headers: { 'content-type': 'image/png', etag: `"${digestA}"`, 'content-length': String(pngA.length) } });
      }
      const badPng = Buffer.from('not-a-png-payload');
      const badDigest = `sha256:${hash(badPng)}`;
      return new Response(badPng, { headers: { 'content-type': 'image/png', etag: `"${badDigest}"`, 'content-length': String(badPng.length) } });
    }
    return response({
      ...draftReport,
      latest_draft: {
        ...draftReport.latest_draft,
        views: [
          draftReport.latest_draft.views[0],
          { id: 'bad', name: 'Bad', image: { version: `sha256:${hash(Buffer.from('not-a-png-payload'))}`, media_type: 'image/png' } }
        ]
      }
    });
  });
  await assert.rejects(failing.downloadDraftViews({ scene_id: sceneId, output_dir: failDir }), /not a valid image\/png/);
  assert.deepEqual(await readdir(failDir), []);

  // Missing latest_draft fails clearly.
  const emptyDir = await temporary(t);
  const noDraft = api(async () => response({ scene_id: sceneId, status: 'preparing', latest_draft: null }));
  await assert.rejects(noDraft.downloadDraftViews({ scene_id: sceneId, output_dir: emptyDir }), /No draft views/);
});

test('POST /start handles 202 Accepted with preparing status, idempotent replay, and structured 409 conflict', async () => {
  const preparingState = {
    scene_id: sceneId,
    status: 'preparing',
    phase: 'preparing',
    progress: 0,
    step: null,
    created_at: '2026-12-07T10:00:00.000Z',
    updated_at: '2026-12-07T10:00:00.000Z',
    completed_at: null,
    uploads: []
  };
  let calls = 0;
  const accepted = api(async () => {
    calls++;
    return new Response(JSON.stringify(preparingState), { status: 202, headers: { 'content-type': 'application/json' } });
  });
  const first = await accepted.createScene(input);
  assert.equal(first.scene_id, sceneId);
  assert.equal(first.status, 'preparing');
  assert.equal(first.progress, 0);
  assert.equal(first.step, null);
  assert.equal(first.created_at, '2026-12-07T10:00:00.000Z');
  assert.equal(first.completed_at, null);
  const replay = await accepted.createScene(input);
  assert.deepEqual(replay, preparingState);
  assert.equal(calls, 2);

  const conflict = api(async () => Response.json(
    { statusCode: 409, code: 'request_id_reused', message: 'The request ID belongs to a different scene start request.' },
    { status: 409 }
  ));
  await assert.rejects(conflict.createScene(input), error => {
    assert.equal(error.code, 'request_id_reused');
    assert.equal(error.http_status, 409);
    return true;
  });
});

test('scrubbed External Scene API responses with progress, step, timestamps and stripped internal fields work end-to-end', async t => {
  const glb = Buffer.from('676c5446020000001000000000000000', 'hex');
  const glbVersion = `sha256:${hash(glb)}`;
  const scrubbedReport = {
    scene_id: sceneId,
    status: 'delivered',
    phase: 'delivered',
    progress: 100,
    step: 'delivery',
    created_at: '2026-12-07T10:00:00.000Z',
    updated_at: '2026-12-07T11:46:00.000Z',
    completed_at: '2026-12-07T11:46:00.000Z',
    sources: [{ filename: 'room.png', media_type: 'image/png', sha256: hash(Buffer.from('photo')), bytes: 5 }],
    objects: [{ id: 'table-1', name: 'Worktable', state: 'accepted', placement: 'placed', target_size: { width: 0.88, depth: 0.46, height: 0.75 }, attempts: [{ state: 'completed', outcome: 'accepted' }] }],
    cancellation: { requested: false, scene_cancelled: false, unconfirmed_count: 0 },
    next_message: { action: 'continue', requires_confirm_spend: true, accepts_text: true, requires_text: true, expected_head: null, regenerable_objects: [], reason: null },
    download: { version, size: zip.length, url: `/api/v1/external/scene-generations/${sceneId}/download?version=${encodeURIComponent(version)}` },
    viewer_download: { version: glbVersion, size: glb.length, media_type: 'model/gltf-binary', url: `/api/v1/external/scene-generations/${sceneId}/viewer-download?version=${encodeURIComponent(glbVersion)}` },
    checkpoint_download: { version, size: zip.length, captured_at: '2026-12-07T11:45:44.000Z', url: `/api/v1/external/scene-generations/${sceneId}/checkpoint-download?version=${encodeURIComponent(version)}` }
  };
  const client = api(async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/download')) return new Response(zip, { headers: { 'content-type': 'application/zip', etag: `"${version}"`, 'content-length': String(zip.length) } });
    if (parsed.pathname.endsWith('/checkpoint-download')) return new Response(zip, { headers: { 'content-type': 'application/zip', etag: `"${version}"`, 'content-length': String(zip.length) } });
    if (parsed.pathname.endsWith('/viewer-download')) return new Response(glb, { headers: { 'content-type': 'model/gltf-binary', etag: `"${glbVersion}"`, 'content-length': String(glb.length) } });
    return response(scrubbedReport);
  });

  const fetched = await client.getScene(sceneId);
  assert.equal(fetched.progress, 100);
  assert.equal(fetched.step, 'delivery');
  assert.equal(fetched.created_at, '2026-12-07T10:00:00.000Z');
  assert.equal(fetched.updated_at, '2026-12-07T11:46:00.000Z');
  assert.equal(fetched.completed_at, '2026-12-07T11:46:00.000Z');
  assert.equal(fetched.checkpoint_download.captured_at, '2026-12-07T11:45:44.000Z');
  assert.equal(fetched.objects[0].dimension_description, undefined);
  assert.equal(fetched.sources[0].key, undefined);
  assert.equal(fetched.next_message.price_basis, undefined);

  // All three download modes coexist in the same output_dir without colliding.
  const dir = await temporary(t);
  const simRes = await client.downloadScene({ scene_id: sceneId, output_dir: dir });
  const chkRes = await client.downloadScene({ scene_id: sceneId, output_dir: dir, checkpoint: true });
  const glbRes = await client.downloadScene({ scene_id: sceneId, output_dir: dir, viewer: true });
  assert.notEqual(simRes.file, chkRes.file);
  assert.notEqual(simRes.file, glbRes.file);
  assert.notEqual(chkRes.file, glbRes.file);
  assert.equal(glbRes.package_kind, 'viewer');
  assert.equal(chkRes.package_kind, 'checkpoint');
});
