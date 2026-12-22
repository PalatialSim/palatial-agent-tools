import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertLocalPath, assertResolvedDirectory, digestHandle, digestRegularFile, openRegularFile, resolveOutputDirectory } from './input-guards.js';

const objectId = z.string().regex(/^[a-fA-F0-9]{24}$/, 'Expected a 24-character hex ID.');
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/, 'Expected a SHA-256 digest.');
const taskId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/, 'Invalid simulation task ID.');
const workspace = objectId.describe('Workspace ID. Omit it when the API key has one workspace.').optional();
const task = { task_id: taskId.describe('task_id returned by palatial_create_simulation.'), workspace };
const element = z.string().min(1).max(128);

export const createSimulationSchema = z.object({
  request_id: z.string().uuid().describe('Stable UUID for this simulation. The same ID continues the same draft: it resumes uploads and applies changed inputs. Use a new one only for a different simulation.'),
  workspace,
  recording_path: z.string().min(1).describe('Local robot recording: a DROID episode folder (trajectory.h5, one metadata_*.json, recordings/MP4/*.mp4) or one .mcap file. Only these files are uploaded. Keep passing it on later calls or omit it to keep the uploaded recording.').optional(),
  scene_id: objectId.describe('Existing scene from palatial_get_simulation without task_id. New scenes cannot be built here.').optional(),
  scene_version: digest.describe('version of that scene, from the same list. Required with scene_id.').optional(),
  replays: z.number().int().min(1).max(20).describe('How many times to replay the recording. Default 10.').optional(),
  spend_cap_usd: z.number().positive().max(1000).describe('Most compute the run may use, in USD. Default 25. It is a limit, not a charge.').optional(),
  goal: z.object({
    object_element_id: element, target_element_id: element, support_element_id: element,
    instruction: z.string().trim().min(1).max(2000).optional()
  }).strict().nullable().describe('Placement to judge, with element_id values from scene_elements of the draft. Omit it to only measure how closely the robot follows a DROID recording. null removes it.').optional(),
  time_limit_seconds: z.number().int().min(1).max(3600).nullable().describe('Time limit per replay, only with a goal. null removes it.').optional(),
  robot: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).describe('Robot from the list, only for an MCAP recording. DROID recordings name their own.').optional(),
  calibration_mapping_path: z.string().min(1).describe('Local channel mapping (JSON or YAML), only for an MCAP recording.').optional(),
  calibration_extrinsics_path: z.string().min(1).describe('Optional local camera extrinsics, only for an MCAP recording.').optional()
}).strict().refine(input => !input.scene_id === !input.scene_version, { path: ['scene_version'], message: 'Pass scene_id and scene_version together.' })
  .refine(input => !input.calibration_extrinsics_path || input.calibration_mapping_path, { path: ['calibration_mapping_path'], message: 'Extrinsics need calibration_mapping_path.' });
export const getSimulationSchema = z.object({ task_id: task.task_id.optional(), workspace }).strict();
export const startSimulationSchema = z.object({
  ...task,
  expected_revision: z.number().int().positive().describe('revision of the plan the user approved.'),
  plan_digest: digest.describe('plan_digest of the plan the user approved.'),
  confirm_spend: z.literal(true).describe('The user\'s explicit yes to run this exact plan up to its spending cap. Ask first; never set it on your own.')
}).strict();
export const stopSimulationSchema = z.object(task).strict();
export const downloadSimulationSchema = z.object({ ...task, output_dir: z.string().min(1).describe('Local folder for the results ZIP.') }).strict();

const PLANNING_MS = 90_000;
const PARALLEL_FILES = 3;
const PART_ATTEMPTS = 3;
const seconds = value => value * 1000;

/** The key's only workspace, unless the caller names one. */
async function workspaceOf(client, input) {
  if (input.workspace) return input.workspace.toLowerCase();
  const { workspaces = [] } = await client.doctor();
  if (workspaces.length === 1) return workspaces[0].id;
  throw new Error(workspaces.length ? `Pass workspace, one of: ${workspaces.map(item => `${item.id} (${item.name})`).join(', ')}.` : 'This API key has no workspace.');
}
const root = (space, id) => `workspaces/${space}/simulation-tasks${id ? `/${encodeURIComponent(id)}` : ''}`;
/**
 * Every simulation request can be repeated: the server answers a repeat with the same draft, run or upload, and an
 * edit names its revision. So a lost answer, or a gateway error without a code of ours, is sent again.
 */
async function send(client, route, body, method = 'POST') {
  for (let attempt = 1; ; attempt++) {
    try { return await client.request(route, { method, body, structuredErrors: true, timeoutMs: PLANNING_MS }); }
    catch (error) {
      const lost = error.transport || (error.status >= 500 && !error.code);
      if (!lost || attempt >= 3) throw error;
      await client.sleep(seconds(3 * attempt));
    }
  }
}

