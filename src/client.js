import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, open, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { createRoute, modeFields, validateMode } from './create-modes.js';
import { createScene, getScene, messageScene, listScenes, answerScene, cancelScene, recoverScene, retrySceneStart, downloadScene, downloadDraftViews } from './scenes.js';
import { createAuto, automaticCreateInput } from './auto-create.js';
import { progressUpload } from './upload-progress.js';
import { openDownload } from './downloads.js';
import { inlineBodyMaxBytes, uploadFile } from './uploads.js';
import { uploadAgentSource, submitAgentWithFiles } from './agent-sources.js';
import { submitAgentTurn, hostTimeoutMs as configuredHostTimeoutMs } from './agent-turn.js';
import { agentFileMaxBytes, agentVideoMaxBytes, agentVideoMaxSeconds, agentVideoLimitMessage, isAgentVideo } from './agent-file-limits.js';

export const DEFAULT_API_URL = 'https://dashboard.palatial.cloud/api/v1/external/';
const engine = z.enum(['isaac_sim', 'mujoco', 'newton']);
const assetName = z.string().trim().min(4).max(50).regex(/^[a-zA-Z\d_\-.\s]+$/, 'Asset name may contain only letters, digits, spaces, underscores, hyphens, and periods.');
export const assetIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Invalid asset ID.');
// One native unattended asset intent; no public conversational decision protocol.
const agentIdentity = z.string().min(1).max(192).regex(/^[A-Za-z0-9._:-]+$/);
const agentRequestIdentity = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const agentAttachmentSchema = z.object({
  id: z.string().optional(), kind: z.string().optional(), name: z.string().optional(),
  role: z.string().optional(), mimeType: z.string().optional(),
  partName: z.string().optional(), referenceMeshArtifactId: z.string().optional(),
  bytesInAsset: z.boolean().optional(),
  inlineData: z.object({ mimeType: z.string(), data: z.string() }).strict().optional()
}).strict();
export const agentTurnSchema = z.object({
  requestId: agentRequestIdentity.optional(), message: z.string().trim().min(1).max(16000),
  assetId: assetIdSchema.optional(), conversationId: agentIdentity.optional(),
  attachments: z.array(agentAttachmentSchema).max(50).optional(),
  files: z.array(z.object({
    originalName: z.string().min(1).max(240), kind: z.string().optional(), mimeType: z.string().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i), sizeBytes: z.number().int().positive().max(agentFileMaxBytes)
  }).strict().superRefine((file, ctx) => {
    if (isAgentVideo(file) && file.sizeBytes > agentVideoMaxBytes)
      ctx.addIssue({ code: 'custom', path: ['sizeBytes'], message: agentVideoLimitMessage, params: { code: 'AGENT_VIDEO_TOO_LARGE' } });
  })).max(50).optional()
}).strict();
export const mcpAgentTurnSchema = z.object({
  turn_id: agentIdentity.describe('Read this returned request id without creating another request.').optional(),
  request_id: agentRequestIdentity.describe('Stable identity you choose and keep before submitting, such as a UUID. The same ID and identical inputs return the same turn; after an unknown outcome call again with it. Omit only for new work: an ID is then generated and returned.').optional(),
  message: z.string().trim().min(1).max(16000).optional(),
  asset_id: assetIdSchema.optional(), conversation_id: agentIdentity.optional(),
  files: z.array(z.string().min(1).max(4096)).max(50).describe(`Explicit local files. MP4/MOV videos: at most 300 MiB (314572800 bytes), the current Mad Max processing limit, and at most ${agentVideoMaxSeconds} seconds (${agentVideoMaxSeconds / 60} minutes) long. Other files: at most 1 GiB total. Single raw HTTP bodies: at most 100 MiB including metadata/framing; larger files use this tool’s internal resumable transport.`).optional(),
  attachments: z.array(z.object({
    id: z.string().optional(), kind: z.string().optional(), name: z.string().optional(), role: z.string().optional(),
    mime_type: z.string().optional(), part_name: z.string().optional(), reference_mesh_artifact_id: z.string().optional(),
    bytes_in_asset: z.boolean().optional(), inline_data: z.object({ mime_type: z.string(), data: z.string() }).strict().optional()
  }).strict()).max(50).optional()
}).strict().superRefine((value, ctx) => {
  if ((value.attachments?.length || 0) + (value.files?.length || 0) > 50) ctx.addIssue({ code: 'custom', message: 'At most 50 source attachments and files combined.' });
  if (value.turn_id !== undefined) {
    if (Object.keys(value).some(key => key !== 'turn_id')) ctx.addIssue({ code: 'custom', message: 'Poll with turn_id alone.' });
  } else if (value.message === undefined) {
    ctx.addIssue({ code: 'custom', message: 'Submit with message and optional request_id, or poll with turn_id alone.' });
  }
});
// Any retired destination selector is dropped: the server Agent infers edit or Variant from the message.
function withoutRetiredIntent(input) {
  if (!input || typeof input !== 'object' || !Object.hasOwn(input, 'intent')) return input;
  const { intent: _retired, ...rest } = input;
  return rest;
}
export function mcpAgentTurnInput(input) {
  const p = mcpAgentTurnSchema.parse(input);
  if (p.turn_id !== undefined) return { turnId: p.turn_id };
  return {
    ...(p.request_id !== undefined ? { requestId: p.request_id } : {}), message: p.message,
    ...(p.files?.length ? { files: p.files } : {}),
    ...(p.asset_id !== undefined ? { assetId: p.asset_id } : {}),
    ...(p.conversation_id !== undefined ? { conversationId: p.conversation_id } : {}),
    ...(p.attachments !== undefined ? { attachments: p.attachments.map(a => ({
      ...Object.fromEntries(Object.entries(a).filter(([key]) => !['mime_type', 'part_name', 'reference_mesh_artifact_id', 'bytes_in_asset', 'inline_data'].includes(key))),
      ...(a.mime_type !== undefined ? { mimeType: a.mime_type } : {}),
      ...(a.part_name !== undefined ? { partName: a.part_name } : {}),
      ...(a.reference_mesh_artifact_id !== undefined ? { referenceMeshArtifactId: a.reference_mesh_artifact_id } : {}),
      ...(a.bytes_in_asset !== undefined ? { bytesInAsset: a.bytes_in_asset } : {}),
      ...(a.inline_data ? { inlineData: { mimeType: a.inline_data.mime_type, data: a.inline_data.data } } : {})
    })) } : {})
  };
}

export const reprocessSchema = z.object({
  from: z.string().min(1).max(100).describe('Pipeline stage to repair. Omit only to recover a researching job, without edit feedback.').optional(),
  mode: z.enum(['step', 'auto']).optional(),
  stopAfter: z.string().min(1).max(100).optional(),
  sourceRunId: z.string().min(1).max(128).describe('Exact retained source run for this repair.').optional(),
  destination: z.literal('overwrite').describe('Updates this asset; use createVariant to preserve a separate version.').optional(),
  feedback: z.string().min(1).max(4000).refine(value => value.trim().length > 0, 'Feedback must contain text.').describe('Requested repair, up to 4000 characters. State what should change and what to preserve; supply from for an edit.').optional(),
  parameters: z.record(z.string(), z.unknown()).describe('Supported processing-setting overrides; server validates allowed settings.').optional()
}).strict().refine(value => !value.feedback || value.from, 'Feedback edits require a pipeline stage in from.');

export const variantBatchSchema = z.object({
  count: z.number().int().min(1).optional().describe('Optional number of independent variants. An explicit count wins; when omitted, the server model infers it from feedback and returns VARIANT_BATCH_COUNT_REQUIRED if ambiguous. The server configures the maximum (default 8); excess concurrent work queues.'),
  feedback: z.string().trim().min(1).max(2000).describe('Overall variation request; the server model splits it into distinct requirements.'),
  parameters: z.record(z.string(), z.unknown()).optional(),
  dryRun: z.boolean().optional().describe('True returns a quote and split requirements without creating assets or charging tokens.'),
  quoteId: z.string().trim().min(1).max(200000).optional().describe('Optional opaque signed quote returned by dryRun; preserve it exactly to submit that frozen plan. Omit for direct submission with server-owned planning and pricing.'),
  request_id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional().describe('Stable Idempotency-Key for submission. Preserve the same key and inputs after uncertainty; never generate a new key to retry.')
}).strict().superRefine((value, ctx) => {
  if (value.dryRun !== true && !value.request_id) {
    ctx.addIssue({ code: 'custom', path: ['request_id'], message: 'request_id is required for a batch submission.' });
  }
});

