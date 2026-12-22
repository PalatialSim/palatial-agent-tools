import { z } from 'zod';
import { autoCreateSchema, automaticCreateInput } from './auto-create.js';

const DIFFUSION_FIELDS = ['mesh_quality', 'collision_quality', 'triangle_count', 'mesh_density', 'decimation', 'decimation_mode', 'decimation_target_faces', 'decimation_target_ratio', 'texture_size', 'optimize_textures', 'texture_max_resolution', 'run_simulation', 'body_type', 'newton_solver', 'repair_mesh', 'replace_glass', 'auto_scale'];
const LOW_FIELDS = ['collision_quality', 'run_simulation', 'optimize_textures', 'replace_glass', 'newton_solver'];
const FLAT_FIELDS = [...DIFFUSION_FIELDS, 'shape_model', 'texture_model', 'quad_topo', 'enable_parts_segmentation', 'create_articulation', 'units', 'up_direction', 'reconstruct'];

// Keep the field types shared with legacy/CAD requests. The route controls
// which of these settings is meaningful, rather than silently dropping it.
export function modeFields(flat) {
  return {
    mode: z.enum(['auto', 'diffusion', 'parametric', 'mad_max']).describe('auto lets the server select the mode and all settings from text/photos/CAD; supply goals only. Explicit text/image modes are diffusion or parametric with effort low/mad_max; mad_max is shorthand. CAD uses auto or flat settings without mode.').optional(),
    ...Object.fromEntries(['quality', 'dryRun', 'request_id', 'source_urls', 'source_up_axis'].map(field => [field, autoCreateSchema.shape[field]])),
    parameters: z.object({
      ...Object.fromEntries(DIFFUSION_FIELDS.map(field => [field, flat[field]])),
      structure: z.enum(['single_object', 'static_parts', 'articulated_parts']).describe('Diffusion only: one solid object, separate rigid parts (default), or parts with joints.').optional(),
      articulation: z.boolean().describe('Parametric Low only: create joints; defaults to false.').optional(),
      face_budget: z.number().int().min(2000).max(200000).describe('Whole number, 2,000-200,000. Parametric Low: authored face budget, defaults to 100,000. Diffusion: triangle target for structure=single_object with rigid bodies, without decimation fields; the server chooses when omitted.').optional()
    }).strict().describe('Route-specific build settings. Diffusion accepts structure, mesh, texture, collision and physics settings. Parametric Low accepts articulation, face_budget, collision_quality, run_simulation, optimize_textures, replace_glass and a rigid newton_solver; with product_research on or specs_only it keeps them as stated settings except face_budget and collision_quality=x_high. Mad Max and every video request require an empty object or omission.').optional()
  };
}

export function createRoute(p) {
  return { model: p.mode === 'mad_max' ? 'parametric' : p.mode || p.shape_model || 'auto', effort: p.mode === 'mad_max' ? 'mad_max' : p.effort || 'low' };
}

