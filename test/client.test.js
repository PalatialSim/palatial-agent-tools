import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PalatialClient, validateCreate, createSchema, generationRoute, createOptionsForRoute, PUBLIC_GENERATION_ROUTES } from '../src/client.js';
import { credentialPath, getApiKey, saveApiKey, deleteApiKey } from '../src/auth.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const secret = 'unit-test-key-never-log';
const basic = { source: 'text', name: 'Test bin', description: 'Rigid storage bin' };
async function fixture(t, fetchImpl, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, client: new PalatialClient({ apiKey: secret, fetchImpl, receiptDir: path.join(dir, 'requests'), ...options }) };
}

test('text creation uses the documented endpoint, records the asset ID, and never polls by recreating', async t => {
  const calls = [];
  const { client } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), init });
    return init.method === 'POST' ? json({ id: 'asset-1', status: { status: 'SUBMITTED' } }, 201) : json({ status: 'READY' });
  });
  const result = await client.create(basic);
  assert.equal(result.asset_id, 'asset-1');
  assert.deepEqual(JSON.parse(calls[0].init.body).engine, ['isaac_sim']);
  assert.match(calls[0].url, /assets\/create\/texttosim$/);
  assert.equal(JSON.parse(await readFile(result.receipt_file)).asset_id, 'asset-1');
  assert.equal((await client.getAsset(result.asset_id)).status, 'READY');
  assert.equal(calls.filter(c => c.init.method === 'POST').length, 1);
});

test('creation forwards documented shape and pipeline options', async t => {
  let body;
  const { client } = await fixture(t, async (_url, init) => { body = JSON.parse(init.body); return json({ id: 'asset-options' }, 201); });
  await client.create({ ...basic, shape_model: 'parametric', mesh_quality: 'high', collision_quality: 'sdf', optimize_textures: false, texture_max_resolution: 2048 });
  assert.equal(body.shape_model, 'parametric');
  assert.equal(body.mesh_quality, 'high');
  assert.equal(body.collision_quality, 'sdf');
  assert.equal(body.optimize_textures, false);
  assert.equal(body.texture_max_resolution, 2048);
});

test('parametric effort supports Low and Mad Max for text and image creates', async t => {
  const bodies = [];
  const { dir, client } = await fixture(t, async (_url, init) => { bodies.push(init.body); return json({ id: 'effort-asset' }, 201); });
  assert.throws(() => validateCreate({ ...basic, shape_model: 'parametric', effort: 'medium' }), /Invalid option|mad_max/);
  await client.create({ ...basic, shape_model: 'parametric', effort: 'mad_max' });
  assert.equal(JSON.parse(bodies[0]).effort, 'mad_max');
  const image = path.join(dir, 'photo.jpg');
  await writeFile(image, 'photo fixture');
  await client.create({ ...basic, source: 'image', image_path: image, shape_model: 'parametric', effort: 'mad_max' });
  assert.equal(bodies[1].get('effort'), 'mad_max');
  await client.create({ ...basic, source: 'image', image_path: image, shape_model: 'parametric', reconstruct: false });
  assert.equal(bodies[2].get('reconstruct'), 'false');
  for (const input of [
    { ...basic, shape_model: 'diffusion', effort: 'low' },
    { ...basic, source: 'cad', mesh_path: '/part.usd', effort: 'mad_max' },
    { ...basic, reconstruct: true },
    { ...basic, source: 'image', image_path: image, shape_model: 'parametric', effort: 'mad_max', reconstruct: false }
  ]) assert.throws(() => validateCreate(input));
  assert.equal(bodies.length, 3);
});

test('configured API origin follows the created asset into its durable receipt', async t => {
  const { client } = await fixture(t, async () => json({ id: 'dev-asset' }, 201), {
    baseUrl: 'https://dashboard.dev.palatial.cloud/api/v1/external/',
  });
  const created = await client.create(basic);
  assert.equal(created.dashboard_url, 'https://dashboard.dev.palatial.cloud');
  const receipt = JSON.parse(await readFile(created.receipt_file));
  assert.equal(receipt.api_origin, 'https://dashboard.dev.palatial.cloud');
  assert.equal(receipt.dashboard_url, created.dashboard_url);
});

test('workspace enumeration establishes connectivity but does not assert create authorization', async t => {
  const { client } = await fixture(t, async () => json({ data: [{ id: 'workspace-1' }] }));
  const result = await client.doctor();
  assert.equal(result.authenticated, true);
  assert.equal(result.creation_authorization, 'not_verified');
});

test('status polling preserves processing and export phases without inferring completion', async t => {
  const record = { status: 'PROCESSING_IMPORT', progress: 84,
    processingSummary: { runId: 'run-1', executionId: 'exec-2', executor: 'hosted', currentStageKey: 'export', runStatus: 'running' },
    export: { status: 'PROCESSING' } };
  const { client } = await fixture(t, async () => json(record));
  const result = await client.getAsset('asset-1');
  assert.equal(result.status, 'PROCESSING_IMPORT');
  assert.deepEqual(result.details, record);
  assert.doesNotMatch(JSON.stringify(result), /"[^"]*queue[^"]*"\s*:/i);
});

test('READY retains per-media availability without promising all downloads', async t => {
  const media = {
    mesh: { state: 'unavailable', code: 'MEDIA_NOT_SUPPORTED', retryable: false },
    texture: { state: 'missing', code: 'MEDIA_ARTIFACT_MISSING', retryable: false },
    export: { state: 'available', retryable: false, href: '/api/v1/external/assets/asset-1/media/export' },
  };
  const { client } = await fixture(t, async () => json({ status: 'READY', media }));
  const result = await client.getAsset('asset-1');
  assert.deepEqual(result.details.media, media);
  assert.match(result.ready_means, /READY does not promise every representation/);
});

test('asset reads surface the public generation route and how to request it again', async t => {
  const madMax = { status: { status: 'READY' }, generationAgent: 'mad_max', parameters: { shape_model: 'parametric', madMaxBuild: { status: 'complete' } } };
  const { client } = await fixture(t, async () => json(madMax));
  const result = await client.getAsset('asset-1');
  assert.equal(result.generation_route, 'mad_max');
  assert.match(result.generation_route_means, /shape_model=parametric with effort=mad_max/);
  assert.match(result.generation_route_means, /not a shape_model value/);
  assert.deepEqual(result.details, madMax);

  const { client: diffusionClient } = await fixture(t, async () => json({ status: { status: 'READY' }, generationAgent: 'diffusion' }));
  const diffusion = await diffusionClient.getAsset('asset-2');
  assert.equal(diffusion.generation_route, 'diffusion');

  const { client: legacyClient } = await fixture(t, async () => json({ status: { status: 'READY' } }));
  const legacy = await legacyClient.getAsset('asset-3');
  assert.equal('generation_route' in legacy, false, 'records without the field are reported unchanged');

  assert.equal(generationRoute({ generationAgent: 'not-a-route' }), null, 'unknown labels are not surfaced as routes');
  assert.deepEqual(PUBLIC_GENERATION_ROUTES, ['diffusion', 'parametric', 'mad_max']);
  assert.deepEqual(createOptionsForRoute('mad_max'), { shape_model: 'parametric', effort: 'mad_max' });
  assert.deepEqual(createOptionsForRoute('parametric'), { shape_model: 'parametric' });
  assert.deepEqual(createOptionsForRoute('diffusion'), { shape_model: 'diffusion' });
  assert.deepEqual(createOptionsForRoute(null), {});
});