const flatCreateSchema = z.object({
  source: z.enum(['text', 'image', 'cad', 'files']).describe('Input type: text prompt, one or more reference images, a CAD mesh with an optional reference image, or files: any mix of photos, 3D files and PDF datasheets, each 3D file with the purpose it serves.'),
  files: z.array(z.object({
    path: z.string().min(1).describe('Local path to a PNG/JPEG/WebP photo, a 3D file (GLB, glTF, OBJ, STL, PLY, FBX, STEP, IGES, USD) or a PDF datasheet.'),
    purpose: z.enum(['exact_geometry', 'shape_reference', 'unused']).describe('3D files only. exact_geometry keeps this shape (the CAD build, at most one); shape_reference guides a Mad Max build (GLB, STEP, OBJ, STL or PLY up to 96 MiB, and at most 96 MiB together with photos; non-GLB files are converted; needs mode=mad_max); unused leaves it out. Omit to let Palatial decide: a lone 3D file, or one that can only be built as-is, is exact_geometry; a GLB, STEP, OBJ, STL or PLY file sent with photos must be declared.').optional()
  }).strict()).min(1).max(60).describe('files source only: every input in one list. The 3D-file purposes decide the build route, with the same rules as the Palatial Dashboard.').optional(),
  name: assetName.describe('Asset name, 4-50 characters. Required for explicit/legacy creation; mode=auto can supply it.').optional(),
  description: z.string().trim().min(1).describe('What to build. The server owns the description length limit. Required for explicit/legacy creation or automatic text-only input; optional with automatic media.').optional(),
  workspace: z.string().regex(/^[a-fA-F0-9]{24}$/, 'Workspace must be a 24-character hex workspace ID.').describe('All sources: optional workspace ID; omit to use the API-key workspace.').optional(),
  engine: z.array(engine).min(1).max(3).default(['isaac_sim']).describe('All sources: simulator profiles; isaac_sim, mujoco, or newton; defaults to isaac_sim.').optional(),
  image_path: z.string().describe('Image: one PNG/JPEG/WebP input; CAD: optional PNG/JPEG/WebP reference for texture generation; use instead of views.').optional(),
  image_paths: z.array(z.string()).min(1).max(50).describe('Image: 1-50 photos for Parametric Low or a video build; Mad Max counts all inputs, including its generated specification, against the server-owned build budget. Uploaded as repeated file fields.').optional(),
  video_path: z.string().min(1).describe(`Image only: one MP4/MOV product video, at most 300 MiB and ${agentVideoMaxSeconds} seconds (${agentVideoMaxSeconds / 60} minutes). May accompany photos on any route; parameters must be empty. The server validates duration and video bytes.`).optional(),
  reference_mesh_path: z.string().min(1).describe('Text/image Mad Max only: optional scanned GLB, uploaded as reference_mesh. Counts as one input in the server-owned build budget, beside photos, video and the generated specification.').optional(),
  views: z.object({ front: z.string().describe('Image multiview: front PNG/JPEG/WebP path.').optional(), left: z.string().describe('Image multiview: left PNG/JPEG/WebP path.').optional(), back: z.string().describe('Image multiview: back PNG/JPEG/WebP path.').optional(), right: z.string().describe('Image multiview: right PNG/JPEG/WebP path.').optional() }).strict().describe('Image only: named views of one object; provide at least two.').optional(),
  reconstruct: z.boolean().describe('Legacy image option accepted by the API for compatibility. It does not generate views from one image or change how supplied views are processed.').optional(),
  mesh_path: z.string().describe('CAD only: path to the mesh file.').optional(),
  datasheet_path: z.string().describe('CAD only: optional PDF datasheet.').optional(),
  create_articulation: z.boolean().describe('All sources: create joints for moving parts such as doors or wheels.').optional(),
  enable_parts_segmentation: z.boolean().describe('All sources: split into rigid parts; false for one rigid mesh, true for separate parts.').optional(),
  run_simulation: z.boolean().describe('All sources: request physics validation.').optional(),
  body_type: z.enum(['rigid_bodies', 'soft_bodies', 'mixed_bodies']).describe('All sources: what the object is made to behave like. rigid_bodies is a solid object, soft_bodies deforms (cloth, garments, cable), mixed_bodies has both. Soft bodies simulate in Newton, so include newton in engine.').optional(),
  newton_solver: z.enum(['mujoco', 'style3D', 'vbd']).describe('All sources: Newton solver. Soft bodies accept only vbd; rigid bodies accept mujoco or style3D. Read only when engine includes newton.').optional(),
  repair_mesh: z.boolean().describe('All sources: close holes and fix bad geometry after generation.').optional(),
  replace_glass: z.boolean().describe('All sources: rebuild transparent or translucent parts as real glass. Set it for clear plastic, acrylic, resin, crystal, and lenses, not only for glass.').optional(),
  auto_scale: z.boolean().describe('All sources: scale the finished asset to the real-world size stated in the description.').optional(),
  mesh_quality: z.enum(['low', 'medium', 'high']).describe('Image and text only: mesh quality preset; not used for CAD.').optional(),
  collision_quality: z.enum(['low', 'medium', 'high', 'x_high', 'sdf']).describe('Image, text, and CAD: collision quality; sdf means signed-distance-field collision.').optional(),
  shape_model: z.enum(['auto', 'diffusion', 'parametric']).describe('Image and text only: auto lets Palatial select a supported generation route; diffusion is faster, cheaper, and better for organic shapes and accepts one image or named multiview inputs; parametric is controllable, better for articulation, and accepts up to 50 photos at Low effort; Mad Max uses the server-owned combined input budget, including its generated specification. Prefer mode for new requests.').optional(),
  effort: z.enum(['low', 'mad_max']).describe('Text/image Parametric mode or legacy shape_model=parametric: low is the default; mad_max researches and authors the model. CAD has no effort.').optional(),
  product_research: z.enum(['on', 'specs_only', 'off']).describe('Mad Max or any video build: on (default) researches the product and web photos; specs_only researches specifications without web photos; off skips web lookup. specs_only/off require uploaded photos or a video. With mode=parametric and effort=low it is opt-in: on or specs_only research the real product first (for example to find its real size; specs_only needs uploaded photos, and one engine), then build on the Low pipeline with your parameters except face_budget and collision_quality=x_high; off or omission keeps the direct Low build without research and needs no photos. shape_model=parametric without mode does not research at Low.').optional(),
  texture_model: z.literal('auto').describe('Image, text, and CAD: auto selects the supported texture model.').optional(),
  decimation: z.boolean().describe('Diffusion defaults to strict 100,000 faces; false disables reduction. CAD defaults to disabled. Parametric Low uses face_budget in parameters.').optional(),
  optimize_textures: z.boolean().describe('Image, text, and CAD: downscale oversized maps without upscaling smaller maps.').optional(),
  texture_max_resolution: z.union([z.literal(512), z.literal(1024), z.literal(2048), z.literal(4096), z.literal(8192)]).describe('Image, text, and CAD: maximum texture edge; smaller maps are never upscaled.').optional(),
  triangle_count: z.enum(['minimal', 'low', 'medium', 'high', 'x_high', 'auto']).describe('Image, text, and CAD: legacy triangle preset; fixed values become strict targets when decimation is enabled.').optional(),
  mesh_density: z.enum(['low', 'medium', 'high']).describe('Image, text, and CAD: density used when triangle_count is auto.').optional(),
  apply_textures: z.boolean().describe('CAD only: generate textures from the reference image.').optional(),
  regenerate_parts: z.boolean().describe('CAD only: split the supplied mesh into parts again instead of keeping the parts it already has.').optional(),
  keep_existing_textures: z.boolean().describe('CAD only: keep the textures the mesh already has. Incompatible with apply_textures=true.').optional(),
  keep_existing_shape: z.boolean().describe('CAD only: keep the shape and parts the mesh already has. Incompatible with regenerate_parts=true.').optional(),
  physics_validation_only: z.boolean().describe('CAD only: keep both the existing shape and the existing textures and run only collision, physics and validation. Incompatible with regenerate_parts=true and with apply_textures=true.').optional(),
  units: z.enum(['m', 'cm', 'mm', 'inch', 'feet']).describe('Text and direct-mesh CAD: source units; convert them once rather than guessing scale.').optional(),
  meters_per_unit: z.number().positive().finite().describe('Direct-mesh CAD only: exact meters represented by one source unit; alternative to named units.').optional(),
  up_direction: z.enum(['x', 'y', 'z']).describe('Text and non-USD CAD: source up axis.').optional(),
  texture_size: z.union([z.literal(2048), z.literal(4096), z.literal(8192)]).describe('Image, text, and CAD: texture size; 2048, 4096, or 8192.').optional(),
  decimation_mode: z.enum(['auto', 'strict']).describe('Image, text, and CAD: auto is quality-driven; strict requires exactly one explicit target.').optional(),
  decimation_target_faces: z.number().int().min(4).max(10000000).describe('Image, text, and CAD strict mode: maximum 4-10,000,000 faces; exclusive with ratio.').optional(),
  decimation_target_ratio: z.number().min(0.001).max(0.999).describe('Image, text, and CAD strict mode: retain 0.001-0.999 of source faces; mutually exclusive with face target.').optional()
}).strict();
const modeCreateSchema = flatCreateSchema.extend(modeFields(flatCreateSchema.shape));
export const createSchema = modeCreateSchema.superRefine(validateMode);
// The CLI/API client still reads existing request files. The advertised MCP
// surface uses modes, so agents never need to pick redundant legacy models.
const mcpCollisionQuality = z.enum(['auto', 'low', 'medium', 'high', 'sdf']).describe('Prefer auto. For Diffusion, Parametric Low and CAD this omits the API override, using its current medium default. Mad Max chooses proxies itself and accepts no build settings. Higher hull quality trades more collision detail for more work; sdf requests signed-distance-field collision.').optional();
const mcpNewtonSolver = z.enum(['mujoco', 'style3D']).describe('Rigid-body Newton solver, read only when engine includes newton.').optional();
const mcpParameters = modeCreateSchema.shape.parameters.unwrap()
  .omit({ body_type: true, replace_glass: true, auto_scale: true })
  .extend({ collision_quality: mcpCollisionQuality, newton_solver: mcpNewtonSolver })
  .describe('Route-specific settings for rigid assets. Diffusion: structure, mesh, decimation, texture, collision, validation and repair. Parametric Low: articulation, face_budget, collision_quality, run_simulation, optimize_textures and newton_solver; with product_research on or specs_only, all but face_budget. Mad Max and video: omit or use {}.').optional();