export function validateMode(p, ctx) {
  const refuse = (code, message, path = []) => ctx.addIssue({ code: 'custom', message: `${code}: ${message}`, path });
  if (p.mode === 'auto') {
    const allowed = new Set(['mode', 'source', 'files', 'name', 'description', 'workspace', 'engine', 'image_path', 'image_paths', 'mesh_path', 'quality', 'dryRun', 'request_id', 'source_urls', 'source_up_axis', 'meters_per_unit']);
    const conflicts = Object.keys(p).filter(field => p[field] !== undefined && !allowed.has(field));
    if (conflicts.length) refuse('AUTO_INPUT_FIELD_CONFLICT', `Automatic creation takes inputs and goals, not ${conflicts.join(', ')}. Remove these fields or choose an explicit mode; named views use the explicit image path.`);
    else {
      try { automaticCreateInput(p); }
      catch (error) { refuse('AUTO_INPUT_INVALID', error instanceof Error ? error.message : 'Provide a description or media input.'); }
    }
    return;
  }
  if (p.name === undefined) refuse('CREATE_NAME_REQUIRED', 'Explicit and legacy creation requires name; automatic naming requires mode=auto.', ['name']);
  if (p.description === undefined) refuse('CREATE_DESCRIPTION_REQUIRED', 'Explicit and legacy creation requires description; media-only selection requires mode=auto.', ['description']);
  const goals = ['quality', 'dryRun', 'request_id', 'source_urls', 'source_up_axis'].filter(field => p[field] !== undefined);
  if (goals.length) refuse('CREATE_MODE_FIELD_CONFLICT', `${goals.join(', ')} requires mode=auto; omit these fields for explicit or legacy creation.`);
  if (!p.mode) {
    if (p.parameters !== undefined) refuse('CREATE_MODE_REQUIRED', 'parameters requires mode.', ['parameters']);
    if (p.video_path) {
      const buildFields = FLAT_FIELDS.filter(field => field !== 'shape_model' && p[field] !== undefined);
      if (buildFields.length) refuse('CREATE_PARAMETERS_INVALID', `Video research decides build settings; remove legacy fields: ${buildFields.join(', ')}.`);
    }
    return;
  }
  if (p.source === 'cad') refuse('CREATE_MODE_FIELD_CONFLICT', 'CAD accepts flat settings and has no mode.', ['mode']);
  const conflict = FLAT_FIELDS.filter(field => p[field] !== undefined);
  if (conflict.length) refuse('CREATE_MODE_FIELD_CONFLICT', `With mode, move or remove top-level build settings: ${conflict.join(', ')}.`);
  if ((p.mode === 'diffusion' && p.effort) || (p.mode === 'mad_max' && p.effort && p.effort !== 'mad_max')) refuse('CREATE_EFFORT_INVALID', 'effort applies only to parametric; mode=mad_max accepts only effort=mad_max.', ['effort']);
  const { model, effort } = createRoute(p);
  // Parametric Low researches only when asked (on or specs_only); off keeps the direct Low build.
  const researches = Boolean(p.video_path) || model === 'parametric';
  if (p.product_research !== undefined && !researches) refuse('CREATE_PRODUCT_RESEARCH_UNSUPPORTED', 'product_research requires mode=parametric or a video.', ['product_research']);
  const researchedLow = !p.video_path && model === 'parametric' && effort === 'low' && ['on', 'specs_only'].includes(p.product_research);
  const allowed = p.video_path || model === 'parametric' && effort === 'mad_max' ? [] : model === 'diffusion' ? ['structure', 'face_budget', ...DIFFUSION_FIELDS] : ['articulation', 'face_budget', ...LOW_FIELDS];
  const unsupported = Object.keys(p.parameters || {}).filter(field => !allowed.includes(field));
  if (unsupported.length) refuse('CREATE_PARAMETERS_INVALID', `${unsupported.join(', ')} is unsupported for this route. ${allowed.length ? `Supported: ${allowed.join(', ')}.` : 'Mad Max and video builds take no build parameters.'}`, ['parameters']);
  if (model === 'diffusion' && !p.video_path && p.parameters?.face_budget !== undefined) {
    const { structure, body_type } = p.parameters;
    if (structure !== 'single_object' || (body_type !== undefined && body_type !== 'rigid_bodies')) refuse('CREATE_PARAMETERS_INVALID', 'On Diffusion, face_budget requires structure=single_object with rigid bodies.', ['parameters', 'face_budget']);
    if (['decimation', 'decimation_mode', 'decimation_target_faces', 'decimation_target_ratio'].some(field => p.parameters[field] !== undefined)) refuse('CREATE_PARAMETERS_INVALID', 'Use either face_budget or decimation settings, not both.', ['parameters', 'face_budget']);
  }
  // A researched Low build is submitted from the Agent's Configuration, which has no face budget.
  if (researchedLow && p.parameters?.face_budget !== undefined) refuse('CREATE_PARAMETERS_INVALID', 'face_budget is not supported with product_research on Parametric Low; remove it or remove product_research.', ['parameters', 'face_budget']);
  if (researchedLow && p.parameters?.collision_quality === 'x_high') refuse('CREATE_PARAMETERS_INVALID', 'collision_quality=x_high is not supported with product_research on Parametric Low.', ['parameters', 'collision_quality']);
  if (model === 'parametric' && p.parameters?.newton_solver === 'vbd') refuse('CREATE_PARAMETERS_INVALID', 'Parametric Low is rigid and accepts newton_solver=mujoco or style3D.', ['parameters', 'newton_solver']);
}