/** The simulation service sleeps when idle. Creating and planning are safe to repeat while it wakes up. */
async function whileWaking(client, action) {
  for (let attempt = 1; ; attempt++) {
    try { return await action(); }
    catch (error) {
      if (error.code !== 'SIMULATION_PLAN_UNAVAILABLE' || attempt >= 6) throw error;
      await client.sleep(seconds(5));
    }
  }
}

const MEDIA = { '.mp4': 'video/mp4', '.json': 'application/json', '.yaml': 'application/yaml', '.yml': 'application/yaml', '.h5': 'application/x-hdf5', '.mcap': 'application/octet-stream' };
async function localFile(filename, purpose, recordingPath = path.basename(filename)) {
  const extension = path.extname(filename).toLowerCase();
  // Storage names cannot hold "+", which DROID episode IDs use. The path keeps the original spelling.
  const name = path.basename(filename).replaceAll('+', '_');
  if (!MEDIA[extension]) throw new Error(`${recordingPath} is not a supported ${purpose} file.`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) throw new Error(`${recordingPath} has characters an upload cannot use.`);
  const { handle, info } = await openRegularFile(filename);
  try {
    if (info.size < 1) throw new Error(`${recordingPath} is empty.`);
    return { filename, name, purpose, path: recordingPath, mediaType: MEDIA[extension], bytes: info.size, sha256: await digestHandle(handle, info.size) };
  } finally { await handle.close(); }
}

/** The parts of a DROID episode the simulation uses, as the Dashboard selects them, or one MCAP file. */
export async function readRecording(recordingPath) {
  assertLocalPath(recordingPath);
  const location = path.resolve(recordingPath);
  let info;
  try { info = await lstat(location); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('recording_path does not exist.'); throw error; }
  if (info.isFile() && path.extname(location).toLowerCase() === '.mcap') return { format: 'mcap', files: [await localFile(location, 'recording')] };
  if (!info.isDirectory()) throw new Error('recording_path must be a DROID episode folder or one .mcap file.');
  const names = async directory => { try { return (await readdir(path.join(location, directory), { withFileTypes: true })).filter(item => item.isFile()).map(item => item.name).sort(); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };
  const top = await names('.');
  const metadata = top.filter(name => /^metadata_[^/]+\.json$/i.test(name));
  const videos = (await names('recordings/MP4')).filter(name => /\.mp4$/i.test(name) && !name.startsWith('.'));
  if (!top.includes('trajectory.h5')) throw new Error('The recording folder has no trajectory.h5 at its top level.');
  if (metadata.length !== 1) throw new Error(`The recording folder needs exactly one metadata_*.json at its top level; it has ${metadata.length}.`);
  if (!videos.length) throw new Error('The recording folder has no MP4 files in recordings/MP4.');
  if (videos.length > 62) throw new Error('A recording can have at most 64 files.');
  const files = [];
  for (const relative of ['trajectory.h5', metadata[0], ...videos.map(name => `recordings/MP4/${name}`)]) files.push(await localFile(path.join(location, relative), 'recording', relative));
  return { format: 'droid_raw', files };
}

function uploadUuid(requestId, file) {
  const hex = createHash('sha256').update(JSON.stringify([requestId, file.purpose, file.path, file.sha256])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Upload one file straight to storage. Parts the server already has are not sent again. */
async function uploadFile(client, route, requestId, file, progress) {
  const reserved = await send(client, `${route}/uploads`, { request_id: uploadUuid(requestId, file), purpose: file.purpose, filename: file.name, media_type: file.mediaType, bytes: file.bytes });
  const { upload_id: id, part_size_bytes: size, part_count: count } = reserved;
  if (!/^[a-f0-9]{32}$/.test(id) || !Number.isSafeInteger(size) || size < 1 || count !== Math.ceil(file.bytes / size) || !Array.isArray(reserved.completed_parts)) throw new Error('Palatial returned invalid upload instructions.');
  const parts = new Map(reserved.completed_parts.map(part => [part.part_number, part.etag]));
  const { handle } = await openRegularFile(file.filename);
  try {
    for (let number = 1; number <= count; number++) {
      const length = Math.min(size, file.bytes - (number - 1) * size);
      if (reserved.state === 'pending' && !parts.has(number)) {
        const body = Buffer.alloc(length);
        const { bytesRead } = await handle.read(body, 0, length, (number - 1) * size);
        if (bytesRead !== length) throw new Error(`${file.path} changed during upload.`);
        parts.set(number, await putPart(client, `${route}/uploads/${id}`, number, body, file.path));
      }
      progress.uploaded_bytes += length;
    }
  } finally { await handle.close(); }
  const receipt = { sha256: file.sha256, parts: [...parts].sort(([a], [b]) => a - b).map(([part_number, etag]) => ({ part_number, etag })) };
  for (let attempt = 0; attempt < 300; attempt++) {
    const { state } = await send(client, `${route}/uploads/${id}/complete`, receipt);
    if (state === 'completed') return id;
    await client.sleep(seconds(2));
  }
  throw new Error(`${file.path} is still being verified. Call again with the same request_id.`);
}
async function putPart(client, route, number, body, name) {
  for (let attempt = 1; ; attempt++) {
    const { parts: [part] = [] } = await send(client, `${route}/sign-parts`, { part_numbers: [number] });
    if (part?.part_number !== number || new URL(part.url).protocol !== 'https:') throw new Error('Palatial returned invalid upload instructions.');
    try {
      // Signed storage addresses never receive the API key or follow redirects.
      const response = await client.fetch(part.url, { method: 'PUT', body, headers: { 'Content-Length': String(body.length) }, redirect: 'error', signal: AbortSignal.timeout(seconds(600)) });
      const etag = response.headers.get('etag');
      if (response.ok && etag) return etag;
    } catch { /* A dropped transfer is sent again below with a fresh address. */ }
    if (attempt >= PART_ATTEMPTS) throw new Error(`Uploading ${name} failed. Call again with the same request_id to continue from the last finished part.`);
    await client.sleep(seconds(2 * attempt));
  }
}
async function uploadAll(client, route, requestId, files, progress) {
  const ids = new Array(files.length);
  let next = 0, failed;
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FILES, files.length) }, async () => {
    while (!failed && next < files.length) {
      const index = next++;
      try { ids[index] = await uploadFile(client, route, requestId, files[index], progress); }
      catch (error) { failed ??= error; }
    }
  }));
  if (failed) throw failed;
  return ids;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameFiles = (saved, files) => saved?.length === files.length && files.every((file, index) => saved[index].path === file.path && saved[index].sha256 === file.sha256);