export const mcpCreateSchema = modeCreateSchema.omit({ shape_model: true, texture_model: true, body_type: true, replace_glass: true, auto_scale: true })
  .extend({ parameters: mcpParameters, collision_quality: mcpCollisionQuality, newton_solver: mcpNewtonSolver }).superRefine((p, ctx) => {
  validateMode(p, ctx);
  if (p.source !== 'cad' && p.source !== 'files' && !p.mode) ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Text/image MCP requests require mode: auto, diffusion, parametric, or mad_max.' });
});

// The public API does not yet accept the product's "auto" collision label.
// Preserve the server's default by omitting the override, rather than sending
// an invalid value or promising primitive selection on a hull-only route.
export function mcpCreateInput(input) {
  const p = { ...input, ...(input.parameters ? { parameters: { ...input.parameters } } : {}) };
  if (p.mode === 'auto') return p;
  if (p.collision_quality === 'auto') delete p.collision_quality;
  if (p.parameters?.collision_quality === 'auto') delete p.parameters.collision_quality;
  return p;
}

/** One create input other than a product video, and all files of one create request (inline and uploaded). */
export const createFileMaxBytes = 400 * 1024 ** 2;
export const createRequestMaxBytes = 400 * 1024 ** 2;
const createUploadTimeoutMs = 10 * 60000;
/** The Mad Max reference mesh and shape-guide limit the create routes enforce. */
const referenceMeshMaxBytes = 96 * 1024 ** 2;
/** Fields that take several files: their upload ids are always sent as a list. */
const repeatedFields = new Set(['file', 'files']);

const DIRECT_MESH_EXTENSIONS = new Set(['.obj', '.glb', '.gltf', '.stl', '.ply', '.fbx']);
const SHAPE_REFERENCE_EXTENSIONS = new Set(['.glb', '.step', '.stp', '.obj', '.stl', '.ply']);
const MODEL_EXTENSIONS = new Set(['.glb', '.gltf', '.obj', '.stl', '.ply', '.fbx', '.dae', '.3ds', '.step', '.stp', '.iges', '.igs', '.usd', '.usdz']);
const AXIS_ONLY_CAD_EXTENSIONS = new Set(['.step', '.stp', '.iges', '.igs']);
const SOURCE_AUTHORED_CAD_EXTENSIONS = new Set(['.usd', '.usda', '.usdc', '.usdz']);

export function validateCreate(input) {
  if (input && typeof input === 'object' && String(input.shape_model).toLowerCase() === 'mad_max') {
    throw new Error('mad_max is a generation route reported on finished assets (generationAgent), not a shape_model. To request it, send shape_model=parametric with effort=mad_max.');
  }
  const p = createSchema.parse(input);
  if (p.mode === 'auto') return p;
  const { model, effort } = createRoute(p);
  const settings = p.parameters || p;
  const views = Object.entries(p.views || {}).filter(([, file]) => file);
  if (p.source === 'files') {
    if (!p.files?.length) throw new Error('source=files requires files.');
    const perType = ['image_path', 'image_paths', 'views', 'mesh_path', 'datasheet_path', 'reference_mesh_path'].filter(field => p[field] !== undefined);
    if (perType.length) throw new Error(`source=files takes every input in files; remove ${perType.join(', ')}.`);
    const names = p.files.map(file => path.basename(file.path));
    if (new Set(names).size !== names.length) throw new Error('Files in files must have distinct file names.');
    for (const file of p.files) {
      const ext = path.extname(file.path).toLowerCase();
      if (file.purpose && !MODEL_EXTENSIONS.has(ext)) throw new Error(`Only 3D files take a purpose; ${path.basename(file.path)} is not one.`);
      if (file.purpose === 'shape_reference' && !SHAPE_REFERENCE_EXTENSIONS.has(ext)) throw new Error('A shape_reference must be a GLB, STEP, OBJ, STL or PLY file.');
    }
    return p;
  }
  if (p.files) throw new Error('files is accepted only with source=files.');
  if (p.source === 'text' && (p.image_path || p.image_paths || views.length || p.mesh_path || p.datasheet_path || p.video_path)) throw new Error('Text generation does not accept input files except a Mad Max reference_mesh_path.');
  if (p.video_path && p.source !== 'image') throw new Error('video_path is accepted only for image input.');
  if (p.reference_mesh_path && (p.source === 'cad' || model !== 'parametric' || effort !== 'mad_max')) throw new Error('reference_mesh_path is accepted only for text/image Mad Max.');
  if (effort === 'mad_max' && (p.engine || ['isaac_sim']).length !== 1) throw new Error('Mad Max accepts exactly one target engine.');
  // A researched Low build starts on the same research path as Mad Max, which takes one engine.
  const researchedLow = p.mode === 'parametric' && effort === 'low' && !p.video_path && ['on', 'specs_only'].includes(p.product_research);
  if (researchedLow && (p.engine || ['isaac_sim']).length !== 1) throw new Error('Parametric Low with product_research accepts exactly one target engine.');
  if (p.source !== 'cad' && p.apply_textures !== undefined) throw new Error('apply_textures is accepted only for CAD input.');
  // The reuse flags decide what NOT to rebuild from a mesh the user supplied,
  // so they mean nothing where there is no supplied mesh.
  const cadOnlyReuse = ['regenerate_parts', 'keep_existing_textures', 'keep_existing_shape', 'physics_validation_only'];
  if (p.source !== 'cad') {
    const offered = cadOnlyReuse.filter((field) => p[field] !== undefined);
    if (offered.length) throw new Error(`${offered.join(' and ')} ${offered.length > 1 ? 'are' : 'is'} accepted only for CAD input.`);
  }
  // Keeping the existing shape and rebuilding its parts are opposite requests.
  if (p.regenerate_parts === true && p.keep_existing_shape === true) throw new Error('keep_existing_shape and regenerate_parts=true ask for opposite things. Choose one.');
  if (p.regenerate_parts === true && p.physics_validation_only === true) throw new Error('physics_validation_only keeps the existing shape, so it cannot be combined with regenerate_parts=true.');
  // Both of these turn texture generation off, so asking for textures too is contradictory.
  if (p.apply_textures === true && p.keep_existing_textures === true) throw new Error('keep_existing_textures turns texture generation off, so it cannot be combined with apply_textures=true.');
  if (p.apply_textures === true && p.physics_validation_only === true) throw new Error('physics_validation_only keeps the existing textures, so it cannot be combined with apply_textures=true.');
  // The API silently coerces a solver the body type cannot use. An agent that
  // asked for one and quietly got another has no way to notice, so refuse the
  // pair instead and name the value that body type accepts.
  if (settings.body_type === 'soft_bodies' && settings.newton_solver && settings.newton_solver !== 'vbd') throw new Error('Soft bodies accept only newton_solver=vbd.');
  if (settings.body_type === 'rigid_bodies' && settings.newton_solver === 'vbd') throw new Error('vbd is the soft-body solver. Rigid bodies accept newton_solver=mujoco or style3D.');
  const imageInputs = Number(Boolean(p.image_path)) + Number(Boolean(p.image_paths)) + Number(views.length > 0);
  if (p.source === 'image' && !imageInputs && !p.video_path) throw new Error('Image generation requires image_path, image_paths, named views, or video_path.');
  if (p.source === 'image' && model !== 'parametric' && !p.video_path && imageInputs !== 1) throw new Error('Diffusion requires image_path or named views without mixing them.');
  if (p.source === 'image' && model !== 'parametric' && !p.video_path && views.length && views.length < 2) throw new Error('Multiview requires at least two views of the same object.');
  if (p.source === 'image' && p.image_paths && model !== 'parametric' && !p.video_path) throw new Error('image_paths is supported only with Parametric or a video.');
  const photos = Number(Boolean(p.image_path)) + (p.image_paths?.length || 0) + views.length;
  // One researched build takes 16 inputs: the generated specification fills one, and a Mad Max
  // reference mesh and video one each; photos take the rest. Research reads at most as many.
  const researchedPhotos = 15 - (effort === 'mad_max' ? Number(Boolean(p.reference_mesh_path)) + Number(Boolean(p.video_path)) : 0);
  const photoLimit = effort === 'mad_max' || researchedLow ? researchedPhotos : 50;
  if (p.source === 'image' && photos > photoLimit) throw new Error(`This route accepts at most ${photoLimit} photos${[p.reference_mesh_path && 'a reference mesh', effort === 'mad_max' && p.video_path && 'a video'].filter(Boolean).join(' and ').replace(/^(?=.)/, ' with ')}.`);
  if (p.source !== 'image' && p.reconstruct !== undefined) throw new Error('reconstruct is accepted only for image input.');
  if (p.reconstruct !== undefined && effort === 'mad_max') throw new Error('The legacy reconstruct option is not accepted with mad_max effort.');
  if (p.source === 'image' && ['auto', 'diffusion'].includes(p.shape_model) && views.length > 4) throw new Error('auto and diffusion accept a single image or up to four named views.');
  if (p.source === 'image' && (p.mesh_path || p.datasheet_path)) throw new Error('mesh_path and datasheet_path are only accepted for CAD.');
  if (p.source === 'cad' && (!p.mesh_path || p.image_paths || views.length)) throw new Error('CAD requires mesh_path; image_path is optional, and image_paths and named views are not accepted.');
  if (p.source === 'cad' && (p.mesh_quality || p.shape_model || p.effort)) throw new Error('mesh_quality, shape_model, and effort are not used for CAD input.');
  if (p.effort && model !== 'parametric') throw new Error('effort applies to shape_model=parametric or mode=parametric only.');
  // A narrowed mode builds only from the uploaded images, so it needs the one
  // route that researches and a request that carries images. Anywhere else the
  // API would accept it and do nothing, which an agent could not notice.
  // With mode=parametric, Low researches on request; off there is the direct Low build. The flat
  // shape (shape_model=parametric without mode) never researches at Low, so the API ignores it there.
  const lowResearchOffered = p.mode === 'parametric' && effort === 'low' && !p.video_path;
  if (p.product_research && !p.mode && model === 'parametric' && effort === 'low' && !p.video_path) throw new Error('product_research on Parametric Low needs mode=parametric; shape_model=parametric at Low effort does not research.');
  if (p.product_research && p.product_research !== 'on' && !(lowResearchOffered && p.product_research === 'off')) {
    if (effort !== 'mad_max' && !p.video_path && !lowResearchOffered) throw new Error('product_research applies to effort=mad_max, mode=parametric with effort=low, or a video; other routes do not research.');
    if (!photos && !p.video_path) throw new Error(`product_research=${p.product_research} builds only from uploaded images or video, so it needs source=image with photos or a video.`);
  }
  if (p.source !== 'cad' && p.meters_per_unit !== undefined) throw new Error('meters_per_unit is accepted only for direct-mesh CAD input.');
  if (p.source === 'image' && (p.units || p.up_direction)) throw new Error('units and up_direction are not accepted for image input; include requested dimensions and orientation in the description.');
  if (p.source === 'cad' && !p.image_path && p.apply_textures === true) throw new Error('apply_textures=true requires a CAD reference image_path.');
  if (p.source === 'cad') {
    const extension = path.extname(p.mesh_path).toLowerCase();
    // A direct mesh without a reference image can stay untextured, but an
    // explicit keep-existing promise still needs authored appearance evidence.
    // Only GLB can carry embedded texture bytes that the API will inspect.
    if (DIRECT_MESH_EXTENSIONS.has(extension) && extension !== '.glb') {
      const keeping = (p.image_path && p.apply_textures === false) || p.keep_existing_textures === true || p.physics_validation_only === true;
      if (keeping) throw new Error('This direct mesh cannot preserve an authored appearance from a single upload. Use a GLB with embedded textures, supply USD/STEP/IGES, or let textures be generated.');
    }
    if (DIRECT_MESH_EXTENSIONS.has(extension)) {
      if ((!p.units && p.meters_per_unit === undefined) || !p.up_direction) throw new Error('OBJ, GLB, GLTF, STL, PLY, and FBX inputs require up_direction and either units or meters_per_unit.');
      if (p.units && p.meters_per_unit !== undefined) {
        const namedScale = { m: 1, cm: 0.01, mm: 0.001, inch: 0.0254, feet: 0.3048 }[p.units];
        if (namedScale !== p.meters_per_unit) throw new Error('units and meters_per_unit conflict; choose one source scale.');
      }
    } else if (AXIS_ONLY_CAD_EXTENSIONS.has(extension)) {
      if (!p.up_direction) throw new Error('STEP and IGES inputs require up_direction.');
      if (p.units) throw new Error('STEP and IGES inputs carry canonical scale through conversion; omit units and provide up_direction only.');
      if (p.meters_per_unit !== undefined) throw new Error('STEP and IGES inputs carry canonical scale; omit meters_per_unit.');
    } else if (SOURCE_AUTHORED_CAD_EXTENSIONS.has(extension)) {
      if (p.units || p.up_direction || p.meters_per_unit !== undefined) throw new Error('USD inputs use authored stage units and up-axis metadata; omit units, meters_per_unit, and up_direction.');
    } else {
      throw new Error('Unsupported CAD format. Use OBJ, GLB, GLTF, STL, PLY, FBX, STEP, STP, IGES, IGS, USD, USDA, USDC, or USDZ.');
    }
  }
  const targets = Number(settings.decimation_target_faces !== undefined) + Number(settings.decimation_target_ratio !== undefined);
  if ((settings.decimation_mode === 'strict' && targets !== 1) || (settings.decimation_mode !== 'strict' && targets)) throw new Error('Strict decimation requires exactly one target; targets are not accepted in other modes.');
  if (model === 'parametric' && settings.decimation_mode === 'strict') {
    if (settings.decimation_target_ratio !== undefined) throw new Error('PARAMETRIC_DECIMATION_REQUIRES_FACE_TARGET: use an absolute face budget.');
    if (settings.decimation_target_faces < 2000 || settings.decimation_target_faces > 200000) throw new Error('PARAMETRIC_FACE_BUDGET_UNSUPPORTED: use 2,000-200,000 faces.');
  }
  return p;
}