test('a route label copied into shape_model is refused before any request', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ id: 'never' }); });
  await assert.rejects(client.create({ ...basic, shape_model: 'mad_max' }), /shape_model=parametric with effort=mad_max/);
  assert.throws(() => validateCreate({ ...basic, shape_model: 'MAD_MAX' }), /not a shape_model/);
  assert.equal(calls, 0, 'nothing was submitted');
  assert.doesNotThrow(() => validateCreate({ ...basic, shape_model: 'parametric', effort: 'mad_max' }));
});

test('multiview and CAD use actual multipart files and repeated engine fields', async t => {
  const captured = [];
  const { dir, client } = await fixture(t, async (url, init) => { captured.push({ url: String(url), body: init.body }); return json({ id: 'asset-files' }, 201); });
  const image = path.join(dir, 'front.jpg');
  const mesh = path.join(dir, 'part.step');
  const datasheet = path.join(dir, 'spec.pdf');
  await writeFile(image, 'image fixture'); await writeFile(mesh, 'STEP fixture'); await writeFile(datasheet, '%PDF fixture');
  await client.create({ ...basic, source: 'image', views: { front: image, back: image }, engine: ['isaac_sim', 'mujoco'] });
  assert.equal(captured[0].body.get('front').name, 'front.jpg');
  assert.equal(captured[0].body.get('file'), null);
  assert.deepEqual(captured[0].body.getAll('engine'), ['isaac_sim', 'mujoco']);
  await client.create({ ...basic, source: 'cad', mesh_path: mesh, image_path: image, datasheet_path: datasheet, up_direction: 'z' });
  assert.match(captured[1].url, /cadtosim$/);
  assert.equal(await captured[1].body.get('mesh').text(), 'STEP fixture');
  assert.equal(captured[1].body.get('image').type, 'image/jpeg');
  assert.equal(captured[1].body.get('datasheet').type, 'application/pdf');
  assert.equal(captured[1].body.get('up_direction'), 'z');
  assert.equal(captured[1].body.get('units'), null);
});

test('WebP references keep their MIME type for single, multiview, parametric, and CAD creates', async t => {
  const bodies = [];
  const { dir, client } = await fixture(t, async (_url, init) => {
    bodies.push(init.body);
    return json({ id: 'webp-asset' }, 201);
  });
  const image = path.join(dir, 'reference.webp');
  const mesh = path.join(dir, 'part.step');
  await writeFile(image, 'webp fixture');
  await writeFile(mesh, 'STEP fixture');

  await client.create({ ...basic, source: 'image', image_path: image });
  await client.create({ ...basic, source: 'image', views: { front: image, back: image } });
  await client.create({ ...basic, source: 'image', image_paths: [image, image], shape_model: 'parametric' });
  await client.create({ ...basic, source: 'cad', mesh_path: mesh, image_path: image, up_direction: 'z' });

  assert.equal(bodies[0].get('file').type, 'image/webp');
  assert.equal(bodies[1].get('front').type, 'image/webp');
  assert.equal(bodies[1].get('back').type, 'image/webp');
  assert.deepEqual(bodies[2].getAll('file').map(file => file.type), ['image/webp', 'image/webp']);
  assert.equal(bodies[3].get('image').type, 'image/webp');
});

test('CAD with no reference image uploads only the mesh and preserves scale choices', async t => {
  const captured = [];
  const { dir, client } = await fixture(t, async (_url, init) => { captured.push(init.body); return json({ id: 'bare-cad' }, 201); });
  const mesh = path.join(dir, 'part.obj');
  await writeFile(mesh, 'mesh fixture');
  await client.create({ ...basic, source: 'cad', mesh_path: mesh, meters_per_unit: 0.002, up_direction: 'z', keep_existing_shape: true });
  assert.equal(captured[0].get('image'), null);
  assert.equal(captured[0].get('meters_per_unit'), '0.002');
  assert.equal(captured[0].get('keep_existing_shape'), 'true');
  assert.throws(() => validateCreate({ ...basic, source: 'cad', mesh_path: mesh, meters_per_unit: 0.002, up_direction: 'z', apply_textures: true }), /requires a CAD reference/);
  assert.equal(captured.length, 1);
});

test('CAD GLB appearance intent and optional reference reach the server inspection path', async t => {
  let body;
  const { dir, client } = await fixture(t, async (_url, init) => { body = init.body; return json({ id: 'glb-cad' }, 201); });
  const mesh = path.join(dir, 'part.glb');
  const image = path.join(dir, 'reference.jpg');
  await writeFile(mesh, 'embedded-texture fixture');
  await writeFile(image, 'photo fixture');
  await client.create({ ...basic, source: 'cad', mesh_path: mesh, image_path: image, units: 'm', up_direction: 'y', keep_existing_textures: true });
  assert.equal(body.get('mesh').name, 'part.glb');
  assert.equal(body.get('image').name, 'reference.jpg');
  assert.equal(body.get('keep_existing_textures'), 'true');
});

test('auto uses diffusion multiview inputs while parametric accepts fifty files', async t => {
  const { dir, client } = await fixture(t, async () => json({ id: 'asset-routing' }, 201));
  const views = {};
  for (const view of ['front', 'left', 'back', 'right']) {
    const file = path.join(dir, `${view}.jpg`);
    await writeFile(file, 'image fixture');
    views[view] = file;
  }
  const automatic = await client.create({ ...basic, source: 'image', shape_model: 'auto', views });
  assert.equal(automatic.asset_id, 'asset-routing');
  const imagePaths = [];
  for (let index = 0; index < 50; index += 1) {
    const file = path.join(dir, `parametric-${index}.jpg`);
    await writeFile(file, 'image fixture');
    imagePaths.push(file);
  }
  const created = await client.create({ ...basic, source: 'image', shape_model: 'parametric', image_paths: imagePaths });
  assert.equal(created.asset_id, 'asset-routing');
});

test('invalid input is rejected before any remote write', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({}); });
  const inputs = [
    { ...basic, source: 'image' },
    { ...basic, source: 'image', views: { front: '/missing.jpg' } },
    { ...basic, image_path: '/missing.jpg' },
    { ...basic, apply_textures: true },
    { ...basic, source: 'cad', mesh_path: '/missing.step' },
    { ...basic, decimation_mode: 'strict' },
    { ...basic, decimation_mode: 'strict', decimation_target_faces: 200, decimation_target_ratio: 0.4 }
  ];
  for (const input of inputs) await assert.rejects(client.create(input));
  assert.equal(calls, 0);
});

test('source-specific fields and CAD source frames are validated before upload', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ id: 'unexpected' }, 201); });
  const cad = { ...basic, source: 'cad', mesh_path: '/missing.step', image_path: '/missing.png' };
  const rejected = [
    { ...basic, source: 'image', image_path: '/missing.png', apply_textures: false },
    { ...cad, image_paths: ['/a.png', '/b.png'], up_direction: 'z' },
    cad,
    { ...cad, units: 'mm', up_direction: 'z' },
    { ...cad, mesh_path: '/missing.obj', up_direction: 'z' },
    { ...cad, mesh_path: '/missing.obj', units: 'mm' },
    { ...cad, mesh_path: '/missing.usd', units: 'm' },
    { ...cad, mesh_path: '/missing.jt', up_direction: 'z' }
  ];
  for (const input of rejected) await assert.rejects(client.create(input));
  assert.equal(calls, 0);
  assert.doesNotThrow(() => validateCreate({ ...cad, mesh_path: '/part.obj', units: 'mm', up_direction: 'z' }));
  assert.doesNotThrow(() => validateCreate({ ...cad, up_direction: 'z' }));
  assert.doesNotThrow(() => validateCreate({ ...cad, mesh_path: '/part.usd' }));
});

