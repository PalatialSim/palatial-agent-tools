import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PalatialClient } from '../src/client.js';

const r2 = 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com';
const MiB = 1024 ** 2;
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const uploadId = 'upl_0123456789abcdefghijklmnop';

async function sparse(dir, name, bytes) {
  const file = path.join(dir, name);
  const handle = await open(file, 'w');
  await handle.write(Buffer.from('mesh-start'), 0, 10, 0);
  await handle.truncate(bytes);
  await handle.close();
  return file;
}
async function sha256File(file) {
  const hash = createHash('sha256');
  const handle = await open(file);
  for await (const chunk of handle.createReadStream()) hash.update(chunk);
  return hash.digest('hex');
}
async function fixture(t, fetchImpl) {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-uploads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sleeps = [];
  const client = new PalatialClient({ apiKey: 'upload-test-key', baseUrl: 'https://dev.example/api/v1/external/', fetchImpl, receiptDir: path.join(dir, 'requests'), sleep: async ms => { sleeps.push(ms); } });
  return { dir, client, sleeps };
}
async function drain(body) {
  let bytes = 0;
  for await (const chunk of body) bytes += chunk.byteLength;
  return bytes;
}

test('a create over the inline budget sends the large file by upload_id and the rest inline, with no URL exposed', async t => {
  const size = 100 * 1000 * 1000;
  const partSize = 32 * MiB;
  const partCount = Math.ceil(size / partSize);
  const calls = [];
  let failedOnce = false, completed = false, createBody;
  const { dir, client, sleeps } = await fixture(t, async (url, init) => {
    const parsed = new URL(url);
    calls.push({ origin: parsed.origin, path: parsed.pathname, method: init.method, headers: init.headers });
    if (parsed.origin === r2) {
      assert.deepEqual(Object.keys(init.headers), ['Content-Length']);
      const part = Number(parsed.searchParams.get('part'));
      const expected = Math.min(partSize, size - (part - 1) * partSize);
      assert.equal(init.headers['Content-Length'], String(expected));
      assert.equal(await drain(init.body), expected);
      if (part === 2 && !failedOnce) { failedOnce = true; return new Response('busy', { status: 503 }); }
      return new Response(null, { status: 200, headers: { etag: `"p${part}"` } });
    }
    const route = parsed.pathname.replace('/api/v1/external/', '');
    if (route === 'uploads') {
      const body = JSON.parse(init.body);
      assert.equal(body.purpose, 'asset-input');
      assert.equal(body.filename, 'big.glb');
      assert.equal(body.size_bytes, size);
      assert.equal(body.sha256, await sha256File(path.join(dir, 'big.glb')));
      assert.match(init.headers['Idempotency-Key'], /^[A-Za-z0-9._:-]{1,128}$/);
      // Only the first part is signed up front; the client signs the rest.
      return json({ upload_id: uploadId, state: 'uploading', transport: 's3-multipart', part_size_bytes: partSize, part_count: partCount, expires_at: '2026-12-22T00:00:00Z', uploaded_parts: [], parts: [{ part_number: 1, url: `${r2}/b/k?part=1&X-Amz-Signature=s`, size_bytes: partSize }] }, 201);
    }
    if (route === `uploads/${uploadId}/parts`) {
      const { part_numbers } = JSON.parse(init.body);
      return json({ parts: part_numbers.map(n => ({ part_number: n, url: `${r2}/b/k?part=${n}&X-Amz-Signature=s`, size_bytes: Math.min(partSize, size - (n - 1) * partSize) })) });
    }
    if (route === `uploads/${uploadId}/complete`) { completed = true; return json({ upload_id: uploadId, state: 'ready', size_bytes: size }); }
    if (route === 'assets/create/cadtosim') {
      assert.ok(completed, 'the create waits for the upload to be ready');
      createBody = init.body;
      return json({ id: 'asset-large', status: 'SUBMITTED' }, 201);
    }
    throw new Error(`unexpected ${init.method} ${parsed.pathname}`);
  });
  await sparse(dir, 'big.glb', size);
  const image = path.join(dir, 'ref.png'); await writeFile(image, Buffer.from('89504e470d0a1a0a', 'hex'));
  const result = await client.create({ source: 'cad', name: 'Large mesh', description: 'A big part', mesh_path: path.join(dir, 'big.glb'), image_path: image, units: 'm', up_direction: 'z' });
  assert.equal(result.asset_id, 'asset-large');
  assert.equal(createBody.has('mesh'), false, 'the large file is not inline');
  assert.deepEqual(JSON.parse(createBody.get('upload_ids')), { mesh: uploadId });
  assert.equal(createBody.get('image').size, 8, 'the small file stays inline');
  const storage = calls.filter(call => call.origin === r2);
  assert.equal(storage.length, partCount + 1, 'only the failed part was sent again');
  assert.ok(storage.every(call => call.method === 'PUT' && call.headers['x-api-key'] === undefined));
  assert.ok(calls.filter(call => call.origin !== r2).every(call => call.headers['x-api-key'] === 'upload-test-key'));
  assert.equal(calls.filter(call => call.path.endsWith('/uploads')).length, 1, 'the upload is created once');
  assert.equal(calls.filter(call => call.path.endsWith('/cadtosim')).length, 1);
  assert.deepEqual(sleeps, [500], 'only the failed part waited');
  assert.ok(!JSON.stringify(result).includes('X-Amz-Signature'));
});

