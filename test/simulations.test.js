import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PalatialClient } from '../src/client.js';

const space = 'a'.repeat(24), sceneId = 'b'.repeat(24), version = `sha256:${'c'.repeat(64)}`;
const requestId = '6f1c1f9e-1d0b-4c39-9a0e-0d2b7b1b6c11';
const episode = 'RPL+38ccaeb7+2023';
const sha = value => createHash('sha256').update(value).digest('hex');

/** The simulation routes of the public API and its storage, in memory. */
function service({ partSize = 4, dropParts = 0, asleep = 0, holdPut } = {}) {
  const state = { calls: [], puts: [], uploads: new Map(), task: null, digest: 0, zip: Buffer.from('PK results'), drops: dropParts, asleep };
  const plan = () => { state.task.revision += 1; state.task.plan_digest = `sha256:${String(++state.digest).padStart(64, '0')}`; };
  const refuse = (status, code, extra = {}) => Response.json({ statusCode: status, code, message: 'Refused.', retryable: status === 503, ...extra }, { status });
  state.fetch = async (url, init = {}) => {
    const { hostname, pathname, search } = new URL(url), method = init.method ?? 'GET';
    if (hostname === 'storage.example.com') {
      assert.equal(init.headers['x-api-key'], undefined);
      if (holdPut) await holdPut;
      if (state.drops > 0) { state.drops--; throw new Error('connection reset'); }
      const [, id, number] = pathname.split('/');
      state.puts.push(`${id}:${number}`);
      state.uploads.get(id).parts.set(Number(number), Buffer.from(init.body));
      return new Response(null, { headers: { etag: `"etag-${number}"` } });
    }
    const route = pathname.replace('/api/v1/external/', ''), body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, route: route + search, body });
    if (route === 'workspaces') return Response.json([{ id: space, name: 'Robotics' }]);
    const tail = route.replace(`workspaces/${space}/`, '');
    if (tail === 'simulation-scenes') return Response.json({ available: true, starting: false, robots: [], limits: {}, scenes: [
      { scene_id: sceneId, version, label: 'Kitchen', current: true, selectable: true, unusable_reason: null },
      { scene_id: 'd'.repeat(24), version, label: 'Office', current: true, selectable: false, unusable_reason: { code: 'scene_time_map_missing', message: 'Not built from a robot recording.' } }
    ] });
    if (tail === 'simulation-tasks' && method === 'GET') return Response.json({ tasks: [], next_cursor: null });
    if (tail === 'simulation-tasks') {
      if (state.asleep > 0) { state.asleep--; return refuse(503, 'SIMULATION_PLAN_UNAVAILABLE'); }
      state.task ??= { task_id: 'sim-api-1234', status: 'draft', revision: 1, started: false, plan_digest: null, inputs: { scene: null, recording: null, calibration: null, robot: null, goal: null, replays: 10, time_limit_seconds: null, spend_cap_usd: 25 } };
      return Response.json(state.task);
    }
    if (tail === 'simulation-tasks/sim-api-1234' && method === 'PATCH') {
      assert.equal(body.expected_revision, state.task.revision);
      const { expected_revision, recording, ...rest } = body;
      Object.assign(state.task.inputs, rest);
      if (recording) state.task.inputs.recording = { format: recording.format, files: recording.files.map(file => ({ ...file, sha256: state.uploads.get(file.upload_id).sha256 })) };
      plan();
      return Response.json(state.task);
    }
    if (tail === 'simulation-tasks/sim-api-1234/uploads') {
      const id = sha(body.request_id).slice(0, 32);
      const upload = state.uploads.get(id) ?? { ...body, parts: new Map(), state: 'pending' };
      state.uploads.set(id, upload);
      return Response.json({ upload_id: id, state: upload.state, part_size_bytes: partSize, part_count: Math.ceil(body.bytes / partSize), completed_parts: [...upload.parts.keys()].map(part_number => ({ part_number, etag: `"etag-${part_number}"` })) });
    }
    const [, id, action] = tail.match(/uploads\/([a-f0-9]{32})\/(.+)$/) ?? [];
    if (action === 'sign-parts') return Response.json({ parts: body.part_numbers.map(part_number => ({ part_number, method: 'PUT', url: `https://storage.example.com/${id}/${part_number}` })) });
    if (action === 'complete') {
      const upload = state.uploads.get(id), bytes = Buffer.concat([...upload.parts].sort(([a], [b]) => a - b).map(([, part]) => part));
      assert.equal(sha(bytes), body.sha256);
      upload.sha256 = body.sha256;
      if (upload.state === 'pending' && partSize === 4) { upload.state = 'completing'; return Response.json({ upload_id: id, state: 'completing' }); }
      upload.state = 'completed';
      return Response.json({ upload_id: id, state: 'completed' });
    }
    if (tail.endsWith('/start') && state.gateway > 0) { state.gateway--; return new Response('upstream unavailable', { status: 503 }); }
    if (tail.endsWith('/start')) return state.busy ? refuse(409, 'SIMULATION_WORKSPACE_BUSY', { active_task_id: 'sim-other-1' }) : Response.json({ ...state.task, started: true, status: 'running' });
    if (tail.endsWith('/stop')) return Response.json({ ...state.task, status: 'cancelled' });
    if (tail.endsWith('/results')) return Response.json({ task_id: 'sim-api-1234', summary: { replays: 1, finished: 1 }, replays: [{ index: 1, run: 'finished', tracking: 'failed', goal: 'no_goal' }], package: { filename: 'x.zip', bytes: state.zip.length, sha256: sha(state.zip) } });
    if (tail.endsWith('/results/package')) return new Response(state.corrupt ? Buffer.from('PK resultz') : state.zip, { headers: { 'content-type': 'application/zip', etag: `"${sha(state.zip)}"` } });
    throw new Error(`Unexpected ${method} ${route}`);
  };
  state.client = new PalatialClient({ apiKey: 'fixture-key', baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/', fetchImpl: state.fetch, sleep: async () => {} });
  state.sent = method => state.calls.filter(call => call.method === method);
  return state;
}

async function folder(t, files = { 'trajectory.h5': 'trajectory', [`metadata_${episode}.json`]: '{}', 'recordings/MP4/1-stereo.mp4': 'video-one', 'recordings/MP4/1.mp4': 'video-two', 'recordings/SVO/1.svo': 'raw', 'calib.json': '{}', '.DS_Store': 'x' }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'palatial-simulation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await writeFile(path.join(directory, name), content);
  }
  return directory;
}
const input = recording_path => ({ request_id: requestId, recording_path, scene_id: sceneId, scene_version: version, replays: 2 });