test('body type and its solver are accepted together and refused when they contradict', () => {
  const soft = { ...basic, engine: ['newton'], body_type: 'soft_bodies', newton_solver: 'vbd' };
  assert.doesNotThrow(() => validateCreate(soft));
  assert.doesNotThrow(() => validateCreate({ ...basic, body_type: 'mixed_bodies' }));
  assert.doesNotThrow(() => validateCreate({ ...basic, newton_solver: 'mujoco' }));
  // The API swaps a solver the body type cannot use instead of reporting it, so
  // an agent that asked for one and got another would never find out.
  assert.throws(() => validateCreate({ ...soft, newton_solver: 'mujoco' }), /only newton_solver=vbd/);
  assert.throws(() => validateCreate({ ...basic, body_type: 'rigid_bodies', newton_solver: 'vbd' }), /soft-body solver/);
  assert.throws(() => validateCreate({ ...basic, body_type: 'squishy' }));
});

test('mesh and material switches reach every source', () => {
  for (const field of ['repair_mesh', 'replace_glass', 'auto_scale']) {
    assert.doesNotThrow(() => validateCreate({ ...basic, [field]: true }));
    assert.doesNotThrow(() => validateCreate({ ...basic, [field]: false }));
    assert.throws(() => validateCreate({ ...basic, [field]: 'yes' }));
  }
});

test('CAD reuse flags are CAD-only and refuse the combinations that contradict them', () => {
  const cad = { source: 'cad', name: 'Test part', description: 'A part', mesh_path: '/part.usd', image_path: '/ref.png' };
  for (const field of ['regenerate_parts', 'keep_existing_textures', 'keep_existing_shape', 'physics_validation_only']) {
    assert.doesNotThrow(() => validateCreate({ ...cad, [field]: true }));
    assert.throws(() => validateCreate({ ...basic, [field]: true }), /only for CAD input/);
  }
  assert.throws(() => validateCreate({ ...cad, keep_existing_shape: true, regenerate_parts: true }), /opposite things/);
  assert.throws(() => validateCreate({ ...cad, physics_validation_only: true, regenerate_parts: true }), /regenerate_parts=true/);
  assert.throws(() => validateCreate({ ...cad, keep_existing_textures: true, apply_textures: true }), /apply_textures=true/);
  assert.throws(() => validateCreate({ ...cad, physics_validation_only: true, apply_textures: true }), /apply_textures=true/);
  // Keeping only one half is a real request and must stay available.
  assert.doesNotThrow(() => validateCreate({ ...cad, keep_existing_textures: true, regenerate_parts: true }));
});

test('keeping a CAD appearance is refused on the formats that cannot carry one', () => {
  const direct = { source: 'cad', name: 'Test part', description: 'A part', image_path: '/ref.png', mesh_path: '/part.obj', units: 'm', up_direction: 'z' };
  // External texture sidecars do not travel with a single mesh upload.
  for (const field of ['keep_existing_textures', 'physics_validation_only']) {
    assert.throws(() => validateCreate({ ...direct, [field]: true }), /cannot preserve an authored appearance/);
  }
  assert.throws(() => validateCreate({ ...direct, apply_textures: false }), /cannot preserve an authored appearance/);
  // A GLB may carry bound texture bytes. The API inspects them after upload;
  // the client cannot establish that from the file extension alone.
  assert.doesNotThrow(() => validateCreate({ ...direct, mesh_path: '/part.glb', keep_existing_textures: true }));
  assert.doesNotThrow(() => validateCreate({ ...direct, mesh_path: '/part.glb', physics_validation_only: true }));
  assert.doesNotThrow(() => validateCreate({ ...direct, mesh_path: '/part.glb', apply_textures: false }));
  // A direct mesh can remain untextured when there was no reference image,
  // but the keep-existing flag still promises appearance the file cannot prove.
  assert.doesNotThrow(() => validateCreate({ ...direct, image_path: undefined, apply_textures: false }));
  assert.throws(() => validateCreate({ ...direct, image_path: undefined, physics_validation_only: true }), /cannot preserve an authored appearance/);
  // Shape reuse promises nothing about appearance, so it stays available.
  assert.doesNotThrow(() => validateCreate({ ...direct, keep_existing_shape: true }));
  // The formats that can carry an appearance keep all of it.
  assert.doesNotThrow(() => validateCreate({ ...direct, mesh_path: '/part.usda', units: undefined, up_direction: undefined, physics_validation_only: true }));
  assert.doesNotThrow(() => validateCreate({ ...direct, mesh_path: '/part.step', units: undefined, keep_existing_textures: true }));
});

test('CAD meters_per_unit is limited to direct meshes and conflicts are rejected', () => {
  const direct = { ...basic, source: 'cad', mesh_path: '/part.glb', up_direction: 'z', meters_per_unit: 0.001 };
  assert.doesNotThrow(() => validateCreate(direct));
  assert.doesNotThrow(() => validateCreate({ ...direct, units: 'mm' }));
  assert.throws(() => validateCreate({ ...direct, units: 'cm' }), /conflict/);
  assert.throws(() => validateCreate({ ...direct, meters_per_unit: 0 }), /too_small|positive/);
  assert.throws(() => validateCreate({ ...direct, mesh_path: '/part.step' }), /omit meters_per_unit/);
  assert.throws(() => validateCreate({ ...direct, mesh_path: '/part.usdc' }), /omit units, meters_per_unit/);
});

test('product_research reaches an image Mad Max create and is refused where it would do nothing', async t => {
  const bodies = [];
  const { dir, client } = await fixture(t, async (_url, init) => { bodies.push(init.body); return json({ id: 'research-asset' }, 201); });
  const image = path.join(dir, 'unit.png');
  await writeFile(image, 'png');
  for (const mode of ['on', 'specs_only', 'off']) {
    await client.create({ ...basic, source: 'image', image_path: image, shape_model: 'parametric', effort: 'mad_max', product_research: mode });
    assert.equal(bodies.at(-1).get('product_research'), mode);
  }
  for (const [request, message] of [
    [{ ...basic, shape_model: 'parametric', effort: 'mad_max', product_research: 'specs_only' }, /needs source=image/],
    [{ ...basic, source: 'image', image_path: image, shape_model: 'parametric', effort: 'low', product_research: 'off' }, /needs mode=parametric/],
    [{ ...basic, source: 'image', image_path: image, product_research: 'off' }, /other routes do not research/]
  ]) {
    await assert.rejects(client.create(request), message);
  }
  assert.throws(() => validateCreate({ ...basic, source: 'image', image_path: image, shape_model: 'parametric', effort: 'mad_max', product_research: 'images' }));
  assert.equal(bodies.length, 3, 'a refused request sends nothing');
});

test('every documented create parameter is reachable through the schema', () => {
  const documented = [
    'body_type', 'newton_solver', 'repair_mesh', 'replace_glass', 'auto_scale',
    'regenerate_parts', 'keep_existing_textures', 'keep_existing_shape', 'physics_validation_only',
    'effort', 'product_research', 'reconstruct', 'meters_per_unit'
  ];
  for (const field of documented) assert.ok(field in createSchema.shape, `${field} missing from createSchema`);
});

test('names, descriptions, and workspace IDs match the public API contract', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ id: 'unexpected' }, 201); });
  for (const input of [
    { ...basic, name: 'bad/name' },
    { ...basic, name: '    ' },
    { ...basic, description: '   ' },
    { ...basic, workspace: 'workspace-1' }
  ]) await assert.rejects(client.create(input));
  assert.equal(calls, 0);
});

test('ambiguous create failures are not retried and retain recovery evidence without secrets', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; throw new Error(`socket closed ${secret}`); });
  await assert.rejects(client.create(basic), error => {
    assert.match(error.message, /may have accepted/);
    assert.match(error.message, /Recovery receipt/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  assert.equal(calls, 1);
});

test('missing create ID fails explicitly without another submission', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({}, 201); });
  await assert.rejects(client.create(basic), /job may exist/);
  assert.equal(calls, 1);
});