export function statusValue(record) {
  return typeof record?.status === 'string' ? record.status : record?.status?.status;
}

/**
 * Public generation route published on asset reads. The API reports how a
 * finished asset was built as `generationAgent`: `diffusion`, `parametric`,
 * or `mad_max`. It is a read-side label. It is not a `shape_model` value:
 * `shape_model` accepts `auto`, `diffusion`, or `parametric`, and a Mad Max
 * build is requested with `shape_model: parametric` plus `effort: mad_max`.
 */
export const PUBLIC_GENERATION_ROUTES = Object.freeze(['diffusion', 'parametric', 'mad_max']);
export function generationRoute(record) {
  const value = record?.generationAgent ?? record?.generation_agent;
  return typeof value === 'string' && PUBLIC_GENERATION_ROUTES.includes(value) ? value : null;
}
export function createOptionsForRoute(route) {
  if (route === 'mad_max') return { shape_model: 'parametric', effort: 'mad_max' };
  if (route === 'parametric' || route === 'diffusion') return { shape_model: route };
  return {};
}

function safeMessage(error, secret) {
  let message = error instanceof Error ? error.message : 'Palatial request failed.';
  if (secret) message = message.split(secret).join('[REDACTED]');
  return message.replace(/https?:\/\/[^\s"']+/g, raw => {
    try { const url = new URL(raw); return url.origin + url.pathname; } catch { return '[URL]'; }
  });
}

// Only the API's structured `{ code, message }` error is surfaced, bounded and
// redacted; any other response body stays out of the error.
function apiErrorDetail(body, secret) {
  if (!body || typeof body !== 'object') return '';
  const message = Array.isArray(body.message) ? body.message.join('; ') : body.message;
  if (typeof message !== 'string' || !message.trim()) return '';
  const code = typeof body.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(body.code) ? `${body.code}: ` : '';
  return ` ${safeMessage(new Error(code + message), secret).replace(/\s+/g, ' ').trim().slice(0, 500)}`;
}

function safeBillingValue(value, secret) {
  if (typeof value === 'string') return safeMessage(new Error(value), secret);
  if (Array.isArray(value)) return value.map(item => safeBillingValue(item, secret));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, /api.?key|authorization|password|secret|cookie|signature|access.?token|refresh.?token|credential/i.test(key) ? '[REDACTED]' : safeBillingValue(item, secret)
  ]));
  return value;
}

// Keep additive billing fields, including in batch/detail responses, without
// altering unrelated media URLs that callers may need to access their asset.
function sanitizeBillingFields(value, secret) {
  if (Array.isArray(value)) return value.map(item => sanitizeBillingFields(item, secret));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    ['billing', 'warnings'].includes(key) ? safeBillingValue(item, secret) : sanitizeBillingFields(item, secret)
  ]));
}

function billingMetadata(record) {
  return {
    ...(record?.billing && typeof record.billing === 'object' && !Array.isArray(record.billing) ? { billing: record.billing } : {}),
    ...(Array.isArray(record?.warnings) ? { warnings: record.warnings } : {})
  };
}

function creditGuidance(dashboardUrl, assetId) {
  return {
    reason: 'insufficient_credits',
    message: 'Top up the shared organization/workspace balance in the Palatial dashboard so the net balance is above zero. Posted credits cover debt first; a credit-paused job resumes automatically on the same asset once its net balance is positive. Keep its asset ID and poll it; do not create a replacement or retry generation automatically.',
    dashboard_url: dashboardUrl,
    ...(assetId ? { resume_asset_id: assetId } : {})
  };
}

function checkpointGuidance(dashboardUrl, assetId) {
  return {
    reason: 'stage_checkpoint',
    message: 'Paused between stages; Palatial continues automatically within about a minute while the balance is above 0. Keep polling the same asset; do not reprocess or create.',
    dashboard_url: dashboardUrl,
    ...(assetId ? { resume_asset_id: assetId } : {})
  };
}

function rejectedCreditGuidance(record, dashboardUrl, isCreate) {
  const required = record?.tokens?.required;
  if (Number.isFinite(required)) {
    const balance = Number.isFinite(record?.tokens?.balance) ? record.tokens.balance : undefined;
    const shortfall = Number.isFinite(record?.tokens?.shortfall)
      ? record.tokens.shortfall
      : Number.isFinite(balance) ? Math.max(0, required - balance) : undefined;
    const requirement = `the route minimum of ${required} tokens${Number.isFinite(shortfall) ? ` (${shortfall} short)` : ''}`;
    return {
      reason: 'insufficient_tokens',
      message: `Nothing was created. Add tokens so the balance meets ${requirement}, then submit once.`,
      dashboard_url: dashboardUrl
    };
  }
  const mode = record.billingMode ?? record.billing?.mode;
  const postpaid = mode ? mode === 'postpaid_stage_v1'
    : record.reason === 'insufficient_credits' || record.code === 'insufficient_credits';
  if (postpaid && !isCreate) return creditGuidance(dashboardUrl);
  if (isCreate) return {
    reason: postpaid ? 'insufficient_credits' : 'insufficient_tokens',
    message: 'Nothing was created. Top up the shared organization/workspace balance in the Palatial dashboard so the net balance is above zero and meets the server admission requirement, then submit once. Do not retry generation automatically.',
    dashboard_url: dashboardUrl
  };
  return {
    reason: 'insufficient_tokens',
    message: 'Check the required credits and shortfall returned by the server, and replenish the balance in the Palatial dashboard to meet that requirement. Inspect the asset before requesting a retry; do not retry generation automatically.',
    dashboard_url: dashboardUrl
  };
}