test('uploads only the DROID files the simulation uses and saves them with their original paths', async t => {
  const api = service();
  const task = await api.client.createSimulation(input(await folder(t)));
  assert.equal(task.revision, 2);
  const [patch] = api.sent('PATCH');
  assert.deepEqual(patch.body.recording.files.map(file => file.path), ['trajectory.h5', `metadata_${episode}.json`, 'recordings/MP4/1-stereo.mp4', 'recordings/MP4/1.mp4']);
  assert.deepEqual([...api.uploads.values()].map(upload => upload.filename).sort(), ['1-stereo.mp4', '1.mp4', 'metadata_RPL_38ccaeb7_2023.json', 'trajectory.h5']);
  assert.deepEqual(patch.body.scene, { scene_id: sceneId, version });
  assert.equal(patch.body.replays, 2);
  assert.equal(api.calls.some(call => call.route.endsWith('/start')), false);
});

test('an unchanged repeat sends no bytes and keeps the approved plan; a change plans again without uploading', async t => {
  const api = service(), recording = await folder(t);
  const first = structuredClone(await api.client.createSimulation(input(recording)));
  const puts = api.puts.length;
  assert.equal((await api.client.createSimulation(input(recording))).plan_digest, first.plan_digest);
  assert.equal(api.sent('PATCH').length, 1);
  const changed = await api.client.createSimulation({ request_id: requestId, spend_cap_usd: 5 });
  assert.notEqual(changed.plan_digest, first.plan_digest);
  assert.deepEqual(api.sent('PATCH')[1].body, { expected_revision: 2, spend_cap_usd: 5 });
  assert.equal(api.puts.length, puts);
});

test('a dropped part is sent again, and a failed upload resumes from its finished parts', async t => {
  const recording = await folder(t);
  await service({ dropParts: 1 }).client.createSimulation(input(recording));
  const api = service();
  const real = api.client.fetch;
  let broken = true;
  api.client.fetch = async (url, init) => { if (broken && String(url).endsWith('/3')) throw new Error('offline'); return real(url, init); };
  await assert.rejects(api.client.createSimulation(input(recording)), /Call again with the same request_id/);
  broken = false;
  await api.client.createSimulation(input(recording));
  assert.equal(new Set(api.puts).size, api.puts.length);
});