test('export strips API credentials on storage redirect, streams ZIP, and caches by SHA-256', async t => {
  const calls = [];
  const zip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
  const { dir, client } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/status')) return json({ status: { status: 'READY' } });
    if (String(url).endsWith('/export')) return new Response(null, { status: 307, headers: { Location: 'https://storage.example.test/file.zip?signature=secret-url' } });
    return new Response(zip, { headers: { 'Content-Type': 'application/zip' } });
  });
  const receipt = await client.download('asset-zip', dir);
  assert.equal(receipt.cached, false);
  assert.equal(receipt.source_status, 'READY');
  assert.equal(receipt.validation, 'not_inspected');
  assert.equal(receipt.sha256.length, 64);
  assert.deepEqual(calls[2].init.headers, {});
  assert.equal(calls[1].init.headers['x-api-key'], secret);
  assert.equal((await client.download('asset-zip', dir)).cached, true);
  assert.equal(calls.length, 3);
  const stored = await readFile(receipt.receipt_file, 'utf8');
  assert.ok(!stored.includes('signature='));
  assert.ok(!stored.includes(secret));
});

test('export follows a JSON presigned url without the API key and keeps the transfer alive while it progresses', async t => {
  const calls = [];
  const zip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
  const { dir, client } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith('/status')) return json({ status: { status: 'READY' } });
    if (String(url).endsWith('/export')) return json({ url: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/e.zip?X-Amz-Signature=s', expiresAt: '2026-12-21T00:05:00Z' });
    assert.ok(init.signal instanceof AbortSignal && !init.signal.aborted);
    return new Response(zip, { headers: { 'Content-Type': 'application/zip' } });
  });
  const receipt = await client.download('asset-json', dir);
  assert.equal(receipt.bytes, zip.length);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].init.headers['x-api-key'], secret);
  assert.deepEqual(calls[2].init.headers, {});
  assert.ok(!(await readFile(receipt.receipt_file, 'utf8')).includes('X-Amz-Signature'));
});

test('failed export requires explicit confirmation before requesting a partial package', async t => {
  const calls = [];
  const zip = Buffer.from('504b0506000000000000000000000000000000000000', 'hex');
  const { dir, client } = await fixture(t, async url => {
    calls.push(String(url));
    return String(url).endsWith('/status') ? json({ status: 'PROCESSING_FAILED' }) : new Response(zip, { headers: { 'Content-Type': 'application/zip' } });
  });
  await assert.rejects(client.download('asset-x', dir), /allow_failed_export=true/);
  assert.equal(calls.length, 1);
  const partial = await client.download('asset-x', dir, { allowFailedExport: true });
  assert.equal(partial.export_classification, 'partial_or_unvalidated');
  assert.equal(calls.length, 3);
  await writeFile(path.join(dir, 'asset-y-export.zip'), 'preserve me');
  await assert.rejects(client.download('asset-y', dir), /already exists/);
  assert.equal(calls.length, 3);
  assert.equal(await readFile(path.join(dir, 'asset-y-export.zip'), 'utf8'), 'preserve me');
});

test('corrupt exports are removed and never retried automatically', async t => {
  let exports = 0;
  const { dir, client } = await fixture(t, async url => {
    if (String(url).endsWith('/status')) return json({ status: 'READY' });
    exports++; return new Response('not a ZIP', { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  await assert.rejects(client.download('asset-bad', dir), /not a ZIP/);
  await assert.rejects(stat(path.join(dir, 'asset-bad-export.zip')), { code: 'ENOENT' });
  assert.equal(exports, 1);
});

test('API calls forbid insecure origins and do not leak arbitrary server error bodies', async t => {
  assert.throws(() => new PalatialClient({ apiKey: secret, baseUrl: 'http://example.com' }), /HTTPS/);
  assert.throws(() => new PalatialClient({ apiKey: secret, baseUrl: 'https://user:pass@example.com' }), /credentials/);
  const { client } = await fixture(t, async () => new Response(secret, { status: 403 }));
  await assert.rejects(client.doctor(), error => { assert.ok(!error.message.includes(secret)); assert.match(error.message, /403/); return true; });
});

test('API rejection redacts secrets before the message limit can split them', async t => {
  const { client } = await fixture(t, async () => json({ code: 'BAD_REQUEST', message: `${'x'.repeat(495)}${secret} https://x.test/a?token=1` }, 400));
  let receipt;
  await assert.rejects(client.create(basic), error => {
    assert.ok(!error.message.includes(secret.slice(0, 5)));
    assert.ok(!error.message.includes('token=1'));
    receipt = error.message.match(/(?:Recovery receipt|Rejected submission receipt): (\S+)$/)[1];
    return true;
  });
  const saved = await readFile(receipt, 'utf8');
  assert.ok(!saved.includes(secret.slice(0, 5)));
});

test('a rejected create surfaces the API reason and records the rejection in its receipt', async t => {
  const { client } = await fixture(t, async () => json({ statusCode: 400, code: 'BAD_REQUEST', message: `effort requires a plan (key ${secret}) https://x.test/a?token=1` }, 400));
  let receipt;
  await assert.rejects(client.create(basic), error => {
    assert.match(error.message, /Invalid request \(HTTP 400\)\. BAD_REQUEST: effort requires a plan/);
    assert.ok(!error.message.includes(secret));
    assert.ok(!error.message.includes('token=1'));
    receipt = error.message.match(/(?:Recovery receipt|Rejected submission receipt): (\S+)$/)[1];
    return true;
  });
  const saved = JSON.parse(await readFile(receipt, 'utf8'));
  assert.equal(saved.status, 'rejected');
  assert.equal(saved.http_status, 400);
});

test('saved credentials have restricted permissions and environment keys take precedence', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'palatial-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: dir };
  await saveApiKey(secret, env);
  assert.equal(await getApiKey(env), secret);
  assert.equal(await getApiKey({ ...env, PALATIAL_API_KEY: 'override' }), 'override');
  if (process.platform !== 'win32') assert.equal((await stat(credentialPath(env))).mode & 0o777, 0o600);
  await deleteApiKey(env);
  await assert.rejects(getApiKey(env), /not authenticated/);
});

test('asset listing encodes workspace filters and pagination in the documented filter object', async t => {
  const { client } = await fixture(t, async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.deepEqual(JSON.parse(url.searchParams.get('filter')), { limit: 5, skip: 10, where: { search: 'bin & lid', 'status.status': 'READY' } });
    return json({ data: [{ id: 'a' }] });
  });
  assert.deepEqual(await client.listAssets({ search: 'bin & lid', status: 'READY', limit: 5, skip: 10 }), { data: [{ id: 'a' }] });
  await assert.rejects(client.listAssets({ limit: 101 }));
});

test('asset details, pipeline progress and batch status use distinct documented routes', async t => {
  const calls = [];
  const { client } = await fixture(t, async (url, init) => { calls.push({ path: url.pathname, method: init.method, body: init.body }); return json({ ok: true }); });
  await client.getAssetDetails('asset-a'); await client.pipelineProgress('asset-a'); await client.batchStatus(['asset-a', 'asset-b']);
  assert.deepEqual(calls.map(c => c.path), ['/api/v1/external/assets/asset-a', '/api/v1/external/assets/asset-a/pipeline-runs/current', '/api/v1/external/assets/statuses']);
  assert.deepEqual(JSON.parse(calls[2].body), { ids: ['asset-a', 'asset-b'] });
  await assert.rejects(client.batchStatus([])); await assert.rejects(client.getAssetDetails('../escape'));
  assert.equal(calls.length, 3);
});

test('variant creation submits only public fields and returns the independent asset ID', async t => {
  let calls = 0;
  const body = { feedback: 'Make it blue', name: 'Blue bin', parameters: { texture_size: 2048 } };
  const { client } = await fixture(t, async (url, init) => {
    calls++; assert.match(url.pathname, /assets\/source-a\/variants$/); assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), body);
    return json({ id: 'variant-a', status: { status: 'SUBMITTED' } }, 201);
  });
  const result = await client.createVariant('source-a', body);
  assert.equal(result.asset_id, 'variant-a'); assert.equal(result.parent_asset_id, 'source-a');
  await assert.rejects(client.createVariant('source-a', { feedback: '   ' }));
  await assert.rejects(client.createVariant('source-a', { ...body, from: 'texture' }));
  assert.equal(calls, 1);
});