test('files under the inline budget stay inline; caps follow the server (400 MiB per request, video 300 MiB)', async t => {
  let calls = 0, createBody;
  const { dir, client } = await fixture(t, async (_url, init) => { calls++; createBody = init.body; return json({ id: 'asset-inline' }, 201); });
  const mesh = await sparse(dir, 'medium.glb', 80 * 1000 * 1000);
  await client.create({ source: 'cad', name: 'Medium mesh', description: 'A part', mesh_path: mesh, units: 'm', up_direction: 'z' });
  assert.equal(calls, 1);
  assert.equal(createBody.get('mesh').size, 80 * 1000 * 1000);
  assert.equal(createBody.has('upload_ids'), false);
  const tooBig = await sparse(dir, 'huge.glb', 400 * MiB + 1);
  await assert.rejects(client.create({ source: 'cad', name: 'Huge mesh', description: 'A part', mesh_path: tooBig, units: 'm', up_direction: 'z' }), /at most 400 MiB/);
  const nearCap = await sparse(dir, 'near.glb', 390 * MiB);
  const datasheet = await sparse(dir, 'sheet.pdf', 20 * MiB);
  await assert.rejects(client.create({ source: 'cad', name: 'Two inputs', description: 'A part', mesh_path: nearCap, datasheet_path: datasheet, units: 'm', up_direction: 'z' }), /400 MiB of files in total/);
  const video = await sparse(dir, 'clip.mp4', 300 * MiB + 1);
  const photo = path.join(dir, 'p.png'); await writeFile(photo, 'png');
  await assert.rejects(client.create({ source: 'image', mode: 'parametric', effort: 'mad_max', name: 'Video item', description: 'A thing', image_path: photo, video_path: video }), /at most 300 MiB/);
  assert.equal(calls, 1);
});

test('upload part URLs outside Palatial object storage are refused before any byte is sent and nothing is created', async t => {
  const calls = [];
  const { dir, client } = await fixture(t, async (url, init) => {
    calls.push(`${init.method} ${new URL(url).host}${new URL(url).pathname}`);
    return json({ upload_id: uploadId, state: 'uploading', part_size_bytes: 32 * MiB, part_count: 3, parts: [{ part_number: 1, url: 'https://attacker.example/steal', size_bytes: 32 * MiB }] }, 201);
  });
  const mesh = await sparse(dir, 'big.glb', 95 * 1000 * 1000);
  await assert.rejects(client.create({ source: 'cad', name: 'Large mesh', description: 'A part', mesh_path: mesh, units: 'm', up_direction: 'z' }), /outside Palatial object storage/);
  assert.deepEqual(calls, ['POST dev.example/api/v1/external/uploads']);
});

test('a failed completion stops before the create', async t => {
  // The server refuses a stored mismatch with 409; a 200 that is not `ready` is refused the same way.
  for (const answer of [json({ statusCode: 409, code: 'UPLOAD_STORED_MISMATCH', message: 'Stored object does not match.' }, 409), json({ upload_id: uploadId, state: 'failed', code: 'UPLOAD_STORED_MISMATCH' })]) {
    const routes = [];
    const { dir, client } = await fixture(t, async (url, init) => {
      const parsed = new URL(url);
      if (parsed.origin === r2) { await drain(init.body); return new Response(null, { status: 200 }); }
      const route = parsed.pathname.replace('/api/v1/external/', '');
      routes.push(route);
      if (route === 'uploads') return json({ upload_id: uploadId, state: 'uploading', part_size_bytes: 64 * MiB, part_count: 2, uploaded_parts: [], parts: [1, 2].map(n => ({ part_number: n, url: `${r2}/k?part=${n}`, size_bytes: n === 1 ? 64 * MiB : 95 * 1000 * 1000 - 64 * MiB })) }, 201);
      if (route.endsWith('/complete')) return answer.clone();
      throw new Error(`unexpected ${route}`);
    });
    const mesh = await sparse(dir, 'big.glb', 95 * 1000 * 1000);
    await assert.rejects(client.create({ source: 'cad', name: 'Large mesh', description: 'A part', mesh_path: mesh, units: 'm', up_direction: 'z' }), error => /UPLOAD_STORED_MISMATCH/.test(`${error.message} ${error.code}`));
    assert.deepEqual(routes, ['uploads', `uploads/${uploadId}/complete`], 'refused once, never retried, and no create');
  }
});

