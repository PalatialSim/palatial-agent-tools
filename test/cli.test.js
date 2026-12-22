import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';

test('CLI checkpoint mode reads the scene report and downloads the named checkpoint', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-cli-checkpoint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const observedPath = path.join(dir, 'observed.txt'), mockPath = path.join(dir, 'fetch.mjs');
  const zip = Buffer.from('504b0304000102', 'hex'), version = `sha256:${createHash('sha256').update(zip).digest('hex')}`;
  const sceneId = 'abcdef0123456789abcdef01';
  await writeFile(mockPath, `import { appendFile } from 'node:fs/promises';
    globalThis.fetch = async url => {
      await appendFile(process.env.TEST_OBSERVATION, String(url) + '\\n');
      if (url.pathname.endsWith('/checkpoint-download')) return new Response(Buffer.from(${JSON.stringify(zip.toString('hex'))}, 'hex'), { headers: { etag: ${JSON.stringify(`"${version}"`)}, 'content-length': '${zip.length}' } });
      return new Response(JSON.stringify({ checkpoint_download: { version: ${JSON.stringify(version)} } }), { headers: { 'content-type': 'application/json' } });
    };`);
  const result = execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url)), 'scene-download', '--scene-id', sceneId,
    '--output-dir', path.join(dir, 'output'), '--checkpoint'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, PALATIAL_API_KEY: 'fixture-key',
      PALATIAL_API_URL: 'https://api.example.test/api/v1/external/', TEST_OBSERVATION: observedPath } });
  assert.equal(JSON.parse(result).package_kind, 'checkpoint');
  const urls = (await readFile(observedPath, 'utf8')).trim().split('\n').map(value => new URL(value));
  assert.equal(urls.length, 2);
  assert.equal(urls[1].pathname, `/api/v1/external/scene-generations/${sceneId}/checkpoint-download`);
  assert.equal(urls[1].searchParams.get('version'), version);
});

test('CLI repair request reaches the shared API client once with exact feedback and lineage', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-cli-feedback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requestPath = path.join(dir, 'repair.json');
  const observedPath = path.join(dir, 'observed.json');
  const mockPath = path.join(dir, 'fetch.mjs');
  const body = { from: 'texture', mode: 'auto', sourceRunId: 'asset-source', feedback: 'Add readable key legends; preserve the housing.' };
  await writeFile(requestPath, JSON.stringify(body));
  await writeFile(mockPath, `import { writeFile } from 'node:fs/promises';
    globalThis.fetch = async (url, init) => {
      await writeFile(process.env.TEST_OBSERVATION, JSON.stringify({ url: String(url), method: init.method, body: JSON.parse(init.body) }));
      return new Response(JSON.stringify({ id: 'asset-keyboard' }), { headers: { 'content-type': 'application/json' } });
    };`);
  const result = execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url)), 'reprocess', '--asset-id', 'asset-keyboard', '--request', requestPath],
    { encoding: 'utf8', env: { PATH: process.env.PATH, PALATIAL_API_KEY: 'fixture-key',
      PALATIAL_API_URL: 'https://api.example.test/api/v1/external/', TEST_OBSERVATION: observedPath } });
  assert.equal(JSON.parse(result).id, 'asset-keyboard');
  assert.deepEqual(JSON.parse(await readFile(observedPath, 'utf8')), {
    url: 'https://api.example.test/api/v1/external/assets/asset-keyboard/reprocess', method: 'POST', body });
});

test('CLI scene-message sends one message with the confirm-spend flag to the messages route', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-cli-scene-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const observedPath = path.join(dir, 'observed.json');
  const mockPath = path.join(dir, 'fetch.mjs');
  await writeFile(mockPath, `import { writeFile } from 'node:fs/promises';
    globalThis.fetch = async (url, init) => {
      await writeFile(process.env.TEST_OBSERVATION, JSON.stringify({ url: String(url), method: init.method, body: JSON.parse(init.body) }));
      return new Response(JSON.stringify({ message: { action: 'continued' } }), { headers: { 'content-type': 'application/json' } });
    };`);
  const sceneId = 'abcdef0123456789abcdef01';
  const requestId = '6f1c1f9e-1d0b-4c39-9a0e-0d2b7b1b6c11';
  const result = execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url)), 'scene-message', '--scene-id', sceneId,
    '--text', 'Add a rug.', '--request-id', requestId, '--confirm-spend', '--regenerate-object', 'chair-2'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, PALATIAL_API_KEY: 'fixture-key',
      PALATIAL_API_URL: 'https://api.example.test/api/v1/external/', TEST_OBSERVATION: observedPath } });
  assert.equal(JSON.parse(result).message.action, 'continued');
  assert.deepEqual(JSON.parse(await readFile(observedPath, 'utf8')), {
    url: `https://api.example.test/api/v1/external/scene-generations/${sceneId}/messages`, method: 'POST',
    body: { request_id: requestId, text: 'Add a rug.', confirm_spend: true, regenerate_objects: ['chair-2'] } });
});