test('reprocess preserves exact stage and run controls and never retries ambiguous writes', async t => {
  let calls = 0;
  const body = { from: 'texture', mode: 'step', stopAfter: 'texture', sourceRunId: 'run-1', destination: 'overwrite', feedback: 'matte finish' };
  const { client } = await fixture(t, async (url, init) => {
    calls++; assert.match(url.pathname, /assets\/asset-a\/reprocess$/); assert.deepEqual(JSON.parse(init.body), body); throw Error('connection closed');
  });
  await assert.rejects(client.reprocess('asset-a', body), /may have accepted/);
  assert.equal(calls, 1);
  await assert.rejects(client.reprocess('asset-a', { from: 'texture', mode: 'unsupported' }));
  assert.equal(calls, 1);
});

test('reprocess without a stage is sent as-is, so a researching job can retry its failed work', async t => {
  const { client } = await fixture(t, async (url, init) => {
    assert.match(url.pathname, /assets\/asset-a\/reprocess$/);
    assert.deepEqual(JSON.parse(init.body), {});
    return new Response(JSON.stringify({ id: 'asset-a', recovery: 'retry_model', accepted: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const result = await client.reprocess('asset-a', {});
  assert.equal(result.recovery, 'retry_model');
});


test('feedback edits reject invalid intent locally and forward exact feedback, settings and source', async t => {
  const calls = [];
  const { client } = await fixture(t, async (url, init) => { calls.push(JSON.parse(init.body)); return json({ id: 'asset-a' }); });
  for (const input of [{ from: 'texture', feedback: ' ' }, { from: 'texture', feedback: 'x'.repeat(4001) },
    { from: 'texture', destination: 'variant' }, { feedback: 'Repair the labels.' }]) {
    await assert.rejects(client.reprocess('asset-a', input));
  }
  assert.equal(calls.length, 0);
  const body = { from: 'texture', mode: 'auto', sourceRunId: 'asset-a-original', destination: 'overwrite',
    feedback: 'Add readable key legends; preserve the housing.', parameters: { texture_size: 2048 } };
  await client.reprocess('asset-a', body);
  assert.deepEqual(calls, [body]);
});

test('INIT reads report native research failure without rewriting the asset status or submitting work', async t => {
  const calls = [];
  const { client } = await fixture(t, async (url, init) => {
    calls.push({ path: url.pathname, method: init.method });
    if (url.pathname.endsWith('/status')) return json({ status: 'INIT', generationAgent: 'mad_max' });
    if (url.pathname.endsWith('/assets/asset-1')) return json({ id: 'asset-1', parameters: { agentBuildJobId: 'job-1' } });
    return json({ id: 'job-1', assetId: 'asset-1', status: 'failed', assetStatus: 'INIT', error: 'product_research_evidence_missing', message: 'No usable product view; no 3D build started.', internalCredential: 'do-not-copy' });
  });
  const result = await client.getAsset('asset-1');
  assert.equal(result.status, 'INIT');
  assert.equal(result.generation_job.status, 'failed');
  assert.equal(result.generation_job.error, 'product_research_evidence_missing');
  assert.match(result.generation_job.guidance, /Do not create a replacement/);
  assert.equal(result.generation_job.internalCredential, undefined);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'GET']);
  assert.equal(calls.at(-1).path, '/api/v1/external/mad-max/jobs/job-1');
});

test('job reads preserve details when inaccessible and refuse a mismatched asset binding', async t => {
  for (const jobResponse of [json({ message: 'missing' }, 404), json({ id: 'job-1', assetId: 'other-asset', status: 'ready' })]) {
    const asset = { id: 'asset-1', status: { status: 'INIT' }, parameters: { agentBuildJobId: 'job-1' } };
    const { client } = await fixture(t, async url => url.pathname.endsWith('/assets/asset-1') ? json(asset) : jobResponse);
    const result = await client.getAssetDetails('asset-1');
    assert.equal(result.status.status, 'INIT');
    assert.equal(result.generation_job.status, 'unavailable');
    assert.equal(result.generation_job.assetId, undefined);
  }
});

test('unbound or invalid job IDs do not trigger a native request and job metadata redacts secrets', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ ok: true }); });
  assert.equal(await client.generationJob('asset-1', { parameters: { agentBuildJobId: '../escape' } }), null);
  assert.equal(await client.generationJob('asset-1', {}), null);
  assert.equal(calls, 0);
  const { client: bound } = await fixture(t, async () => json({ id: 'job-1', assetId: 'asset-1', status: 'failed', message: `source failed ${client.apiKey} https://example.test/path?secret=value`, automation: { mode: 'automatic', blocked: { accessToken: 'hidden' } } }));
  const job = await bound.generationJob('asset-1', { parameters: { agentBuildJobId: 'job-1' } });
  assert.equal(JSON.stringify(job).includes('secret=value'), false);
  assert.equal(job.automation.blocked.accessToken, '[REDACTED]');
});

test('a files create sends every input to the unified endpoint with the declared 3D purposes', async t => {
  const calls = [];
  const { dir, client } = await fixture(t, async (url, init) => { calls.push({ url: String(url), body: init.body }); return json({ id: 'files-asset' }, 201); });
  const scan = path.join(dir, 'chair-scan.glb');
  const photo = path.join(dir, 'chair-front.jpg');
  const old = path.join(dir, 'old.glb');
  await writeFile(scan, 'glb fixture');
  await writeFile(photo, 'photo fixture');
  await writeFile(old, 'glb fixture');
  const result = await client.create({ ...basic, source: 'files', mode: 'mad_max', files: [
    { path: scan, purpose: 'shape_reference' }, { path: photo }, { path: old, purpose: 'unused' }
  ] });
  assert.equal(result.asset_id, 'files-asset');
  assert.match(calls[0].url, /assets\/create$/);
  const body = calls[0].body;
  assert.deepEqual(body.getAll('files').map(file => file.name), ['chair-scan.glb', 'chair-front.jpg', 'old.glb']);
  assert.deepEqual(JSON.parse(body.get('inputs')), [{ name: 'chair-scan.glb', purpose: 'shape_reference' }, { name: 'old.glb', purpose: 'unused' }]);
  assert.equal(body.get('mode'), 'mad_max');
});