function billingPause(record, dashboardUrl, assetId) {
  if (record?.billing_guidance !== undefined) return {};
  const reason = record?.billing?.pauseReason
    ?? record?.pauseReason
    ?? record?.status?.pauseReason
    ?? record?.status?.billing?.pauseReason
    ?? record?.run?.billing?.pauseReason
    ?? record?.run?.pauseReason
    ?? record?.run?.billingPauseReason;
  if (reason === 'insufficient_credits') return { billing_guidance: creditGuidance(dashboardUrl, assetId) };
  const billing = record?.billing ?? record?.status?.billing ?? record?.run?.billing;
  const awaitingContinue = record?.run?.awaitingContinue === true;
  const isPostpaidCheckpoint = awaitingContinue
    && billing?.mode === 'postpaid_stage_v1'
    && billing?.paused === false
    && reason == null;
  return isPostpaidCheckpoint
    ? { billing_guidance: checkpointGuidance(dashboardUrl, assetId) }
    : {};
}

function addBillingGuidance(value, dashboardUrl, assetId) {
  if (Array.isArray(value)) {
    return value.map(item => addBillingGuidance(item, dashboardUrl, item?.id ?? item?.asset_id ?? assetId));
  }
  if (!value || typeof value !== 'object') return value;
  const guidance = billingPause(value, dashboardUrl, assetId);
  let result = guidance.billing_guidance ? { ...value, ...guidance } : value;
  if (Array.isArray(value.data) || Array.isArray(value.statuses)) result = { ...result };
  if (Array.isArray(value.data)) result.data = value.data.map(item => addBillingGuidance(item, dashboardUrl, item?.id ?? item?.asset_id ?? assetId));
  if (Array.isArray(value.statuses)) result.statuses = value.statuses.map(item => addBillingGuidance(item, dashboardUrl, item?.id ?? item?.asset_id ?? assetId));
  return result;
}

export class PalatialApiError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'PalatialApiError';
    Object.assign(this, details);
  }

  toJSON() {
    const fields = ['http_status', 'code', 'retryable', 'correlationId', 'reason', 'hint', 'remedy', 'assetId', 'asset_id', 'request_id', 'earlier_outcome', 'last_http_status', 'last_code', 'turn_sends', 'receipt_file', 'billingMode', 'tokens', 'billing', 'warnings', 'billing_guidance', 'next_message', 'expected_head', 'operation_id', 'status_url'];
    return { message: this.message, ...Object.fromEntries(fields.filter(key => this[key] !== undefined).map(key => [key, this[key]])) };
  }
}

function errorWithContext(error, context, secret) {
  const message = safeMessage(error, secret) + context;
  if (error instanceof PalatialApiError) { error.message = message; return error; }
  const result = new Error(message);
  if (error.status !== undefined) result.status = error.status;
  for (const key of ['operation_id', 'status_url']) if (error[key] !== undefined) result[key] = error[key];
  return result;
}

