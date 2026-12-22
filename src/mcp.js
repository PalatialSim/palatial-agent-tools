import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PalatialClient, PalatialApiError, DEFAULT_API_URL, mcpAgentTurnSchema, mcpAgentTurnInput, assetIdSchema } from './client.js';
import { createSceneSchema, sceneIdSchema, sceneDigestSchema, sceneObjectIdSchema, downloadSceneSchema } from './scenes.js';
import { createSimulationSchema, getSimulationSchema, startSimulationSchema, stopSimulationSchema, downloadSimulationSchema } from './simulations.js';
import { z } from 'zod';
import { getConnection } from './auth.js';
import { VERSION } from './version.js';

const dropUndefined = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));

export function createServer({ clientFactory } = {}) {
  // PALATIAL_HOST_TIMEOUT_MS is the host's measured tool-call limit; without it Agent turns are sent once.
  const client = clientFactory || (async () => new PalatialClient({ baseUrl: DEFAULT_API_URL, ...dropUndefined(await getConnection()), hostTimeoutMs: process.env.PALATIAL_HOST_TIMEOUT_MS }));
  const server = new McpServer({ name: 'palatial', version: VERSION }, {
    instructions: 'Use palatial_check_connection to confirm that Palatial is connected; it is free, reads only the workspace name and starts nothing. Use palatial_agent for Palatial asset intent: creation, configuration, modification, recovery, status and downloads. The native server Agent reads existing project data and always executes unattended, including supported route, preference, reference and dimension choices. Unrelated tasks are refused. Submit message and optional request_id; omitting request_id creates a new request on every call, while identical explicit IDs and inputs replay the same work. Choose and keep a request_id before submitting; after AGENT_TURN_OUTCOME_UNKNOWN or a lost result, call again with that request_id and identical inputs, never without it. Poll the returned id with turn_id alone using the same tool. Never invent answers, confirmations, execution policies, token ceilings or a client-side planner. Preserve request identity after uncertainty; do not resubmit generation to poll. Native permissions, validation, billing, idempotency, cancellation and credit pauses remain authoritative. A credit pause needs a top-up and continues on the same asset. Product Research makes a best attempt on identity, candidates, dimensions and references and records uncertain decisions with evidence in assumptions; uncertainty alone never requires caller answers. Only essential missing sources that research/defaults cannot replace, unsupported scope and hard owning-service refusals block. Responses preserve statusUrl, actual assetStatus, native billing, assumptions and the compact statusView when the API returns it. Use statusView.state, stage, message, nextAction, retryable, timing, billing and artifacts as the customer-facing status contract. When present, follow statusView.actions for recovery, sourceImage and export. In reprocess, STEP is a single step, CHECK_SOURCE requires source verification and MODEL_EDIT needs whole-model feedback. Never offer an omitted stage or repeat an unchanged 409 request. A handled action is not finished generation or proof of simulation validation. A null stage means the selected pipeline has no owned current stage. Diffusion and Parametric Low expose validation-playback because validation uses the existing Mad Max validation route. Parametric Medium and Mad Max expose the six procedural authoring stages. A generic token estimate is not a quote; quoteTokens is populated only for a signed quote. insufficient_tokens/insufficient_credits pauses automation; admission rechecks each minute and native billing resumes the same asset after sufficient top-up. An admitted action is not finished generation or proof of simulation validation. Three direct asset lifecycle tools call their public routes without the Agent: palatial_archive_asset, palatial_unarchive_asset and palatial_retry_export. Use them only when the user asks for that exact action, and report a refusal code such as PLAN_ARCHIVE_NOT_INCLUDED as returned. Scene generation (workspace-enabled beta) uses five tools: palatial_create_scene, palatial_get_scene, palatial_message_scene, palatial_stop_scene and palatial_download_scene. Read next_message from palatial_get_scene before messaging: a message to a running scene is relayed to its director, a waiting question takes it as the answer, and continuing a settled scene starts new paid work and needs confirm_spend=true, which only the user can authorize. Robot simulation replays a robot recording (DROID folder or MCAP) in an existing scene, with five tools: palatial_get_simulation without task_id lists usable scenes; palatial_create_simulation uploads the recording and returns a plan, starting nothing; palatial_start_simulation runs it; palatial_stop_simulation; palatial_download_simulation. Before starting, show the user the plan (scene, replays, estimated minutes, spending cap) and wait for an explicit yes; a request to run a simulation is not that yes. completed means the run ended: report tracking (did the robot follow the recording) and goal separately. An API key made before simulations existed answers API_KEY_ACTION_DENIED: the user creates a new key in Palatial workspace settings and signs in again.'
  });
  const run = async action => {
    try {
      const result = await action();
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      if (error instanceof PalatialApiError) {
        const result = error.toJSON();
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
      return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'Palatial request failed.' }] };
    }
  };
  server.registerTool('palatial_check_connection', {
    description: 'Check that Palatial is connected. Free and read-only: it reads the workspaces of the saved API key and creates, changes and charges nothing. Use it right after installation, or when another Palatial tool reports an authentication error. Returns connected, workspaces (id and name), api_origin and client_version. It does not check credits or permission to create assets.',
    inputSchema: z.object({}).strict(),
    annotations: { title: 'Check the Palatial connection', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, () => run(async () => {
    const { api_origin, workspaces = [] } = await (await client()).doctor();
    return { connected: true, workspaces, api_origin, client_version: VERSION };
  }));
  server.registerTool('palatial_agent', {
    description: 'One native unattended Palatial asset endpoint. Submit message with optional request_id and asset_id/conversation_id/attachments/files. To change an existing asset, pass its asset_id with the message; the Agent decides from the message and project whether to update that asset in place or create a new Variant. Choose a request_id (for example a UUID) and keep it before submitting: every receipt and error returns request_id, and the same ID with identical input returns the same turn instead of new work. Without request_id each call is new work under a generated ID. AGENT_TURN_OUTCOME_UNKNOWN means the turn may exist: call again with the same request_id and identical input, never omit or change it. A refusal with earlier_outcome "unresolved" applies to that attempt only, not to an earlier call with the same ID. Local images, MP4/MOV videos, CAD and documents accompany intent in one call, with at most 1 GiB of files total. MP4/MOV videos must be at most 300 MiB (314572800 bytes), the current Mad Max processing limit; larger videos are refused before transfer. Single raw HTTP bodies are limited to 100 MiB including metadata and framing; larger supported files use internal resumable transport. The client streams files and saves their digest manifest; a later call with the same request_id checks that manifest without resending file bytes. The server understands intent and existing project data, makes supported choices and executes through shared owning services without caller question/selection/confirmation calls. Poll with turn_id alone; use the returned receipt and structured blockers rather than starting another request. No execution or max_tokens parameter. Product Research makes best-attempt choices and records uncertainty as assumptions[{decision,evidence}], never caller questions. Genuine blockers include AGENT_OUT_OF_SCOPE, AGENT_SOURCE_MISSING and native permission/source-byte refusals. Insufficient tokens or credits pause the same asset, with periodic native admission rechecks and top-up recovery. When statusView is returned, pass through its state, stage, message, nextAction, retryable, timing, billing and artifacts. When present, follow statusView.actions for recovery, sourceImage and export. In reprocess, STEP is a single step, CHECK_SOURCE requires source verification and MODEL_EDIT needs whole-model feedback. Never offer an omitted stage or repeat an unchanged 409 request. Treat stage ownership as authoritative and keep stage null when no owned stage is current. Diffusion and Parametric Low validation is published as validation-playback through Mad Max validation. Parametric Medium and Mad Max publish six procedural authoring stages. A signed quote is the only source for quoteTokens; the route minimum is admission credit, not a quote. Report statusUrl, actual assetStatus, billing, assumptions and generation/media/validation state; a handled request does not prove generation finished. Raw URL attachments are rejected. A full transfer is repeated at most once, only when the server confirms missing bytes; generation is never retried with a new identity.',
    inputSchema: mcpAgentTurnSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, input => run(async () => {
    const entered = performance.now();
    const parsed = mcpAgentTurnInput(input);
    const c = await client();
    // Tool entry on the client's clock: the host limit runs from here, including file preparation.
    const startedAt = (c.now ? c.now() : performance.now()) - (performance.now() - entered);
    return parsed.turnId !== undefined ? c.getAgentTurn(parsed.turnId) : parsed.files?.length ? c.startAgentWithFiles(parsed, { startedAt }) : c.startAgentTurn(parsed, { startedAt });
  }));
  const assetInput = { asset_id: assetIdSchema.describe('ID of an asset in the API key workspace.') };
  server.registerTool('palatial_archive_asset', {
    description: 'Archive one asset (DELETE assets/{id}/archive). Completes in the request and returns { success, status: "ARCHIVED" }. Needs asset:write and a workspace plan that includes archiving; otherwise 403 PLAN_ARCHIVE_NOT_INCLUDED, or WORKSPACE_SUSPENDED for a suspended workspace. 400 when the asset is already archived; 409 VARIANT_ARCHIVE_REQUIRED for a Variant family member, ASSET_SHARED_LIFECYCLE_CONFLICT while the asset is shared to other workspaces or an Organization Library, or HEAVY_JOB_IN_FLIGHT when another operation owns the asset. Archiving keeps tokens already charged.',
    inputSchema: assetInput,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, ({ asset_id }) => run(async () => (await client()).archiveAsset(asset_id)));
  server.registerTool('palatial_unarchive_asset', {
    description: 'Restore one archived asset (POST assets/{id}/unarchive). Completes in the request and returns { success, status: "READY" }. Needs asset:write and a workspace plan that includes archiving; otherwise 403 PLAN_ARCHIVE_NOT_INCLUDED, or WORKSPACE_SUSPENDED. 400 when the asset is not archived; 409 VARIANT_RESTORE_REQUIRED for a Variant family member or HEAVY_JOB_IN_FLIGHT; 400 Max asset limit reached when restoring would exceed the organization asset limit.',
    inputSchema: assetInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, ({ asset_id }) => run(async () => (await client()).unarchiveAsset(asset_id)));
  server.registerTool('palatial_retry_export', {
    description: 'Retry a failed export (POST assets/{id}/retry-export). Only for an asset whose export.status is PROCESSING_FAILED; returns { success, export: { status: "READY" } }, after which the export ZIP downloads from media/export. Needs asset:export. 400 when the asset is not READY, has no completed export source, or its export has not failed; 403 insufficient_tokens when a first export needs a positive balance. It never regenerates the asset and does not charge tokens.',
    inputSchema: assetInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, ({ asset_id }) => run(async () => (await client()).retryExport(asset_id)));
  const sceneInput = { scene_id: sceneIdSchema.describe('Scene ID returned by palatial_create_scene (the scene asset ID).') };
  server.registerTool('palatial_create_scene', {
    description: 'Create and start a scene from local photos, videos, floor plans (PDF), or 3D scans, point clouds and splats (source_paths), or public HTTPS URLs (sources), plus instructions; a recording time map named exactly inputs-manifest.json (at most 32 MiB) may be included at start in description (POST workspaces/{workspace}/scene-generations/start). Starting a scene is paid work: obtain the user\'s authorization for director and object charges, then pass confirm_spend=true. The server accepts asynchronously (HTTP 202 Accepted) and returns status "preparing" or "uploading" right away; poll palatial_get_scene with the returned scene_id for progress, step, and timestamps. Use a stable UUID request_id: an identical replay returns the same scene without conflict and changed inputs conflict with 409 request_id_reused; never retry with a new UUID after an uncertain outcome. Set auto_continue=true to let checkpoints continue with the original instructions.',
    inputSchema: createSceneSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).createScene(input)));
  server.registerTool('palatial_get_scene', {
    description: 'Read a scene (GET scene-generations/{id}): customer-safe status, phase, progress (0-100), step (references | planning | objects | assembly | review | delivery), lifecycle timestamps (created_at, updated_at, completed_at), objects (state and placement), costs, pending question, latest_draft preview views, accepted download, viewer_download (scene.glb), and checkpoint_download (with captured_at). next_message says what palatial_message_scene would do now: action relay | answer | resume | continue | retry_start | none, requires_text, requires_confirm_spend, expected_head, regenerable_objects, and reason. Unknown or unsettled costs are not zero. Reading never changes or charges a scene.',
    inputSchema: z.object(sceneInput).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, ({ scene_id }) => run(async () => (await client()).getScene(scene_id)));
  server.registerTool('palatial_message_scene', {
    description: 'Send one message to a scene (POST scene-generations/{id}/messages). The server decides the effect from the scene state, shown beforehand as next_message.action in palatial_get_scene, in this order. retry_start: a refused start is retried with its original request; it takes no text (400 scene_message_text_not_accepted); new paid work, requires confirm_spend=true; result start_retried. answer: the scene waits on its question; text is the answer, within the original authorization; result answered. resume: the scene is parked at a checkpoint that takes no answer; it continues and text is passed to its director; result resumed. relay: the scene is running; text is relayed to its director, and the message itself is free; result relayed, or queued until the director can take it. continue: the scene ended (delivered, best checkpoint, stopped, held in review) and can be continued; the whole scene continues as new paid work (built objects are reused, new work is billed at actual cost) and requires confirm_spend=true; text is required when next_message.requires_text is true; regenerate_objects applies only here and so always needs confirm_spend. Ask the user before setting confirm_spend. none: 409 scene_not_messageable with a reason, or 403 insufficient_tokens with reason scene_message_insufficient_tokens (nothing is recorded or started and nothing resumes; top up and send again). Without confirm_spend a paid message returns 409 confirm_spend_required with next_message and does nothing; a stale expected_head returns 409 scene_head_moved with the current expected_head, and an expected_head where the action takes none (relay, retry_start) returns 409 scene_head_not_applicable, so omit it when next_message.expected_head is null. Every 400 and 409 refusal carries the current next_message. A change request on a delivered scene continues the whole scene. A message never stops a scene; use palatial_stop_scene. The receipt has message.action, instruction_applied, guidance_status, replayed and at. Keep request_id: the same id and body replay the receipt, a refusal records nothing so a corrected call may reuse it, and after 503 scene_message_unconfirmed send the same id and body again; a new request_id, including an omitted one, is a new message.',
    inputSchema: z.object({
      ...sceneInput,
      text: z.string().trim().min(1).max(4000).describe('Message text, up to 4000 characters. Required when next_message.requires_text is true; refused when next_message.accepts_text is false (retry_start).').optional(),
      request_id: z.string().uuid().describe('Stable UUID for this message; generated when omitted and returned on the receipt or error. Reuse it with the same body to replay.').optional(),
      confirm_spend: z.literal(true).describe('The user\'s explicit authorization for new paid work. Required when next_message.requires_confirm_spend is true.').optional(),
      expected_head: sceneDigestSchema.describe('Optional next_message.expected_head; refused with scene_head_moved if the scene has moved on, or scene_head_not_applicable when it now takes no head. Omit when next_message.expected_head is null.').optional(),
      regenerate_objects: z.array(sceneObjectIdSchema).min(1).max(1000).describe('Failed or dropped object IDs from next_message.regenerable_objects to rebuild; only when next_message.action is continue, together with confirm_spend=true.').optional()
    }).strict(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }, ({ scene_id, text, request_id, confirm_spend, expected_head, regenerate_objects }) => run(async () => (await client()).messageScene(scene_id, {
    text, requestId: request_id, confirmSpend: confirm_spend, expectedHead: expected_head, regenerateObjects: regenerate_objects
  })));
  server.registerTool('palatial_stop_scene', {
    description: 'Stop a scene\'s director and its object builds (POST scene-generations/{id}/stop). Idempotent and free; completed work stays charged. Inspect cancellation in the result for partial failures; a stop request does not prove every object stopped. Continuing a stopped scene later is new paid work through palatial_message_scene with confirm_spend=true.',
    inputSchema: z.object(sceneInput).strict(),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  }, ({ scene_id }) => run(async () => (await client()).cancelScene(scene_id)));
  server.registerTool('palatial_download_scene', {
    description: 'Download scene deliverables to output_dir. Defaults to the accepted simulator export ZIP (kind="simulator"). Set checkpoint=true (or kind="checkpoint") for the current viewing/editing checkpoint ZIP, viewer=true (or kind="viewer") for the delivered scene.glb viewer model, or draft_views=true (or kind="draft_views") to download customer-safe latest_draft.views[] preview PNGs. Optional version pins a specific SHA-256 digest and otherwise defaults to the current active version. Free. Verifies ETag, Content-Length, file signature and SHA-256, preserves existing files and writes a receipt.',
    inputSchema: downloadSceneSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).downloadScene(input)));
  server.registerTool('palatial_create_simulation', {
    description: 'Create or change a robot simulation draft: upload a local robot recording, choose an existing scene and get the plan. Free, and starts nothing. Replays a recording in a scene that was built from it; it cannot build scenes or make up a recording. First call palatial_get_simulation without task_id to choose scene_id and scene_version. Use one request_id for the whole simulation: calling again with it resumes uploads, applies changed inputs and leaves an unchanged plan as it is. status "uploading" or "preparing" means call again with exactly the same input. Then follow next_action: provide_inputs means fix what missing_inputs lists (each has a reason; field "scene" means this scene cannot replay this recording, so choose another); start means the plan is ready. Then show the user the scene, inputs.replays, plan.estimate and inputs.spend_cap_usd, and ask before palatial_start_simulation.',
    inputSchema: createSimulationSchema,
    annotations: { title: 'Prepare a robot simulation', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).createSimulation(input, { waitMs: 40_000 })));
  server.registerTool('palatial_get_simulation', {
    description: 'Read a robot simulation, or list what is available. With task_id: status, progress, plan, missing_inputs, error with its reason, next_action and, once completed, result. completed only means the run ended. result counts three separate things: finished replays, tracking (did the robot follow the recording: passed, failed, not_measured) and goal (reached, not_reached, no_goal, not_measured). Never report a completed run as a success when tracking failed or the goal was not reached. While next_action is wait, read again every 15 to 30 seconds; a run takes about ten minutes and can wait behind others. status unknown means keep reading, never start a replacement. Without task_id: usable scenes, unusable_scenes with the reason, robots, limits and recent simulations; available false with starting true means the service is waking up, so ask again shortly. Read-only and free.',
    inputSchema: getSimulationSchema,
    annotations: { title: 'Read robot simulations and scenes', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).getSimulation(input)));
  server.registerTool('palatial_start_simulation', {
    description: 'Start the exact simulation plan the user approved. Uses compute up to its spending cap. Only call this after you showed the user the plan from palatial_create_simulation and they said yes to it; the original request is not that approval. Pass the revision and plan_digest of that plan and confirm_spend=true. Repeating the same call returns the same run and never starts a second. SIMULATION_PLAN_CHANGED means the plan is different now: read it and ask again. SIMULATION_WORKSPACE_BUSY means active_task_id is still running: one simulation runs per workspace, so wait for it or ask the user whether to stop it. A refused start leaves the draft with the reason in error.',
    inputSchema: startSimulationSchema,
    annotations: { title: 'Start a robot simulation', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).startSimulation(input)));
  server.registerTool('palatial_stop_simulation', {
    description: 'Stop a running robot simulation, or cancel a draft, when the user asks for it. It cannot be resumed; a new simulation needs a new request_id. Repeating it is safe. stop.confirmed false means the run has not acknowledged yet: read it again.',
    inputSchema: stopSimulationSchema,
    annotations: { title: 'Stop a robot simulation', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).stopSimulation(input)));
  server.registerTool('palatial_download_simulation', {
    description: 'Download the results ZIP of a completed robot simulation to output_dir and return each replay with run, tracking, goal and its measurements against their limits. Free. Checks the size and SHA-256, keeps existing files and does not download an identical file again. SIMULATION_RESULTS_UNAVAILABLE means the run has not delivered results.',
    inputSchema: downloadSimulationSchema,
    annotations: { title: 'Download robot simulation results', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, input => run(async () => (await client()).downloadSimulation(input)));
  return server;
}
export async function serveStdio() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  return server;
}