test('a long upload answers before the host limit, goes on in the background, and the next call returns the plan', async t => {
  let release;
  const api = service({ holdPut: new Promise(resolve => { release = resolve; }) }), recording = await folder(t);
  const waiting = await api.client.createSimulation(input(recording), { waitMs: 50 });
  assert.equal(waiting.next_action, 'call_again');
  assert.equal(waiting.status, 'uploading');
  assert.ok(waiting.total_bytes > 0);
  await assert.rejects(api.client.createSimulation({ ...input(recording), replays: 3 }, { waitMs: 50 }), /still uploading with other inputs/);
  release();
  assert.equal((await api.client.createSimulation(input(recording), { waitMs: 5000 })).revision, 2);
  assert.equal(new Set(api.puts).size, api.puts.length);
});

test('waits for a sleeping simulation service and does not prepare a simulation that already started', async t => {
  const api = service({ asleep: 2 }), recording = await folder(t);
  await api.client.createSimulation(input(recording));
  Object.assign(api.task, { started: true, status: 'running' });
  const calls = api.calls.length;
  assert.equal((await api.client.createSimulation({ ...input(recording), replays: 7 })).status, 'running');
  assert.deepEqual(api.calls.slice(calls).map(call => call.method), ['GET', 'POST']);
});

test('refuses an incomplete recording before creating anything', async t => {
  const api = service();
  await assert.rejects(api.client.createSimulation(input(await folder(t, { 'trajectory.h5': 'x' }))), /exactly one metadata/);
  await assert.rejects(api.client.createSimulation({ request_id: requestId, scene_id: sceneId }), /scene_id and scene_version together/);
  assert.equal(api.sent('POST').length, 0);
});

test('lists usable scenes and says why the others cannot be used', async () => {
  const listed = await service().client.getSimulation({});
  assert.deepEqual(listed.scenes.map(scene => scene.label), ['Kitchen']);
  assert.deepEqual(listed.unusable_scenes, [{ scene_id: 'd'.repeat(24), label: 'Office', reason: 'Not built from a robot recording.' }]);
});

test('start needs the explicit yes and the exact plan, and a busy workspace names the running simulation', async t => {
  const api = service();
  const plan = await api.client.createSimulation(input(await folder(t)));
  const approval = { task_id: plan.task_id, expected_revision: plan.revision, plan_digest: plan.plan_digest };
  await assert.rejects(api.client.startSimulation(approval), /confirm_spend/);
  assert.equal(api.calls.some(call => call.route.endsWith('/start')), false);
  assert.equal((await api.client.startSimulation({ ...approval, confirm_spend: true })).started, true);
  api.gateway = 2;
  assert.equal((await api.client.startSimulation({ ...approval, confirm_spend: true })).started, true);
  api.gateway = 3;
  await assert.rejects(api.client.startSimulation({ ...approval, confirm_spend: true }), /HTTP 503/);
  api.busy = true;
  await assert.rejects(api.client.startSimulation({ ...approval, confirm_spend: true }), error => error.toJSON().code === 'SIMULATION_WORKSPACE_BUSY' && error.toJSON().active_task_id === 'sim-other-1');
});

test('download verifies the ZIP, reuses an identical file and keeps nothing that failed its checksum', async t => {
  const api = service(), output_dir = path.join(await folder(t), 'results');
  const saved = await api.client.downloadSimulation({ task_id: 'sim-api-1234', output_dir });
  assert.deepEqual(await readFile(saved.file), api.zip);
  assert.equal(saved.replays[0].tracking, 'failed');
  assert.equal((await api.client.downloadSimulation({ task_id: 'sim-api-1234', output_dir })).cached, true);
  await writeFile(saved.file, 'mine');
  await assert.rejects(api.client.downloadSimulation({ task_id: 'sim-api-1234', output_dir }), /already exists/);
  await rm(saved.file);
  api.corrupt = true;
  await assert.rejects(api.client.downloadSimulation({ task_id: 'sim-api-1234', output_dir }), /checksum/);
  await assert.rejects(readFile(saved.file), { code: 'ENOENT' });
});