async function sha256File(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

/** Keeps a response's Retry-After on the error, for callers that decide whether to resend. */
function withRetryAfter(error, header) {
  if (header !== null) Object.defineProperty(error, 'retryAfter', { value: header, enumerable: false });
  return error;
}

export class PalatialClient {
  constructor({ apiKey, baseUrl = DEFAULT_API_URL, fetchImpl = fetch, allowHttpForTests = false, timeoutMs = 30000, autoTimeoutMs = 180000, maxDownloadBytes = 2 * 1024 ** 3, receiptDir = process.env.PALATIAL_STATE_DIR || path.join(homedir(), '.local', 'state', 'palatial-agent'), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), hostTimeoutMs, hostMarginMs, now, operationTimeoutMs = 60 * 60000 } = {}) {
    if (!apiKey?.trim()) throw new Error('Missing Palatial API key.');
    this.apiKey = apiKey.trim();
    this.base = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    if (this.base.username || this.base.password || this.base.search || this.base.hash) throw new Error('API URL must not contain credentials, query parameters, or a fragment.');
    if (this.base.protocol !== 'https:' && !(allowHttpForTests && ['localhost', '127.0.0.1', '[::1]'].includes(this.base.hostname) && this.base.protocol === 'http:')) throw new Error('Palatial API requires HTTPS.');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.autoTimeoutMs = autoTimeoutMs;
    this.maxDownloadBytes = maxDownloadBytes;
    this.receiptDir = receiptDir;
    this.sleep = sleep;
    // How long one call waits for a long operation it started (202 + status_url) before reporting it still running.
    this.operationTimeoutMs = operationTimeoutMs;
    // A verified host tool-call limit (or a library caller's outer deadline) enables automatic Agent
    // turn recovery; without one each turn is sent once. See agent-turn.js.
    this.hostTimeoutMs = configuredHostTimeoutMs(hostTimeoutMs);
    if (hostMarginMs !== undefined) this.hostMarginMs = hostMarginMs;
    if (now) this.now = now;
  }

  async request(route, { method = 'GET', body, json, binaryBody, uploadBody, raw = false, idempotencyKey, timeoutMs = this.timeoutMs, signal, structuredErrors = false, respondAsync = false, onAccepted } = {}) {
    const url = new URL(route, this.base);
    if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) throw new Error('Request is outside the configured API.');
    const headers = { 'x-api-key': this.apiKey, Accept: 'application/json' };
    if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;
    // A route that can take longer than the edge allows answers 202 + status_url instead; routes without it ignore the header.
    if (respondAsync) headers.Prefer = 'respond-async';
    if (uploadBody) { headers['Content-Type'] = uploadBody.contentType; headers['Content-Length'] = String(uploadBody.length); }
    else if (binaryBody !== undefined) { headers['Content-Type'] = 'application/octet-stream'; headers['Content-Length'] = String(binaryBody.byteLength); }
    else if (json !== undefined || (body && !(body instanceof FormData))) headers['Content-Type'] = 'application/json';
    let response;
    const transfer = uploadBody ? progressUpload(uploadBody.body, uploadBody) : undefined;
    try {
      try {
        response = await this.fetch(url, { method, headers, body: transfer ? transfer.body : binaryBody !== undefined ? binaryBody : json !== undefined ? json : body instanceof FormData ? body : body ? JSON.stringify(body) : undefined, redirect: raw ? 'manual' : 'error', signal: transfer?.signal || signal || (timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs)), ...(transfer ? { duplex: 'half' } : {}) });
      } catch (error) {
        const uncertain = method !== 'GET' ? ' The server may have accepted the request. Check your workspace before submitting again; this client does not retry mutations.' : '';
        throw Object.assign(new Error(safeMessage(error, this.apiKey) + uncertain), { transport: true });
      }
      if (raw && response.status >= 300 && response.status < 400) return response;
      if (!response.ok) {
        const preserveStructuredError = structuredErrors || route === 'assets/create/auto';
        let payload;
        if (response.status < 500 || preserveStructuredError) {
          try { payload = await response.json(); } catch { /* Non-JSON errors use the generic fallback. */ }
        }
        throw this.apiError(response.status, payload, response.headers.get('retry-after'), { method, route, structuredErrors });
      }
      if (raw) return response;
      let payload;
      try { payload = sanitizeBillingFields(await response.json(), this.apiKey); } catch { throw Object.assign(new Error('Palatial returned an invalid JSON response. For a create request, inspect your workspace before submitting again.'), { invalidResponse: true }); }
      if (respondAsync && response.status === 202 && typeof payload?.operation?.status_url === 'string') {
        return await this.awaitOperation(payload, response.headers.get('retry-after'), { method, route, structuredErrors, onAccepted });
      }
      return payload;
    } finally { transfer?.close(); }
  }

  /** The Error a refused request (or a failed operation's stored error envelope) is surfaced as. */
  apiError(status, payload, retryAfter, { method = 'GET', route = '', structuredErrors = false } = {}) {
    const preserveStructuredError = structuredErrors || route === 'assets/create/auto';
    const reason = { 400: 'Invalid request', 401: 'Invalid or expired API key', 403: 'Access denied or insufficient credits', 404: 'Asset or workspace not found', 409: 'Request conflicts with asset state', 429: 'Rate limit reached' }[status] || 'Service request failed';
    if ([402, 403, 409].includes(status)) {
      const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      const errorDetails = body.error && typeof body.error === 'object' && !Array.isArray(body.error) ? body.error : {};
      const nestedDetails = errorDetails.details && typeof errorDetails.details === 'object' && !Array.isArray(errorDetails.details) ? errorDetails.details : {};
      const record = { ...body, ...errorDetails, ...nestedDetails };
      if (['insufficient_tokens', 'insufficient_credits'].includes(record.code)) {
        const metadata = safeBillingValue(billingMetadata(record), this.apiKey);
        const guidance = rejectedCreditGuidance(record, this.base.origin, route === 'assets/create' || route.startsWith('assets/create/'));
        const tokens = Object.fromEntries(['balance', 'required', 'shortfall']
          .filter(key => Number.isFinite(record.tokens?.[key]) && (key === 'balance' || record.tokens[key] >= 0))
          .map(key => [key, record.tokens[key]]));
        return withRetryAfter(new PalatialApiError(`Insufficient credits (HTTP ${status}). ${guidance.message}`, {
          // Routes with structured errors keep the server's own refusal reason; billing_guidance.reason still names the credit kind.
          http_status: status, code: record.code,
          reason: structuredErrors && typeof record.reason === 'string' && /^[a-z0-9_]{1,64}$/.test(record.reason) ? record.reason : guidance.reason,
          ...(typeof record.billingMode === 'string' ? { billingMode: safeBillingValue(record.billingMode, this.apiKey) } : {}),
          ...(Object.keys(tokens).length ? { tokens } : {}),
          ...metadata, billing_guidance: guidance
        }), retryAfter);
      }
    }
    const detail = status < 500 || preserveStructuredError ? apiErrorDetail(payload, this.apiKey) : '';
    if (preserveStructuredError && typeof payload?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(payload.code)) {
      return withRetryAfter(new PalatialApiError(`${reason} (HTTP ${status}).${detail}`, {
        http_status: status, code: payload.code,
        ...(typeof payload.retryable === 'boolean' ? { retryable: payload.retryable } : {}),
        ...(typeof payload.correlationId === 'string' && /^[A-Za-z0-9._:-]{1,192}$/.test(payload.correlationId) ? { correlationId: payload.correlationId } : {}),
        ...(typeof payload.hint === 'string' ? { hint: safeMessage(new Error(payload.hint), this.apiKey).slice(0, 2000) } : {}),
        ...(typeof payload.remedy === 'string' ? { remedy: safeMessage(new Error(payload.remedy), this.apiKey).slice(0, 2000) } : {}),
        ...(typeof payload.assetId === 'string' && assetIdSchema.safeParse(payload.assetId).success ? { assetId: payload.assetId, asset_id: payload.assetId } : {}),
        ...(typeof payload.reason === 'string' && /^[a-z0-9_]{1,64}$/.test(payload.reason) ? { reason: payload.reason } : {}),
        ...(typeof payload.expected_head === 'string' && /^sha256:[a-f0-9]{64}$/.test(payload.expected_head) ? { expected_head: payload.expected_head } : {}),
        ...(payload.next_message && typeof payload.next_message === 'object' && !Array.isArray(payload.next_message) ? { next_message: safeBillingValue(payload.next_message, this.apiKey) } : {})
      }), retryAfter);
    }
    const error = new Error(`${reason} (HTTP ${status}).${detail}${method !== 'GET' && status >= 500 ? ' Submission outcome is uncertain; inspect your workspace before retrying.' : ''}`);
    error.status = status;
    return withRetryAfter(error, retryAfter);
  }

  /**
   * Waits for an operation this client started (202 + status_url) and answers what the synchronous
   * route would have: the operation's result, or the error it failed with. The 202 proves the server
   * accepted the request, so anything else that ends the wait (a refused or lost status read, a missing
   * result, the deadline) is an unknown outcome carrying the operation's ids, never a refusal. Status
   * reads are GETs and may repeat; the start itself is never resent.
   */
  async awaitOperation(started, retryAfter, { method, route, structuredErrors, onAccepted } = {}) {
    const { operation: first, replayed: _replayed, ...domain } = started;
    const statusUrl = first.status_url;
    const ids = {
      ...(typeof first.id === 'string' ? { operation_id: first.id } : {}), status_url: statusUrl,
      ...Object.fromEntries(Object.entries(domain).filter(([key, value]) => /^(asset_?id|id|scene_id)$/i.test(key) && typeof value === 'string' && value.length <= 128))
    };
    const unknown = (code, message) => new PalatialApiError(`${message} The request was accepted and was not resubmitted; inspect your workspace (operation ${ids.operation_id ?? 'unknown'}) before submitting again.`, { code, ...ids });
    if (onAccepted) await onAccepted(ids);
    let operation = first;
    const clock = () => (this.now ? this.now() : Date.now());
    const budget = this.hostTimeoutMs ? Math.min(this.operationTimeoutMs, Math.max(this.hostTimeoutMs - 10000, 0)) : this.operationTimeoutMs;
    const deadline = clock() + budget;
    let failedReads = 0;
    for (;;) {
      if (operation?.state === 'succeeded') {
        if (operation.result === undefined || operation.result === null) throw unknown('OPERATION_RESULT_MISSING', 'The operation finished without a result.');
        return sanitizeBillingFields(operation.result, this.apiKey);
      }
      if (operation?.state === 'failed') {
        const envelope = operation.error && typeof operation.error === 'object' ? operation.error : {};
        const status = Number.isInteger(envelope.statusCode) && envelope.statusCode >= 400 && envelope.statusCode < 600 ? envelope.statusCode : 500;
        // The same error the synchronous route would have thrown, plus the operation's ids.
        throw Object.assign(this.apiError(status, envelope, null, { method, route, structuredErrors }), ids);
      }
      if (operation?.state === 'cancelled') throw new PalatialApiError('The operation was cancelled before it finished.', { code: 'OPERATION_CANCELLED', ...ids });
      const seconds = Number(retryAfter);
      const wait = Math.min(Math.max(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 2000, 500), 60000);
      if (clock() + wait > deadline) throw unknown('OPERATION_STILL_RUNNING', `The operation is still running after ${Math.round(budget / 1000)} s.`);
      await this.sleep(wait);
      try {
        const response = await this.request(statusUrl, { raw: true, structuredErrors: true });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => {});
          throw Object.assign(new Error(`Status read answered HTTP ${response.status}.`), { transport: true });
        }
        operation = await response.json();
        retryAfter = response.headers.get('retry-after');
        failedReads = 0;
      } catch (error) {
        const status = error?.http_status ?? error?.status;
        const transient = error?.transport || error instanceof SyntaxError || ['TimeoutError', 'AbortError'].includes(error?.name) || status === 429 || (status >= 500 && status < 600);
        if (!transient || ++failedReads > 5) throw unknown('OPERATION_OUTCOME_UNKNOWN', `Its status could not be read (${safeMessage(error, this.apiKey).slice(0, 200)}).`);
        retryAfter = error?.retryAfter ?? null;
      }
    }
  }

  createScene(input) { return createScene(this, input); }
  createAuto(input) { return createAuto(this, input); }
  /** Reads a scene, including `next_message` (what a message sent now would do). */
  getScene(sceneId) { return getScene(this, sceneId); }
  /** Sends `{ text, requestId?, confirmSpend?, expectedHead?, regenerateObjects? }` to a scene; see messageScene in scenes.js. */
  messageScene(sceneId, input) { return messageScene(this, sceneId, input); }
  /** @deprecated Lists through the legacy listing route; keep the scene_id returned by createScene instead. */
  listScenes(input) { return listScenes(this, input); }
  /** @deprecated Use messageScene. */
  answerScene(input) { return answerScene(this, input); }
  cancelScene(sceneId) { return cancelScene(this, sceneId); }
  /** @deprecated Use messageScene. */
  recoverScene(input) { return recoverScene(this, input); }
  /** @deprecated Use messageScene with confirmSpend. */
  retrySceneStart(input) { return retrySceneStart(this, input); }
  downloadScene(input) { return downloadScene(this, input); }
  downloadDraftViews(input) { return downloadDraftViews(this, input); }

  async doctor() {
    const workspaces = await this.request('workspaces');
    const items = Array.isArray(workspaces) ? workspaces : Array.isArray(workspaces?.data) ? workspaces.data : undefined;
    return { authenticated: true, creation_authorization: 'not_verified', api_origin: this.base.origin, ...(items ? { workspace_count: items.length } : {}), message: 'Read-only connectivity check passed. Creating assets also requires workspace owner context and credits; this check does not verify those permissions.' };
  }

  async create(input) {
    const p = validateCreate(input);
    if (p.mode === 'auto') return this.createAuto(automaticCreateInput(p));
    const { source, image_path, image_paths, views, mesh_path, datasheet_path, video_path, reference_mesh_path, files, ...parameters } = p;
    const requestId = randomUUID();
    let body = parameters;
    if (source !== 'text' || reference_mesh_path) {
      body = new FormData();
      for (const [key, value] of Object.entries(parameters)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value]) body.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item));
      }
      // Every file is checked before any byte moves; the body is assembled once the transport is chosen.
      const inputs = [];
      const addFile = async (field, filename, kind) => {
        // Inline and uploaded files read the same file: a link is followed once, here.
        const name = path.basename(path.resolve(filename));
        const absolute = await realpath(path.resolve(filename));
        const ext = path.extname(name).toLowerCase();
        if (kind === 'image' && !['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) throw new Error('Reference images must be PNG, JPEG, or WebP.');
        if (kind === 'pdf' && ext !== '.pdf') throw new Error('Datasheets must be PDF.');
        if (kind === 'video' && !['.mp4', '.mov'].includes(ext)) throw new Error('Product videos must be MP4 or MOV.');
        if (kind === 'reference_mesh' && ext !== '.glb') throw new Error('Mad Max reference meshes must be GLB.');
        if (kind === 'any' && !['.png', '.jpg', '.jpeg', '.webp', '.pdf'].includes(ext) && !MODEL_EXTENSIONS.has(ext)) throw new Error(`${name} is not a supported input: use a PNG/JPEG/WebP photo, a 3D file, or a PDF.`);
        const info = await stat(absolute);
        const [maxBytes, label] = kind === 'video' ? [agentVideoMaxBytes, '300 MiB'] : kind === 'reference_mesh' ? [referenceMeshMaxBytes, '96 MiB'] : [createFileMaxBytes, '400 MiB'];
        if (!info.isFile() || info.size === 0 || info.size > maxBytes) throw new Error(`Input must be a nonempty regular file of at most ${label}.`);
        const type = ext === '.png' ? 'image/png' : ['.jpg', '.jpeg'].includes(ext) ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.pdf' ? 'application/pdf' : ext === '.mp4' ? 'video/mp4' : ext === '.mov' ? 'video/quicktime' : 'application/octet-stream';
        inputs.push({ field, absolute, name, type, size: info.size });
      };
      if (source === 'image') {
        if (image_path) await addFile('file', image_path, 'image');
        if (image_paths) for (const filename of image_paths) await addFile('file', filename, 'image');
        for (const [view, file] of Object.entries(views || {})) if (file) await addFile(view, file, 'image');
        if (video_path) await addFile('video', video_path, 'video');
      } else if (source === 'cad') {
        await addFile('mesh', mesh_path, 'mesh');
        if (image_path) await addFile('image', image_path, 'image');
        if (datasheet_path) await addFile('datasheet', datasheet_path, 'pdf');
      }
      if (reference_mesh_path) await addFile('reference_mesh', reference_mesh_path, 'reference_mesh');
      if (source === 'files') {
        for (const file of files) await addFile('files', file.path, 'any');
        if (video_path) await addFile('video', video_path, 'video');
        const declared = files.filter(file => file.purpose).map(file => ({ name: path.basename(file.path), purpose: file.purpose }));
        if (declared.length) body.append('inputs', JSON.stringify(declared));
      }
      // One request body stays under the edge's limit: the largest files go to object storage first and are
      // named by upload_id in the same field; the rest stay inline, as before.
      // A field is sent one way: inline, or every file of it by upload. Largest fields go first.
      let inlineBytes = inputs.reduce((sum, input) => sum + input.size, 0);
      if (inlineBytes > createRequestMaxBytes) throw new Error('One create request takes at most 400 MiB of files in total.');
      const fieldBytes = new Map();
      for (const input of inputs) fieldBytes.set(input.field, (fieldBytes.get(input.field) ?? 0) + input.size);
      for (const [field, bytes] of [...fieldBytes].sort((a, b) => b[1] - a[1])) {
        if (inlineBytes <= inlineBodyMaxBytes) break;
        for (const input of inputs) if (input.field === field) input.upload = true;
        inlineBytes -= bytes;
      }
      // The server cannot name one upload twice in a field; inline, a repeated file would only be sent twice.
      for (const input of inputs) {
        if (input.upload && inputs.some(other => other !== input && other.field === input.field && other.absolute === input.absolute)) {
          throw new Error(`The same file is named twice for ${input.field}; name each file once.`);
        }
      }
      const createRoute = source === 'files' ? 'assets/create' : `assets/create/${{ text: 'texttosim', image: 'imagetosim', cad: 'cadtosim' }[source]}`;
      const uploadIds = {};
      for (const input of inputs) {
        if (input.upload) {
          const uploadId = await uploadFile(this, { path: input.absolute, filename: input.name, mediaType: input.type, purpose: 'asset-input', target: `${createRoute}#${input.field}` });
          (uploadIds[input.field] ??= []).push(uploadId);
        } else {
          body.append(input.field, new Blob([await readFile(input.absolute)], { type: input.type }), input.name);
        }
      }
      // The route reads each named upload as if its bytes had been sent inline in that field.
      if (Object.keys(uploadIds).length) body.append('upload_ids', JSON.stringify(Object.fromEntries(Object.entries(uploadIds).map(([field, ids]) => [field, ids.length === 1 && !repeatedFields.has(field) ? ids[0] : ids]))));
    }
    // Persist intent before the network write. This is recovery evidence, not
    // backend idempotency: an ambiguous submission must never be auto-retried.
    const requestReceipt = path.join(this.receiptDir, `${requestId}.json`);
    await mkdir(this.receiptDir, { recursive: true, mode: 0o700 });
    const intent = { request_id: requestId, name: p.name, source, engine: p.engine, api_origin: this.base.origin, submitted_at: new Date().toISOString(), status: 'submission_outcome_unknown' };
    await writeFile(requestReceipt, JSON.stringify(intent, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    let result;
    try {
      result = await this.request(source === 'files' ? 'assets/create' : `assets/create/${{ text: 'texttosim', image: 'imagetosim', cad: 'cadtosim' }[source]}`, { method: 'POST', body, respondAsync: true,
        // A body of up to 90 MB, or referenced uploads the server reads first, can take longer than a JSON call.
        ...(body instanceof FormData ? { timeoutMs: createUploadTimeoutMs } : {}),
        // Accepted: the receipt names the operation so an interrupted wait can be followed up.
        onAccepted: ids => writeFile(requestReceipt, JSON.stringify({ ...intent, status: 'accepted_running', ...ids }, null, 2) + '\n', { mode: 0o600 }).catch(() => {}) });
    } catch (error) {
      // A 4xx rejection is definitive, unlike a lost response.
      const httpStatus = error.http_status ?? error.status;
      if (httpStatus >= 400 && httpStatus < 500) {
        try {
          await writeFile(requestReceipt, JSON.stringify({ ...intent, status: 'rejected', http_status: httpStatus, ...(error.operation_id ? { operation_id: error.operation_id, status_url: error.status_url } : {}), error: safeMessage(error, this.apiKey), ...(error instanceof PalatialApiError ? { rejection: error.toJSON() } : {}) }, null, 2) + '\n', { mode: 0o600 });
        } catch {
          throw errorWithContext(error, ` Local receipt could not be updated: ${requestReceipt}. This create was rejected; do not treat the stale receipt as evidence of acceptance.`, this.apiKey);
        }
        throw errorWithContext(error, ` Rejected submission receipt: ${requestReceipt}`, this.apiKey);
      }
      throw errorWithContext(error, ` Recovery receipt: ${requestReceipt}`, this.apiKey);
    }
    const assetId = result?.id;
    if (typeof assetId !== 'string' || !assetIdSchema.safeParse(assetId).success) throw new Error(`Create response did not contain a valid asset ID. The job may exist: inspect the Palatial dashboard before submitting again. Recovery receipt: ${requestReceipt}`);
    const created = { asset_id: assetId, status: statusValue(result) || 'SUBMITTED', ...billingMetadata(result), ...billingPause(result, this.base.origin, assetId), dashboard_url: this.base.origin, request_id: requestId, receipt_file: requestReceipt, message: 'Save this asset ID. Use palatial_get_asset to track it; do not submit again to poll.' };
    try { await writeFile(requestReceipt, JSON.stringify({ ...intent, ...created }, null, 2) + '\n', { mode: 0o600 }); }
    catch { created.receipt_warning = 'Asset was submitted successfully, but the local receipt could not be updated. Save asset_id from this response.'; }
    return created;
  }

  uploadAgentSource(input) { return uploadAgentSource(this, input); }

  /** `startedAt` is the caller's entry time on this client's clock (MCP tool entry), for the host window. */
  startAgentWithFiles(input, { startedAt } = {}) {
    const { files, ...intent } = withoutRetiredIntent(input);
    return submitAgentWithFiles(this, { ...agentTurnSchema.parse(intent), files }, { startedAt });
  }

  startAgentTurn(input, { startedAt } = {}) {
    return submitAgentTurn(this, agentTurnSchema.parse(withoutRetiredIntent(input)), { startedAt });
  }

  getAgentTurn(turnId) {
    agentIdentity.parse(turnId);
    return this.request(`agent/${encodeURIComponent(turnId)}`, { structuredErrors: true });
  }

  async getAsset(assetId) {
    assetIdSchema.parse(assetId);
    const record = await this.request(`assets/${assetId}/status`);
    const status = statusValue(record) || 'UNKNOWN';
    const result = { asset_id: assetId, status, details: record, ...billingMetadata(record), ...billingPause(record, this.base.origin, assetId) };
    const route = generationRoute(record);
    if (route) {
      result.generation_route = route;
      result.generation_route_means = route === 'mad_max'
        ? 'Built by the Mad Max research and authoring route. For a new MCP request use mode=parametric with effort=mad_max. Legacy clients use shape_model=parametric with effort=mad_max; mad_max is not a shape_model value.'
        : `Built with the ${route} shape model.`;
    }
    if (status === 'INIT') {
      try {
        const asset = await this.request(`assets/${assetId}`);
        const job = await this.generationJob(assetId, asset);
        if (job) result.generation_job = job;
      } catch (error) {
        result.generation_job_check = { status: 'unavailable', message: safeMessage(error, this.apiKey), action: 'Native research status could not be verified. Inspect the same asset in the dashboard; do not recreate it to check progress.' };
      }
    }
    if (status === 'READY') result.ready_means = 'Generation is complete. Inspect details.media for mesh, texture and export availability; READY does not promise every representation. Inspect validation evidence and test in your target simulator.';
    if (status === 'REVIEW') result.review_guidance = {
      message: 'This attempt did not finish cleanly and Palatial staff are reviewing it. It is held, not lost: the same asset becomes READY or PROCESSING_FAILED once reviewed, usually within about two hours.',
      next_steps: ['Keep this asset ID and poll it at a relaxed interval.', 'Do not create a replacement or reprocess automatically; that starts a separate paid build.', 'Cancel is accepted if the user no longer wants this asset.']
    };
    if (status === 'PROCESSING_FAILED') result.failure_guidance = {
      message: 'Processing failed. Preserve this asset ID and inspect the dashboard or available validation evidence.',
      failed_stage: record.processingSummary?.failedStageKey || record.failedStageKey || record.failed_stage || record.stage || null,
      billing: 'Only successfully completed stages are charged. Failed stages are not charged.',
      reprocessing: 'Reprocessing uses per-stage completion billing. Confirm before starting it.',
      next_steps: ['Open the asset in the Palatial dashboard.', 'Ask the user before requesting a partial or unvalidated export.', 'Contact support with this asset ID if the failure is unclear.']
    };
    return result;
  }

  async getAssetDetails(assetId) {
    assetIdSchema.parse(assetId);
    const asset = addBillingGuidance(await this.request(`assets/${assetId}`), this.base.origin, assetId);
    const job = await this.generationJob(assetId, asset);
    return job ? { ...asset, generation_job: job } : asset;
  }
  async generationJob(assetId, asset) {
    assetIdSchema.parse(assetId);
    const id = asset?.parameters?.agentBuildJobId;
    if (typeof id !== 'string' || !assetIdSchema.safeParse(id).success) return null;
    try {
      const job = await this.request(`mad-max/jobs/${encodeURIComponent(id)}`);
      if (job.id !== id || job.assetId !== assetId) throw new Error('Generation job does not match this asset.');
      const keys = ['id', 'assetId', 'assetStatus', 'status', 'automation', 'progress', 'error', 'message', 'question', 'completion', 'recoveries', 'billing'];
      return { ...safeBillingValue(Object.fromEntries(keys.filter(key => job[key] !== undefined).map(key => [key, job[key]])), this.apiKey),
        guidance: job.status === 'failed' ? 'The native research/build job failed; the asset status may still be INIT. Preserve both IDs and report its error. Do not create a replacement or retry automatically.' : 'This status tracks the research/build job. Check asset status for simulation progress. A question or automation.blocked needs attention; inspect this same job in the dashboard.' };
    } catch (error) {
      return { id, status: 'unavailable', message: safeMessage(error, this.apiKey), guidance: 'Native generation status could not be verified; the asset status remains authoritative for its own pipeline. Inspect the same asset in the dashboard.' };
    }
  }
  async listAssets({ search, status, limit = 20, skip = 0 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(skip) || skip < 0) throw new Error('limit must be 1-100 and skip must be non-negative.');
    const filter = { limit, skip, where: { ...(search ? { search } : {}), ...(status ? { 'status.status': status } : {}) } };
    return addBillingGuidance(await this.request(`assets?filter=${encodeURIComponent(JSON.stringify(filter))}`), this.base.origin);
  }
  async batchStatus(assetIds) {
    const ids = z.array(assetIdSchema).min(1).max(100).parse(assetIds);
    return addBillingGuidance(await this.request('assets/statuses', { method: 'POST', body: { ids } }), this.base.origin);
  }
  async pipelineProgress(assetId) {
    assetIdSchema.parse(assetId);
    return addBillingGuidance(await this.request(`assets/${assetId}/pipeline-runs/current`), this.base.origin, assetId);
  }
  async reprocess(assetId, input) {
    assetIdSchema.parse(assetId);
    const body = reprocessSchema.parse(input);
    return addBillingGuidance(await this.request(`assets/${assetId}/reprocess`, { method: 'POST', body }), this.base.origin, assetId);
  }

  async createVariant(assetId, input) {
    assetIdSchema.parse(assetId);
    const body = z.object({
      feedback: z.string().trim().min(1).max(2000),
      name: z.string().min(4).max(50).optional(),
      description: z.string().min(1).optional(),
      parameters: z.record(z.string(), z.unknown()).optional()
    }).strict().parse(input);
    const result = await this.request(`assets/${assetId}/variants`, { method: 'POST', body });
    const variantId = result?.id;
    if (typeof variantId !== 'string' || !assetIdSchema.safeParse(variantId).success) {
      throw new Error('Variant response did not contain a valid asset ID. Inspect the Palatial dashboard before retrying.');
    }
    return { asset_id: variantId, parent_asset_id: assetId, status: statusValue(result) || 'SUBMITTED', details: result, ...billingMetadata(result), ...billingPause(result, this.base.origin, variantId), message: 'Variant created as an independent asset. Use palatial_get_asset to track it; do not submit again to poll.' };
  }

  async createVariantBatch(assetId, input) {
    assetIdSchema.parse(assetId);
    const { request_id, ...body } = variantBatchSchema.parse(input);
    return this.request(`assets/${assetId}/variant-batches`, {
      method: 'POST', body, idempotencyKey: request_id,
      timeoutMs: this.autoTimeoutMs, structuredErrors: true, respondAsync: true
    });
  }

  async getVariantBatch(assetId, batchId) {
    assetIdSchema.parse(assetId);
    assetIdSchema.parse(batchId);
    return this.request(`assets/${assetId}/variant-batches/${batchId}`, { structuredErrors: true });
  }

  async cancel(assetId) {
    assetIdSchema.parse(assetId);
    return this.request(`assets/${assetId}/cancel-processing`, { method: 'DELETE' });
  }

  async archiveAsset(assetId) {
    assetIdSchema.parse(assetId);
    return this.request(`assets/${assetId}/archive`, { method: 'DELETE', structuredErrors: true });
  }

  async unarchiveAsset(assetId) {
    assetIdSchema.parse(assetId);
    return this.request(`assets/${assetId}/unarchive`, { method: 'POST', structuredErrors: true });
  }

  async retryExport(assetId) {
    assetIdSchema.parse(assetId);
    return this.request(`assets/${assetId}/retry-export`, { method: 'POST', structuredErrors: true });
  }

  async download(assetId, outputDir, { allowFailedExport = false } = {}) {
    assetIdSchema.parse(assetId);
    const directory = path.resolve(outputDir);
    const destination = path.join(directory, `${assetId}-export.zip`);
    const receiptPath = path.join(directory, `${assetId}-receipt.json`);
    // A matching receipt avoids downloading the same export again after success.
    try {
      const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
      if (receipt.asset_id === assetId && receipt.file === destination && receipt.source_status === 'READY') {
        const checksum = await sha256File(destination);
        if (checksum === receipt.sha256) return { ...receipt, receipt_file: receiptPath, cached: true };
      }
      if (receipt.source_status === 'READY') throw new Error('Existing download receipt is invalid. Choose a new output directory.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const file of [destination, receiptPath]) {
      try { await stat(file); throw new Error('Output already exists. Choose a new output directory; no export was requested.'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const current = await this.getAsset(assetId);
    if (current.status === 'PROCESSING_FAILED' && !allowFailedExport) throw new Error('Asset processing failed. A partial or unvalidated export may exist. Ask the user first, then retry with allow_failed_export=true.');
    const existingExport = Boolean(current.details?.export?.key);
    if (current.status !== 'READY' && current.status !== 'PROCESSING_FAILED' && !existingExport) throw new Error(`Asset is ${current.status}; ${current.billing_guidance?.message || 'wait until processing completes before exporting.'}`);
    await mkdir(directory, { recursive: true });
    // Reserve the destination before requesting an export.
    const file = await open(destination, 'wx', 0o600);
    let complete = false;
    // A large export may take minutes; only a stalled transfer is abandoned.
    const controller = new AbortController();
    let idleTimer;
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(new Error('Export download timed out without progress.')), 120000);
      idleTimer.unref?.();
    };
    try {
      armIdle();
      const { response } = await openDownload(this, `assets/${assetId}/media/export`, { signal: controller.signal });
      if (!response) throw new Error('Export endpoint returned a document instead of an archive.');
      if (!response.ok || !response.body) throw new Error(`Export download failed (HTTP ${response.status}).`);
      const mime = response.headers.get('content-type') || '';
      if (/json|text\/html/i.test(mime)) throw new Error('Export endpoint returned a document instead of an archive.');
      const hash = createHash('sha256');
      let bytes = 0;
      let signature = Buffer.alloc(0);
      for await (const chunk of response.body) {
        armIdle();
        bytes += chunk.byteLength;
        if (bytes > this.maxDownloadBytes) throw new Error('Export exceeds the 2 GiB client download limit.');
        if (signature.length < 4) signature = Buffer.concat([signature, Buffer.from(chunk)]).subarray(0, 4);
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      if (!['504b0304', '504b0506', '504b0708'].includes(signature.toString('hex'))) throw new Error('Downloaded file is not a ZIP archive.');
      await file.sync();
      const receipt = { asset_id: assetId, file: destination, sha256: hash.digest('hex'), bytes, downloaded_at: new Date().toISOString(), api_origin: this.base.origin, source_status: current.status, ...(current.status === 'PROCESSING_FAILED' ? { export_classification: 'partial_or_unvalidated' } : {}), validation: 'not_inspected', simulator_acceptance: 'not_tested' };
      await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      complete = true;
      return { ...receipt, receipt_file: receiptPath, cached: false };
    } catch (error) {
      throw errorWithContext(error, ' No automatic export retry was made. Export itself does not consume tokens.' + (current.status === 'PROCESSING_FAILED' ? ' Any available export may be partial or unvalidated. Reprocessing uses per-stage completion billing and requires confirmation.' : ''), this.apiKey);
    } finally {
      clearTimeout(idleTimer);
      if (!complete) controller.abort();
      await file.close();
      if (!complete) await unlink(destination).catch(() => {});
    }
  }
}