test('a files create leaves undeclared purposes to the server and refuses mixing per-type fields', async t => {
  const bodies = [];
  const { dir, client } = await fixture(t, async (_url, init) => { bodies.push(init.body); return json({ id: 'files-cad' }, 201); });
  const step = path.join(dir, 'frame.step');
  await writeFile(step, 'ISO-10303-21;');
  await client.create({ ...basic, source: 'files', files: [{ path: step }], up_direction: 'z' });
  assert.equal(bodies[0].get('inputs'), null);
  await client.create({ ...basic, source: 'files', mode: 'mad_max', files: [{ path: step, purpose: 'shape_reference' }] });
  assert.deepEqual(JSON.parse(bodies[1].get('inputs')), [{ name: 'frame.step', purpose: 'shape_reference' }]);
  for (const [input, message] of [
    [{ ...basic, source: 'files' }, /requires files/],
    [{ ...basic, source: 'files', files: [{ path: step }], mesh_path: step }, /remove mesh_path/],
    [{ ...basic, source: 'files', files: [{ path: '/a/photo.jpg', purpose: 'unused' }] }, /Only 3D files take a purpose/],
    [{ ...basic, source: 'files', files: [{ path: '/a/model.usd', purpose: 'shape_reference' }] }, /must be a GLB, STEP, OBJ, STL or PLY/],
    [{ ...basic, source: 'files', files: [{ path: '/a/x.glb' }, { path: '/b/x.glb' }] }, /distinct file names/],
    [{ ...basic, files: [{ path: step }] }, /only with source=files/]
  ]) assert.throws(() => validateCreate(input), message);
});

test('Variant batch preview, submit, replay and query preserve the server batch contract', async t => {
  const calls = [];
  const quote = { dryRun: true, sourceAssetId: 'source-a', count: 3, quoteId: 'quote-a', totalEstimatedTokens: 60, items: [{ index: 0, feedback: 'Narrow belly', estimatedTokens: 20 }] };
  const batch = { id: 'batch-a', sourceAssetId: 'source-a', status: 'processing', counts: { queued: 1, running: 1, failed: 1 }, items: [
    { index: 0, assetId: 'child-a', feedback: 'Narrow belly', status: 'running', viewerUrl: 'https://dashboard.palatial.cloud/viewer/child-a' },
    { index: 1, assetId: 'child-b', feedback: 'Wide belly', status: 'queued' },
    { index: 2, feedback: 'Round belly', status: 'failed', error: { code: 'ITEM_FAILED', message: 'Failed to start' } }
  ] };
  const { client } = await fixture(t, async (url, init) => {
    calls.push({ path: url.pathname, init });
    return json(init.body && JSON.parse(init.body).dryRun ? quote : batch);
  });
  const base = { count: 3, feedback: 'Three belly widths', parameters: { mesh_quality: 'low' } };
  assert.deepEqual(await client.createVariantBatch('source-a', { ...base, dryRun: true }), quote);
  assert.equal(calls[0].init.headers['Idempotency-Key'], undefined);
  const signedQuote = 'q'.repeat(10000);
  const submission = { ...base, quoteId: signedQuote, request_id: 'stable-batch-a' };
  assert.deepEqual(await client.createVariantBatch('source-a', submission), batch);
  assert.deepEqual(await client.createVariantBatch('source-a', submission), batch);
  assert.equal(calls[1].init.headers['Idempotency-Key'], 'stable-batch-a');
  assert.deepEqual(JSON.parse(calls[1].init.body), { ...base, quoteId: signedQuote });
  assert.equal(calls[1].init.body, calls[2].init.body);
  assert.deepEqual(await client.getVariantBatch('source-a', 'batch-a'), batch);
  assert.equal(calls[3].path, '/api/v1/external/assets/source-a/variant-batches/batch-a');
  assert.equal(calls[3].init.method, 'GET');
  assert.equal(calls.filter(c => c.init.method === 'POST').length, 3, 'No client-side child creation loop');
});

test('Variant batch validates local fields while the server owns configured count limits', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ dryRun: true }); });
  const valid = { count: 3, feedback: 'Different widths', dryRun: true };
  for (const fields of [{ count: 0 }, { count: null }, { count: false }, { count: 1.5 }, { feedback: ' ' }, { feedback: 'x'.repeat(2001) }, { count: '3' }, { dryRun: 'true' }, { parameters: [] }, { unknown: 1 }]) {
    await assert.rejects(client.createVariantBatch('source-a', { ...valid, ...fields }));
  }
  await assert.rejects(client.createVariantBatch('../escape', valid));
  await assert.rejects(client.getVariantBatch('source-a', '../escape'));
  await assert.rejects(client.createVariantBatch('source-a', { count: 3, feedback: 'Different widths', quoteId: 'quote-a' }));
  await assert.rejects(client.createVariantBatch('source-a', { count: 3, feedback: 'Different widths', request_id: 'key-a', quoteId: '' }));
  await assert.rejects(client.createVariantBatch('source-a', { count: 3, feedback: 'Different widths', request_id: 'key-a', quoteId: 123 }));
  assert.equal(calls, 0);
  await client.createVariantBatch('source-a', { ...valid, count: 9 });
  assert.equal(calls, 1, 'A configured maximum belongs to the API, not a fixed client cap');
});

test('Variant batch preserves actionable API refusals and never retries ambiguous submissions', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => {
    calls++;
    if (calls === 1) return json({ code: 'VARIANT_SOURCE_NOT_READY', message: 'Source must be READY', hint: 'Wait for the source to complete.' }, 409);
    throw Error('connection closed');
  });
  const input = { count: 3, feedback: 'Different widths', quoteId: 'quote-a', request_id: 'key-a' };
  await assert.rejects(client.createVariantBatch('source-a', input), error => error.code === 'VARIANT_SOURCE_NOT_READY' && error.hint === 'Wait for the source to complete.');
  await assert.rejects(client.createVariantBatch('source-a', input), /may have accepted/);
  assert.equal(calls, 2);
});


test('Variant batch direct submission and exact replay omit quoteId and keep one stable request key', async t => {
  const calls = [];
  const batch = { id: 'direct-batch-a', count: 3, status: 'queued', totalEstimatedTokens: 60 };
  const { client } = await fixture(t, async (url, init) => { calls.push({ path: url.pathname, init }); return json(batch); });
  const input = { count: 3, feedback: 'Three belly widths', request_id: 'direct-batch-request-a', parameters: { mesh_quality: 'low' } };
  assert.deepEqual(await client.createVariantBatch('source-a', input), batch);
  assert.deepEqual(await client.createVariantBatch('source-a', input), batch);
  assert.equal(calls.length, 2);
  for (const { path, init } of calls) {
    assert.equal(path, '/api/v1/external/assets/source-a/variant-batches');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['Idempotency-Key'], input.request_id);
    assert.deepEqual(JSON.parse(init.body), { count: 3, feedback: input.feedback, parameters: input.parameters });
  }
  assert.equal(calls[0].init.body, calls[1].init.body);
});


test('Variant batches forward omitted count through preview, direct submit, quoted submit and exact replay', async t => {
  const calls = [];
  const { client } = await fixture(t, async (_url, init) => {
    calls.push(init);
    return json({ id: 'inferred-batch', count: 3, ...(JSON.parse(init.body).dryRun ? { dryRun: true, quoteId: 'signed-plan' } : {}) });
  });
  const feedback = 'Create three variants with different belly widths';
  const requests = [
    { feedback, dryRun: true },
    { feedback, request_id: 'inferred-direct' },
    { feedback, request_id: 'inferred-direct' },
    { feedback, quoteId: 'signed-plan', request_id: 'inferred-quoted' },
    { feedback, quoteId: 'signed-plan', request_id: 'inferred-quoted' }
  ];
  for (const request of requests) assert.equal((await client.createVariantBatch('source-a', request)).count, 3);
  for (let i = 0; i < requests.length; i++) {
    const { request_id, ...body } = requests[i];
    assert.deepEqual(JSON.parse(calls[i].body), body);
    assert.equal(Object.hasOwn(JSON.parse(calls[i].body), 'count'), false);
    assert.equal(calls[i].headers['Idempotency-Key'], request_id);
  }
  assert.equal(calls[1].body, calls[2].body);
  assert.equal(calls[3].body, calls[4].body);
});