async function prepare(client, input, progress) {
  const space = await workspaceOf(client, input);
  // Check every local file before a draft exists.
  const recording = input.recording_path ? await readRecording(input.recording_path) : undefined;
  const calibration = [];
  for (const filename of [input.calibration_mapping_path, input.calibration_extrinsics_path]) if (filename) { assertLocalPath(filename); calibration.push(await localFile(path.resolve(filename), 'calibration')); }
  const draft = await whileWaking(client, () => send(client, root(space), { request_id: input.request_id }));
  // Started or ended: the same request reports that simulation instead of preparing another.
  if (draft.started || !['draft', 'ready_to_confirm'].includes(draft.status)) return draft;
  const route = root(space, draft.task_id), saved = draft.inputs, change = {};
  if (recording && !(saved.recording?.format === recording.format && sameFiles(saved.recording.files, recording.files))) {
    progress.total_bytes += recording.files.reduce((sum, file) => sum + file.bytes, 0);
    const ids = await uploadAll(client, route, input.request_id, recording.files, progress);
    change.recording = { format: recording.format, files: recording.files.map((file, index) => ({ upload_id: ids[index], path: file.path })) };
  }
  if (calibration.length) {
    progress.total_bytes += calibration.reduce((sum, file) => sum + file.bytes, 0);
    // Content decides the upload identity, so an unchanged file answers with the same ID.
    const [mapping, extrinsics] = await uploadAll(client, route, input.request_id, calibration, progress);
    const value = { mapping_upload_id: mapping, ...(extrinsics ? { extrinsics_upload_id: extrinsics } : {}) };
    if (change.recording || !same(value, saved.calibration)) change.calibration = value;
  }
  if (input.scene_id) {
    const scene = { scene_id: input.scene_id.toLowerCase(), version: input.scene_version };
    if (!same(scene, saved.scene)) change.scene = scene;
  }
  if (input.robot !== undefined && (change.recording || input.robot !== saved.robot)) change.robot = input.robot;
  for (const field of ['replays', 'spend_cap_usd', 'time_limit_seconds']) if (input[field] !== undefined && input[field] !== saved[field]) change[field] = input[field];
  if (input.goal !== undefined) {
    const goal = input.goal && { instruction: input.goal.instruction ?? null, object_element_id: input.goal.object_element_id, target_element_id: input.goal.target_element_id, support_element_id: input.goal.support_element_id };
    if (!same(goal, saved.goal)) change.goal = input.goal;
  }
  // An unchanged request keeps the plan and its digest, so an approval already given stays valid.
  if (!Object.keys(change).length) return draft;
  return whileWaking(client, () => send(client, route, { expected_revision: draft.revision, ...change }, 'PATCH'));
}

/** Preparations of this process by request ID. A long upload outlives one tool call, and the next call joins it. */
const running = new Map();

/**
 * Creates or changes a simulation draft and returns its plan. Starts nothing and costs nothing. After `waitMs` it
 * answers `status: "uploading"` or `"preparing"` while the work goes on; the same input again returns the progress or the plan.
 */