test('the same file named twice in a field that goes by upload is refused before anything is sent', async t => {
  const calls = [];
  const { dir, client } = await fixture(t, async (url, init) => { calls.push(url); return json({ id: 'never' }, 201); });
  const photo = await sparse(dir, 'big.png', 50 * 1000 * 1000);
  await assert.rejects(client.create({ source: 'image', mode: 'parametric', name: 'Twice', description: 'A thing', image_paths: [photo, photo] }), /named twice for file/);
  assert.deepEqual(calls, []);
});

/** A mock API + storage that accepts any number of uploads and records what the create received. */
function uploadServer({ completeFailures = 0 } = {}) {
  const state = { uploads: [], createBody: undefined, createPath: undefined, completeCalls: 0, createTimeout: undefined };
  let completeLeft = completeFailures;
  state.fetch = async (url, init) => {
    const parsed = new URL(url);
    if (parsed.origin === r2) { await drain(init.body); return new Response(null, { status: 200 }); }
    const route = parsed.pathname.replace('/api/v1/external/', '');
    if (route === 'uploads') {
      const body = JSON.parse(init.body);
      const id = `upl_${String(state.uploads.length).padStart(26, '0')}`;
      state.uploads.push({ id, ...body });
      const count = Math.max(1, Math.ceil(body.size_bytes / (32 * MiB)));
      return json({ upload_id: id, state: 'uploading', part_size_bytes: 32 * MiB, part_count: count, uploaded_parts: [], parts: Array.from({ length: count }, (_, i) => ({ part_number: i + 1, url: `${r2}/${id}?part=${i + 1}`, size_bytes: Math.min(32 * MiB, body.size_bytes - i * 32 * MiB) })) }, 201);
    }
    if (route.endsWith('/complete')) {
      state.completeCalls++;
      if (completeLeft-- > 0) return json({ statusCode: 503, code: 'UPLOAD_UNAVAILABLE', message: 'busy', retryable: true }, 503, { 'Retry-After': '5' });
      return json({ state: 'ready' });
    }
    if (route.startsWith('assets/create') && state.uploads.some(upload => upload.purpose !== 'asset-input')) return json({ statusCode: 400, code: 'UPLOAD_PURPOSE_MISMATCH', message: 'wrong purpose' }, 400);
    if (route.startsWith('assets/create')) { state.createBody = init.body; state.createPath = route; return json({ id: 'asset-up', status: 'SUBMITTED' }, 201); }
    throw new Error(`unexpected ${route}`);
  };
  return state;
}

test('repeated fields are named as lists, every create upload (reference meshes too) is an asset-input, and a busy complete is asked again', async t => {
  const server = uploadServer({ completeFailures: 2 });
  const { dir, client, sleeps } = await fixture(t, server.fetch);
  const a = await sparse(dir, 'a.glb', 50 * 1000 * 1000);
  const b = await sparse(dir, 'b.stl', 45 * 1000 * 1000);
  const photo = path.join(dir, 'p.png'); await writeFile(photo, 'png');
  await client.create({ source: 'files', name: 'Two meshes', description: 'Parts', files: [{ path: a, purpose: 'exact_geometry' }, { path: b, purpose: 'unused' }, { path: photo }] });
  assert.equal(server.createPath, 'assets/create');
  assert.deepEqual(JSON.parse(server.createBody.get('upload_ids')), { files: server.uploads.map(upload => upload.id) });
  assert.equal(server.uploads.length, 3, 'every file of an uploaded field goes by upload');
  assert.ok(server.uploads.every(upload => upload.purpose === 'asset-input'));
  assert.equal(server.createBody.has('files'), false);
  assert.ok(server.completeCalls >= 5 && sleeps.includes(5000), 'UPLOAD_UNAVAILABLE honoured Retry-After and was retried');
  // A Mad Max reference mesh is an asset-input like every create field, under the routes' 96 MiB cap.
  const refServer = uploadServer();
  const { dir: refDir, client: refClient } = await fixture(t, refServer.fetch);
  const ref = await sparse(refDir, 'scan.glb', 95 * MiB);
  const video = await sparse(refDir, 'clip.mp4', 10 * MiB);
  const shot = path.join(refDir, 's.png'); await writeFile(shot, 'png');
  await refClient.create({ source: 'image', mode: 'parametric', effort: 'mad_max', name: 'Scanned item', description: 'A thing', image_path: shot, video_path: video, reference_mesh_path: ref });
  assert.deepEqual(refServer.uploads.map(upload => upload.purpose), ['asset-input']);
  assert.deepEqual(JSON.parse(refServer.createBody.get('upload_ids')), { reference_mesh: refServer.uploads[0].id });
  assert.equal(refServer.createBody.get('video').size, 10 * MiB);
  const tooLarge = await sparse(refDir, 'big-scan.glb', 96 * MiB + 1);
  await assert.rejects(refClient.create({ source: 'image', mode: 'parametric', effort: 'mad_max', name: 'Scanned item', description: 'A thing', image_path: shot, reference_mesh_path: tooLarge }), /at most 96 MiB/);
});