test('CLI scene-message reports a refusal with its code, next_message and request_id', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-cli-refusal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mockPath = path.join(dir, 'fetch.mjs');
  const nextMessage = { action: 'continue', requires_confirm_spend: true, accepts_text: true, requires_text: true, accepts_regenerate_objects: true,
    regenerable_objects: [], expected_head: null, question: null, reason: null, price_basis: 'new_work_actual_cost' };
  await writeFile(mockPath, `globalThis.fetch = async () => Response.json({ statusCode: 409, code: 'confirm_spend_required',
    message: 'Continuing a scene that ended is new paid work.', next_message: ${JSON.stringify(nextMessage)} }, { status: 409 });`);
  const requestId = '6f1c1f9e-1d0b-4c39-9a0e-0d2b7b1b6c11';
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url)), 'scene-message', '--scene-id', 'abcdef0123456789abcdef01',
    '--text', 'Add a rug.', '--request-id', requestId],
    { encoding: 'utf8', env: { PATH: process.env.PATH, PALATIAL_API_KEY: 'fixture-key', PALATIAL_API_URL: 'https://api.example.test/api/v1/external/' } });
  assert.equal(result.status, 1);
  const error = JSON.parse(result.stderr);
  assert.equal(error.code, 'confirm_spend_required');
  assert.deepEqual(error.next_message, nextMessage);
  assert.equal(error.request_id, requestId);
});

test('CLI viewer mode downloads scene.glb via /viewer-download and draft-views downloads latest_draft PNGs', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-cli-viewer-drafts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const observedPath = path.join(dir, 'observed.txt');
  const mockPath = path.join(dir, 'fetch.mjs');
  const glb = Buffer.from('676c5446020000001000000000000000', 'hex');
  const glbVersion = `sha256:${createHash('sha256').update(glb).digest('hex')}`;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pngVersion = `sha256:${createHash('sha256').update(png).digest('hex')}`;
  const pubVersion = `sha256:${createHash('sha256').update('pub-cli-1').digest('hex')}`;
  const sceneId = 'abcdef0123456789abcdef01';
  await writeFile(mockPath, `import { appendFile } from 'node:fs/promises';
    globalThis.fetch = async url => {
      const parsed = new URL(url);
      await appendFile(process.env.TEST_OBSERVATION, String(parsed) + '\\n');
      if (parsed.pathname.endsWith('/viewer-download')) {
        return new Response(Buffer.from(${JSON.stringify(glb.toString('hex'))}, 'hex'), {
          headers: { 'content-type': 'model/gltf-binary', etag: ${JSON.stringify(`"${glbVersion}"`)}, 'content-length': '${glb.length}' }
        });
      }
      if (parsed.pathname.endsWith('/draft-views/file')) {
        return new Response(Buffer.from(${JSON.stringify(png.toString('hex'))}, 'hex'), {
          headers: { 'content-type': 'image/png', etag: ${JSON.stringify(`"${pngVersion}"`)}, 'content-length': '${png.length}' }
        });
      }
      return new Response(JSON.stringify({
        scene_id: ${JSON.stringify(sceneId)},
        status: 'delivered',
        phase: 'delivered',
        progress: 100,
        step: 'delivery',
        created_at: '2026-12-07T10:00:00.000Z',
        updated_at: '2026-12-07T11:46:00.000Z',
        completed_at: '2026-12-07T11:46:00.000Z',
        viewer_download: { version: ${JSON.stringify(glbVersion)}, size: ${glb.length}, media_type: 'model/gltf-binary' },
        latest_draft: {
          version: ${JSON.stringify(pubVersion)},
          observed_at: '2026-12-07T11:45:44.000Z',
          views: [{ id: 'overview', name: 'Overview', image: { version: ${JSON.stringify(pngVersion)}, size: ${png.length}, media_type: 'image/png' } }]
        }
      }), { headers: { 'content-type': 'application/json' } });
    };`);
  const env = { PATH: process.env.PATH, PALATIAL_API_KEY: 'fixture-key', PALATIAL_API_URL: 'https://api.example.test/api/v1/external/', TEST_OBSERVATION: observedPath };
  const cliPath = fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url));

  const viewerOut = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    cliPath, 'scene-download', '--scene-id', sceneId, '--output-dir', path.join(dir, 'viewer'), '--viewer'], { encoding: 'utf8', env }));
  assert.equal(viewerOut.package_kind, 'viewer');
  assert.equal(viewerOut.media_type, 'model/gltf-binary');
  assert.equal(viewerOut.version, glbVersion);
  assert.ok(viewerOut.file.endsWith('.glb'));

  const draftOut = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    cliPath, 'scene-download', '--scene-id', sceneId, '--output-dir', path.join(dir, 'drafts'), '--draft-views'], { encoding: 'utf8', env }));
  assert.equal(draftOut.package_kind, 'draft_views');
  assert.equal(draftOut.version, pubVersion);
  assert.equal(draftOut.count, 1);
  assert.ok(draftOut.views[0].file.endsWith('.png'));

  const draftAliasOut = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    cliPath, 'scene-draft-views', '--scene-id', sceneId, '--output-dir', path.join(dir, 'drafts')], { encoding: 'utf8', env }));
  assert.equal(draftAliasOut.cached, true);
  assert.equal(draftAliasOut.count, 1);

  const getOut = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    cliPath, 'scene-get', '--scene-id', sceneId], { encoding: 'utf8', env }));
  assert.equal(getOut.progress, 100);
  assert.equal(getOut.step, 'delivery');
  assert.equal(getOut.created_at, '2026-12-07T10:00:00.000Z');
  assert.equal(getOut.completed_at, '2026-12-07T11:46:00.000Z');

  // Conflicting flags are rejected cleanly without network calls.
  const conflict = spawnSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    cliPath, 'scene-download', '--scene-id', sceneId, '--output-dir', path.join(dir, 'bad'), '--checkpoint', '--viewer'], { encoding: 'utf8', env });
  assert.equal(conflict.status, 1);
  assert.match(JSON.parse(conflict.stderr).error, /at most one/);
});