test('Variant batches preserve the server ambiguous-count refusal without inferring or retrying', async t => {
  let calls = 0;
  const { client } = await fixture(t, async (_url, init) => {
    calls++;
    assert.equal(Object.hasOwn(JSON.parse(init.body), 'count'), false);
    return json({ code: 'VARIANT_BATCH_COUNT_REQUIRED', message: 'Specify how many variants to create.' }, 400);
  });
  await assert.rejects(client.createVariantBatch('source-a', { feedback: 'Make some alternatives', request_id: 'ambiguous-count' }), error => error.code === 'VARIANT_BATCH_COUNT_REQUIRED');
  assert.equal(calls, 1);
});

test('Agent turns use the public owner routes and replay identical request identity without client planning', async t => {
  const calls = [];
  const receipt = { id: 'turn-1', assetId: 'asset-1', conversationId: 'conv-1', status: 'running', statusUrl: '/api/v1/external/agent/turn-1', replayed: false };
  const { client } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body });
    return init.method === 'POST' ? json(receipt, 202) : json({ ...receipt, status: 'completed', reply: 'Native continuation active', automation: { state: 'active' }, media: { texture: { state: 'unavailable' } } });
  });
  const input = { requestId: 'request-1', assetId: 'asset-1', message: 'Make this chair taller.' };
  assert.deepEqual(await client.startAgentTurn(input), { ...receipt, request_id: input.requestId });
  await client.startAgentTurn(input);
  assert.equal(calls[0].body, calls[1].body);
  assert.deepEqual(JSON.parse(calls[0].body), { requestId: input.requestId, message: input.message });
  assert.match(calls[0].url, /\/external\/assets\/asset-1\/agent$/);
  const result = await client.getAgentTurn(receipt.id);
  assert.match(calls[2].url, /\/external\/agent\/turn-1$/);
  assert.equal(result.automation.state, 'active');
  assert.equal(calls.length, 3);
  await assert.rejects(async () => client.getAgentTurn('../escape'));
});

test('new-asset turns keep the creation route and a retired intent is dropped before transport', async t => {
  const calls = [];
  const { client } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return json({ id: 'turn-2' }, 202);
  });
  await client.startAgentTurn({ requestId: 'new-1', message: 'Make a red chair.' });
  await client.startAgentTurn({ requestId: 'edit-1', assetId: 'asset-1', intent: 'variant', message: 'Create a variant of it.' });
  assert.match(calls[0].url, /\/external\/agent$/);
  assert.deepEqual(calls[0].body, { requestId: 'new-1', message: 'Make a red chair.' });
  assert.match(calls[1].url, /\/external\/assets\/asset-1\/agent$/);
  assert.deepEqual(calls[1].body, { requestId: 'edit-1', message: 'Create a variant of it.' });
});

test('Agent turn errors preserve public code and actionable hint without retrying', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ code: 'AGENT_TURN_CONFLICT', retryable: false, correlationId: 'request-correlation-1', hint: 'Replay the original requestId and input.', remedy: 'Keep the same conversation.' }, 409); });
  await assert.rejects(client.startAgentTurn({ requestId: 'request-1', message: 'Continue' }), error => {
    assert.equal(error.code, 'AGENT_TURN_CONFLICT');
    assert.equal(error.hint, 'Replay the original requestId and input.');
    assert.equal(error.remedy, 'Keep the same conversation.');
    assert.equal(error.http_status, 409);
    assert.equal(error.toJSON().retryable, false);
    assert.equal(error.toJSON().correlationId, 'request-correlation-1');
    return true;
  });
  assert.equal(calls, 1);
});

test('Agent transport enforces public field bounds without interpreting the user intent', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ id: 'turn-1', status: 'running' }, 202); });
  await client.startAgentTurn({ requestId: 'r'.repeat(128), message: 'm'.repeat(16000) });
  for (const input of [
    { requestId: 'r'.repeat(129), message: 'Hello' },
    { requestId: 'r', message: 'm'.repeat(16001) },
    { requestId: 'r', answer: { askId: 'ask-1', expectedRevision: 0, clientMutationId: 'm'.repeat(129), answerText: 'Yes' } },
    { requestId: 'r', confirmation: { actionId: 'action-1', expectedRevision: 0, destination: 'unsupported' } }
  ]) await assert.rejects(async () => client.startAgentTurn(input));
  assert.equal(calls, 1);
});


test('Agent intent rejects removed manual and execution policy fields', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({ id: 'receipt' }, 202); });
  for (const extra of [{ execution: { mode: 'automatic' } }, { maxTokens: 40 }, { answer: {} }, { selection: {} }, { confirmation: {} }]) {
    await assert.rejects(async () => client.startAgentTurn({ requestId: 'r', message: 'Build this.', ...extra }));
  }
  assert.equal(calls, 0);
});

test('Agent SDK generates one request identity per omitted-ID call, returns it, and leaves the input unchanged', async t => {
  const bodies = [];
  const { client } = await fixture(t, async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return json({ id: `server-generated-${bodies.length}`, status: 'running' }, 202);
  });
  const input = Object.freeze({ message: 'Inspect this project.' });
  const first = await client.startAgentTurn(input);
  const second = await client.startAgentTurn(input);
  assert.notEqual(first.id, second.id);
  assert.notEqual(bodies[0].requestId, bodies[1].requestId);
  assert.deepEqual(bodies.map(body => body.message), [input.message, input.message]);
  assert.deepEqual([first.request_id, second.request_id], bodies.map(body => body.requestId));
  assert.equal(Object.hasOwn(input, 'requestId'), false);
});

test('invalid explicit Agent request identities are rejected before direct submission or file transport', async t => {
  let calls = 0;
  const { client } = await fixture(t, async () => { calls++; return json({}); });
  for (const requestId of ['', null, '../escape', 'x'.repeat(129)]) {
    await assert.rejects(async () => client.startAgentTurn({ requestId, message: 'Inspect this project.' }));
    await assert.rejects(async () => client.startAgentWithFiles({ requestId, message: 'Inspect this source.', files: ['/not-read.png'] }));
  }
  assert.equal(calls, 0);
});

// Description capacity is a server contract. Clients must preserve the submitted
// text and relay an owning API refusal instead of maintaining a second limit.
test('creation preserves long descriptions and relays server length refusals once', async t => {
  const description = 'A precise cabinet requirement. '.repeat(130) + 'TAIL';
  let calls = 0;
  const { client } = await fixture(t, async (_url, init) => {
    calls++;
    assert.equal(JSON.parse(init.body).description, description);
    return json({ id: 'long-description' }, 201);
  });
  await client.create({ ...basic, description });
  assert.equal(calls, 1);
  const rejected = await fixture(t, async (_url, init) => {
    assert.equal(JSON.parse(init.body).description, description);
    return json({ message: 'Description is too long (max 4000 characters)' }, 400);
  });
  await assert.rejects(rejected.client.create({ ...basic, description }), /Description is too long/);
});