test('a symbolic link to a large input is read the same way inline or uploaded', async t => {
  const { symlink } = await import('node:fs/promises');
  const server = uploadServer();
  const { dir, client } = await fixture(t, server.fetch);
  const target = await sparse(dir, 'real.glb', 95 * 1000 * 1000);
  const link = path.join(dir, 'link.glb'); await symlink(target, link);
  await client.create({ source: 'cad', name: 'Linked mesh', description: 'A part', mesh_path: link, units: 'm', up_direction: 'z' });
  assert.equal(server.uploads[0].filename, 'link.glb', 'the name the caller gave is kept');
  assert.deepEqual(JSON.parse(server.createBody.get('upload_ids')), { mesh: server.uploads[0].id });
});

test('an upload is keyed by its file and target; creating it again resumes from the parts storage holds, and a finished one is reused', async t => {
  const size = 100 * 1000 * 1000, partSize = 32 * MiB, partCount = Math.ceil(size / partSize);
  const signedFor = numbers => numbers.map(n => ({ part_number: n, url: `${r2}/k?part=${n}`, size_bytes: Math.min(partSize, size - (n - 1) * partSize) }));
  for (const [existing, expectedPuts, expectedRoutes] of [
    // The replayed create lists what storage holds and signs only the rest; nothing else is asked.
    [{ state: 'uploading', uploaded_parts: [2], parts: signedFor([1, 3]) }, [1, 3], ['uploads', `uploads/${uploadId}/complete`]],
    [{ state: 'ready', uploaded_parts: [], parts: [] }, [], ['uploads']]
  ]) {
    const puts = [], routes = [], keys = [];
    const { dir, client } = await fixture(t, async (url, init) => {
      const parsed = new URL(url);
      if (parsed.origin === r2) { await drain(init.body); puts.push(Number(parsed.searchParams.get('part'))); return new Response(null, { status: 200 }); }
      const route = parsed.pathname.replace('/api/v1/external/', '');
      routes.push(route);
      if (route === 'uploads') {
        keys.push(init.headers['Idempotency-Key']);
        return json({ upload_id: uploadId, part_size_bytes: partSize, part_count: partCount, ...existing }, 201);
      }
      if (route.endsWith('/complete')) return json({ state: 'ready' });
      if (route.startsWith('assets/create')) return json({ id: 'asset-resumed' }, 201);
      throw new Error(`unexpected ${route}`);
    });
    const mesh = await sparse(dir, 'big.glb', size);
    const input = { source: 'cad', name: 'Large mesh', description: 'A part', mesh_path: mesh, units: 'm', up_direction: 'z' };
    await client.create(input);
    assert.deepEqual(puts.sort(), expectedPuts, existing.state);
    assert.deepEqual(routes.filter(route => !route.startsWith('assets/')), expectedRoutes, existing.state);
    // The same file for the same route gets the same key on every call.
    await client.create(input);
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
    assert.match(keys[0], /^upl-v1:[a-f0-9]{64}$/);
  }
  const { uploadKey } = await import('../src/uploads.js');
  const base = { sha256: 'a'.repeat(64), size: 1, filename: 'x.glb', mediaType: 'model/gltf-binary', purpose: 'asset-input', target: 'assets/create/cadtosim#mesh' };
  assert.notEqual(uploadKey(base), uploadKey({ ...base, target: 'assets/create#files' }));
  assert.notEqual(uploadKey(base), uploadKey({ ...base, sha256: 'b'.repeat(64) }));
  assert.notEqual(uploadKey(base), uploadKey({ ...base, filename: 'y.glb' }));
});