test('CLI scene-create accepts 202 Accepted preparing responses cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-cli-start-202-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requestPath = path.join(dir, 'scene.json');
  const mockPath = path.join(dir, 'fetch.mjs');
  const sceneId = 'abcdef0123456789abcdef01';
  await writeFile(requestPath, JSON.stringify({
    workspace: '0123456789abcdef01234567',
    request_id: '43292215-7330-489c-83b5-324c3b337e9a',
    description: 'Reconstruct this lab.',
    confirm_spend: true
  }));
  await writeFile(mockPath, `globalThis.fetch = async () => new Response(JSON.stringify({
    scene_id: ${JSON.stringify(sceneId)},
    status: 'preparing',
    phase: 'preparing',
    progress: 0,
    step: null,
    created_at: '2026-12-07T10:00:00.000Z',
    updated_at: '2026-12-07T10:00:00.000Z',
    completed_at: null,
    uploads: []
  }), { status: 202, headers: { 'content-type': 'application/json' } });`);
  const result = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(mockPath).href,
    fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url)), 'scene-create', '--request', requestPath],
    { encoding: 'utf8', env: { PATH: process.env.PATH, PALATIAL_API_KEY: 'fixture-key', PALATIAL_API_URL: 'https://api.example.test/api/v1/external/' } }));
  assert.equal(result.scene_id, sceneId);
  assert.equal(result.status, 'preparing');
  assert.equal(result.progress, 0);
  assert.equal(result.completed_at, null);
});

test('doctor checks only workspace access and distinguishes missing, invalid and valid keys', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-doctor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mock = path.join(dir, 'fetch.mjs');
  const log = path.join(dir, 'requests.txt');
  await writeFile(mock, `import { appendFile } from 'node:fs/promises';
    globalThis.fetch = async (url, init) => {
      await appendFile(process.env.TEST_OBSERVATION, init.method + ' ' + url.pathname + '\\n');
      if (process.env.PALATIAL_API_KEY === 'invalid-fixture-key') {
        return Response.json({ code: 'API_KEY_INVALID', message: 'Invalid api key' }, { status: 403 });
      }
      return Response.json([{ name: 'private-workspace' }]);
    };`);
  const cli = fileURLToPath(new URL('../bin/palatial-agent.js', import.meta.url));
  const run = key => spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, cli, 'doctor'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, TEST_OBSERVATION: log,
      PALATIAL_API_KEY: key, PALATIAL_API_URL: 'https://api.example.test/api/v1/external/',
      PALATIAL_DOCS_CHECK: '0', PALATIAL_UPDATE_CHECK: '0' }
  });
  const missing = run('');
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stderr).error, /palatial-agent login/);
  await assert.rejects(readFile(log), { code: 'ENOENT' });
  const invalid = run('invalid-fixture-key');
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stderr).code, 'API_KEY_INVALID');
  assert.match(invalid.stderr, /palatial-agent login/);
  assert.doesNotMatch(invalid.stderr, /credits|invalid-fixture-key/);
  const valid = run('valid-fixture-key');
  assert.equal(valid.status, 0, valid.stderr);
  const result = JSON.parse(valid.stdout);
  assert.equal(result.authenticated, true);
  assert.equal(result.creation_authorization, 'not_verified');
  assert.doesNotMatch(valid.stdout, /private-workspace|valid-fixture-key/);
  assert.equal(await readFile(log, 'utf8'), 'GET /api/v1/external/workspaces\n'.repeat(2));
});