test('generic requests no longer replay RUN_RETRY_STARTING: only audited Agent turns may resend', async t => {
  const calls = [];
  const starting = () => new Response(JSON.stringify({ code: 'RUN_RETRY_STARTING', retryable: true }), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
  const { client } = await fixture(t, async (_url, init) => { calls.push(init); return starting(); }, { sleep: async () => {}, hostTimeoutMs: 600_000 });
  await assert.rejects(client.request('variants/batch', { method: 'POST', body: { message: 'Build it' }, idempotencyKey: 'request-1', structuredErrors: true }), error => error.code === 'RUN_RETRY_STARTING');
  await assert.rejects(client.request('agent', { method: 'POST', body: { requestId: 'r-1', message: 'Build it' }, structuredErrors: true }), error => error.code === 'RUN_RETRY_STARTING');
  const form = new FormData(); form.append('requestId', 'r-1');
  await assert.rejects(client.request('assets/create', { method: 'POST', body: form, idempotencyKey: 'r-1', structuredErrors: true }), error => error.code === 'RUN_RETRY_STARTING');
  assert.equal(calls.length, 3);
});

const operationId = '0f8e2a52-3c1b-4d6e-9a7f-1b2c3d4e5f60';
const statusUrl = `/api/v1/external/operations/${operationId}`;
const operation = (state, extra = {}) => ({ id: operationId, kind: 'asset.create', state, status_url: statusUrl, created_at: '2026-12-21T00:00:00Z', updated_at: '2026-12-21T00:00:00Z', ...extra });

test('a create answered 202 + status_url is polled to the same result shape, honouring Retry-After, without resending', async t => {
  const calls = [], sleeps = [];
  let reads = 0;
  const { client } = await fixture(t, async (url, init) => {
    calls.push({ url: String(url), init });
    if (init.method === 'POST') return new Response(JSON.stringify({ operation: operation('running'), replayed: false }), { status: 202, headers: { 'Content-Type': 'application/json', Location: statusUrl, 'Retry-After': '3', 'Preference-Applied': 'respond-async' } });
    reads++;
    if (reads === 1) return new Response('upstream', { status: 503 }); // a lost status read is read again
    if (reads === 2) return new Response(JSON.stringify(operation('running', { progress: { phase: 'intake' } })), { headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
    return json(operation('succeeded', { result: { id: 'asset-async', status: { status: 'SUBMITTED' } } }));
  }, { sleep: async ms => { sleeps.push(ms); } });
  const result = await client.create(basic);
  assert.equal(result.asset_id, 'asset-async');
  assert.equal(result.status, 'SUBMITTED');
  assert.equal(calls[0].init.headers.Prefer, 'respond-async');
  assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
  assert.deepEqual(calls.slice(1).map(call => new URL(call.url).pathname), Array(3).fill(statusUrl));
  assert.ok(calls.slice(1).every(call => call.init.headers['x-api-key'] === secret && call.init.method === 'GET'));
  assert.deepEqual(sleeps, [3000, 2000, 1000]);
  assert.equal(JSON.parse(await readFile(result.receipt_file)).asset_id, 'asset-async');
});

test('a synchronous answer to Prefer: respond-async is used unchanged', async t => {
  const { client } = await fixture(t, async () => json({ id: 'asset-sync', status: 'SUBMITTED' }, 201), { sleep: async () => assert.fail('nothing to poll') });
  assert.equal((await client.create(basic)).asset_id, 'asset-sync');
});

test('a failed operation surfaces its stored error like the synchronous refusal', async t => {
  const { client } = await fixture(t, async (_url, init) => init.method === 'POST'
    ? new Response(JSON.stringify({ operation: operation('running') }), { status: 202, headers: { 'Content-Type': 'application/json' } })
    : json(operation('failed', { error: { statusCode: 422, code: 'MESH_UNREADABLE', message: 'The mesh could not be read.', correlationId: 'corr-1' } })), { sleep: async () => {} });
  let receiptFile;
  await assert.rejects(client.create(basic), error => {
    // create() surfaces refusals as the synchronous route does: status and the server's code in the message.
    assert.equal(error.status, 422);
    assert.match(error.message, /MESH_UNREADABLE: The mesh could not be read/);
    assert.equal(error.operation_id, operationId);
    assert.match(error.message, /Rejected submission receipt/);
    receiptFile = error.message.match(/Rejected submission receipt: (.+)$/)[1];
    return true;
  });
  const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
  assert.equal(receipt.status, 'rejected');
  assert.equal(receipt.operation_id, operationId);
});

test('after a 202, a refused or lost status read is an unknown outcome recorded with the operation, never a rejection', async t => {
  for (const statusRead of [
    () => json({ statusCode: 404, code: 'OPERATION_NOT_FOUND', message: 'gone' }, 404),
    () => json({ statusCode: 401, code: 'API_KEY_INVALID', message: 'rotated' }, 401),
    () => new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } }),
    () => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/x' } }),
    () => json(operation('succeeded')) // finished without a result
  ]) {
    let posts = 0;
    const { client } = await fixture(t, async (_url, init) => {
      if (init.method === 'POST') { posts++; return new Response(JSON.stringify({ operation: operation('running'), asset_id: 'asset-accepted' }), { status: 202, headers: { 'Content-Type': 'application/json', 'Retry-After': 'soon' } }); }
      return statusRead();
    }, { sleep: async () => {} });
    let receiptFile;
    await assert.rejects(client.create(basic), error => {
      assert.ok(['OPERATION_OUTCOME_UNKNOWN', 'OPERATION_RESULT_MISSING'].includes(error.code), error.code);
      assert.equal(error.http_status, undefined);
      assert.equal(error.operation_id, operationId);
      assert.equal(error.asset_id, 'asset-accepted');
      assert.match(error.message, /Recovery receipt: (.+)$/);
      receiptFile = error.message.match(/Recovery receipt: (.+)$/)[1];
      return true;
    });
    const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
    assert.equal(receipt.status, 'accepted_running');
    assert.equal(receipt.operation_id, operationId);
    assert.equal(receipt.status_url, statusUrl);
    assert.equal(posts, 1);
  }
});

test('a cancelled operation and a failure without a status code are surfaced with the operation id', async t => {
  for (const [final, check] of [
    [operation('cancelled'), error => error.code === 'OPERATION_CANCELLED'],
    [operation('failed', { error: { code: 'OPERATION_INTERRUPTED', message: 'replica lost' } }), error => error.status === 500 && /outcome is uncertain/.test(error.message)]
  ]) {
    const { client } = await fixture(t, async (_url, init) => init.method === 'POST'
      ? new Response(JSON.stringify({ operation: operation('running') }), { status: 202, headers: { 'Content-Type': 'application/json' } })
      : json(final), { sleep: async () => {} });
    await assert.rejects(client.create(basic), error => check(error) && error.operation_id === operationId);
  }
});

test('an operation still running at the deadline is reported with its ids and never resubmitted', async t => {
  let now = 0, posts = 0;
  const { client } = await fixture(t, async (_url, init) => {
    if (init.method === 'POST') { posts++; return new Response(JSON.stringify({ operation: operation('running'), asset_id: 'asset-slow' }), { status: 202, headers: { 'Content-Type': 'application/json', 'Retry-After': '2' } }); }
    return new Response(JSON.stringify(operation('running')), { headers: { 'Content-Type': 'application/json', 'Retry-After': '2' } });
  }, { sleep: async ms => { now += ms; }, now: () => now, operationTimeoutMs: 10000 });
  await assert.rejects(client.create(basic), error => {
    assert.equal(error.code, 'OPERATION_STILL_RUNNING');
    assert.equal(error.operation_id, operationId);
    assert.equal(error.asset_id, 'asset-slow');
    assert.match(error.message, /Recovery receipt/);
    return true;
  });
  assert.equal(posts, 1);
});

test('a status_url outside the configured API is never read with the key', async t => {
  const calls = [];
  const { client } = await fixture(t, async (url, init) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ operation: { ...operation('running'), status_url: 'https://elsewhere.example/api/v1/external/operations/x' } }), { status: 202, headers: { 'Content-Type': 'application/json' } });
  }, { sleep: async () => {} });
  await assert.rejects(client.create(basic), /outside the configured API/);
  assert.equal(calls.length, 1);
});