export async function createSimulation(client, input, { waitMs } = {}) {
  const parsed = createSimulationSchema.parse(input);
  const key = JSON.stringify([client.base.href, parsed.request_id]);
  const identity = JSON.stringify(parsed);
  let job = running.get(key);
  if (job && job.identity !== identity) throw new Error('This request_id is still uploading with other inputs. Wait for it to finish, then send the change.');
  if (!job) {
    const progress = { uploaded_bytes: 0, total_bytes: 0 };
    job = { identity, progress, result: prepare(client, parsed, progress).finally(() => running.delete(key)) };
    job.result.catch(() => {});
    running.set(key, job);
  }
  if (waitMs === undefined) return job.result;
  let timer;
  const waiting = new Promise(resolve => { timer = setTimeout(resolve, waitMs, null); });
  try {
    return await Promise.race([job.result, waiting]) ?? {
      status: job.progress.total_bytes ? 'uploading' : 'preparing', request_id: parsed.request_id, ...job.progress, next_action: 'call_again',
      message: 'Still working in the background. Call palatial_create_simulation again with exactly the same input for the plan; nothing is sent twice.'
    };
  } finally { clearTimeout(timer); }
}

/** One simulation, or without `task_id` what the workspace offers: usable scenes, robots, limits and recent tasks. */
export async function getSimulation(client, input = {}) {
  const parsed = getSimulationSchema.parse(input);
  const space = await workspaceOf(client, parsed);
  const read = route => client.request(route, { structuredErrors: true, timeoutMs: PLANNING_MS });
  if (parsed.task_id) return read(root(space, parsed.task_id));
  const [options, recent] = await Promise.all([read(`workspaces/${space}/simulation-scenes`), read(`${root(space)}?limit=20`)]);
  const { scenes = [], ...rest } = options;
  return {
    workspace: space, ...rest,
    scenes: scenes.filter(scene => scene.selectable),
    unusable_scenes: scenes.filter(scene => !scene.selectable && scene.current).map(({ scene_id, label, unusable_reason }) => ({ scene_id, label, reason: unusable_reason?.message })),
    tasks: recent.tasks
  };
}

export async function startSimulation(client, input) {
  const { task_id, workspace: _workspace, ...body } = startSimulationSchema.parse(input);
  return send(client, `${root(await workspaceOf(client, input), task_id)}/start`, body);
}

export async function stopSimulation(client, input) {
  const { task_id } = stopSimulationSchema.parse(input);
  return send(client, `${root(await workspaceOf(client, input), task_id)}/stop`, {});
}

/** Saves the results ZIP after checking its size and SHA-256, and returns what each replay achieved. */
export async function downloadSimulation(client, input) {
  const { task_id, output_dir } = downloadSimulationSchema.parse(input);
  const directory = await resolveOutputDirectory(output_dir);
  const route = `${root(await workspaceOf(client, input), task_id)}/results`;
  const results = await client.request(route, { structuredErrors: true, timeoutMs: PLANNING_MS });
  const { bytes: size, sha256 } = results.package ?? {};
  if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 1) throw new Error('Palatial returned an invalid results package.');
  const file = path.join(directory, `${task_id}-results.zip`);
  const receipt = cached => ({ task_id, file, bytes: size, sha256, cached, summary: results.summary, replays: results.replays });
  try {
    if ((await digestRegularFile(file, size)).sha256 === sha256) return receipt(true);
    throw new Error('Output already exists. Choose a new output directory.');
  } catch (error) {
    if (error.code === 'EFBIG') throw new Error('Output already exists. Choose a new output directory.');
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(directory, { recursive: true });
  await assertResolvedDirectory(directory);
  const handle = await open(file, 'wx', 0o600);
  const controller = new AbortController();
  let complete = false, idle;
  const armIdle = () => { clearTimeout(idle); idle = setTimeout(() => controller.abort(new Error('Results download timed out without progress.')), seconds(60)); };
  try {
    armIdle();
    const response = await client.request(`${route}/package`, { raw: true, structuredErrors: true, timeoutMs: null, signal: controller.signal });
    if (!response.ok || !response.body || response.headers.get('etag') !== `"${sha256}"`) throw new Error('The results package does not match its description. Try again.');
    const hash = createHash('sha256');
    let received = 0;
    for await (const chunk of response.body) {
      armIdle();
      received += chunk.byteLength;
      if (received > size) break;
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
    if (received !== size || hash.digest('hex') !== sha256) throw new Error('The downloaded results failed their checksum. Try again.');
    await handle.sync();
    complete = true;
  } finally {
    clearTimeout(idle);
    if (!complete) controller.abort();
    await handle.close();
    if (!complete) await unlink(file).catch(() => {});
  }
  return receipt(false);
}
