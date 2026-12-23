# Palatial Agent Tools

Palatial's thin JavaScript/CLI client and MCP server. Generation, planning, provider orchestration and proprietary prompts stay on Palatial servers.

## One native Agent entry

Package **0.1.27** exposes the MCP tool `palatial_agent` for asset intent, plus a free connection check, a free 3D preview, three direct asset lifecycle tools and five scene generation tools (see below). It connects to `https://dashboard.palatial.cloud/api/v1/external/` by default with a Palatial workspace API key.

The native Agent handles Palatial asset creation, configuration, modification, recovery, status and delivery. It reads the user's intent and existing project data. Unrelated tasks are refused. The public path always executes unattended: the server chooses supported routes, preferences, references and justified dimension estimates, and executes through shared owning services. No caller execution policy, token ceiling, answers, selections or confirmation messages exist.

Submit with the sole tool:

```json
{
  "message": "Create a rigid plastic storage bin for Isaac Sim, 60 by 40 by 32 cm."
}
```

Poll with the same tool:

```json
{ "turn_id": "RETURNED_ID" }
```

- Submit and poll are exclusive branches. A poll carries only `turn_id`; it never creates a request.
- Optional `files` contains local images, CAD/3D files, MP4/MOV videos, PDF or text documents. Supply them with your message in one call. The client streams the files and retains only paths, digests, sizes and a small request receipt for safe replay.
- To change an existing asset, pass its `asset_id` with your message (for example "raise the texture quality" or "create a variant of it"). The Agent decides from the message and the project whether to update that asset in place or create a new Variant. Optional `conversation_id` continues the same conversation. Keep returned identities.
- `request_id` is optional. Without it, every call creates a new request. Supply a stable explicit ID and identical inputs for idempotent replay, including avoiding duplicate charges. Local-file submissions generate one ID per call when omitted and share it across project reservation, upload preparation and final submission; another call without an ID is new work. Preserve the original explicit or saved ID after uncertainty; never create another request to check progress. After an uncertain file submission, this client checks the same request identity with a small receipt before sending any file bytes again.
- Product Research makes a best attempt: the native Agent resolves product identity, candidates, dimensions and references using sources, research and defaults, recording uncertainty in `assumptions` as `{ decision, evidence }`. Uncertainty alone is not a blocker. An essential missing source that research/defaults cannot replace, an unsupported task or permission refusal is a structured blocker. Typed refusals include `AGENT_OUT_OF_SCOPE` and `AGENT_SOURCE_MISSING`; required source bytes can return `AGENT_SOURCE_BYTES_REQUIRED` or `AGENT_SOURCE_UPLOAD_REQUIRED`. Permission failures retain native codes or `AGENT_PERMISSION_DENIED`. The client preserves these facts without a second planner or bypass.
- Native permissions, prerequisites, billing, cancellation and replay checks remain shared. `insufficient_tokens` or `insufficient_credits` sets automation to `paused`; admission rechecks each minute and shared pipeline billing resumes the same asset after sufficient top-up; there is no separate public token-ceiling policy.
- Read `automation.state` (`active`, `completed`, `blocked`, `paused`, `superseded`) for unattended progress, and keep polling the same id while active even when the underlying planner `status` is completed. A handled request or admitted action is not finished generation. Check the returned project/media/validation facts before claiming delivery or simulation success. A cancellation acknowledgment alone is not a completed stop.
- When the API response includes `statusView`, use it as the compact customer-facing status contract. It contains `state`, `stage`, `message`, `nextAction`, `retryable`, `timing`, `billing` (`quoteTokens`, `chargedTokens`, `refundedTokens`) and `artifacts` (`mesh`, `export`). The JavaScript status command also exposes this projection as `status_view` while retaining the complete API response under `details`.
- When present, read `statusView.actions` before suggesting work.
  In `reprocess`, `STEP` is a single-step candidate, `CHECK_SOURCE` needs a source check at quote time and `MODEL_EDIT` needs whole-model feedback.
  Do not infer a retry from a milestone or an omitted stage.
  Follow `recovery` (WAIT or RESUME), `sourceImage` (SUBMIT) and `export` (WAIT, RETRY_EXPORT or DOWNLOAD) separately.
  On a 409, check the code and suggested next action before making another request.
- `stage` is filtered by the pipeline that owns the work. Diffusion and Parametric Low expose `shape-generation`, `texture` and `validation-playback`; their validation uses the existing Mad Max validation route. Parametric Medium and Mad Max expose `shape-generation`, `parts-gen`, `texture`, `collision-preview`, `physics-predictions` and `articulation`. A `null` stage means there is no owned current stage. This projection is derived from existing API fields and does not add a persisted status model.
- `quoteTokens` is `null` unless the server has a signed quote. A route's minimum balance admits work and is not a generic quote. Read `chargedTokens` for settled stage charges.
- Requested downloads are authoritative structured results. Use exact host-issued URLs promptly; do not reconstruct credentials from model text. A representation may be pending, unsupported or genuinely missing independently of asset completion.

A request accepts at most 50 attachments and up to 1 GiB of files total. MP4/MOV videos must be at most 300 MiB (314572800 bytes), the current Mad Max processing limit; larger videos are rejected before transfer. Videos must also be at most 120 seconds (2 minutes) long; the server measures each clip and refuses a longer or unreadable one with `VIDEO_TOO_LONG` or `VIDEO_UNREADABLE`. Other supported file types retain the 1 GiB total file budget. At most 64 MiB uses one multipart HTTP POST. The API gateway accepts at most 100 MiB (104857600 bytes) for the complete HTTP request body, including metadata and multipart framing; it does not support a 1 GiB single POST. Larger inputs use an internal resumable transport; callers still make one method or MCP call. Active transfer has a 60-second idle timeout, followed by a 120-second response timeout. A slow but progressing transfer has no fixed 30-second total deadline. Raw URLs are rejected; format and route capabilities remain server-owned.

Use `files` for all new file bytes in this call; existing owned attachment metadata may accompany it. JSON-only requests can still use small inline images within the existing 2 MiB per image, eight-image and 12 MiB total limits.

JavaScript callers can use `startAgentWithFiles({ requestId, message, files })` for the same file handling as MCP. For example:

```js
const receipt = await client.startAgentWithFiles({
  requestId: "storage-bin-1",
  message: "Create the storage bin in this photo.",
  files: ["./storage-bin.jpg"]
});
```

Use the same explicit request ID and unchanged files after a lost response. The client verifies local digests and sends only a small receipt first. It repeats a full multipart transfer at most once, only after the server confirms missing bytes. Old inline receipts retain their original replay format. Large direct uploads save each acknowledged part locally. Retrying with the same request ID and unchanged file resumes at the first unconfirmed part or repeats the same completion request if its reply was lost. The receipt contains part identifiers and a completion credential, so keep it private.

### Unknown outcomes and automatic recovery

Choose a `request_id` before submitting and keep it. Every receipt and every error from a submit returns `request_id`; when you omit it, the client generates one before the first send and returns that.

- A receipt means the turn was admitted under that ID. Poll its `id` with `turn_id` (or `getAgentTurn`) for the work's status.
- `AGENT_TURN_OUTCOME_UNKNOWN` means the turn may exist: the response was lost, timed out, malformed, or answered 5xx, or a refusal followed such a send. It carries `request_id`, `turn_sends` and, when known, `last_http_status` and `last_code`. Call again with the same `request_id`, API key and identical inputs once the service responds; the server answers an identical replay with the original turn. Never retry without the ID. A turn confirmed failed stays failed; replacing it is a new request with a new ID.
- A refusal (4xx) keeps its status and code and adds `request_id`. With your own ID it also carries `earlier_outcome: "unresolved"`: it applies to that attempt and says nothing about an earlier call with the same ID. `REQUEST_ID_CONFLICT` means the ID is bound to different inputs; resend the original inputs to recover it.
- Automatic recovery inside one call is off unless the host's tool-call limit is configured: `PALATIAL_HOST_TIMEOUT_MS` for the MCP server, or the `hostTimeoutMs` client option (an outer deadline for library callers). It then applies only to Agent turn POSTs with a caller-supplied ID: an identical JSON send is replayed after a connection failure, timeout, 502, 503 or 504 (honoring `Retry-After` on `503 RUN_RETRY_STARTING`), and a lost multipart response is checked through the saved digest manifest. All turn POSTs of one call, including manifests and the one allowed file resend, share a ceiling of four sends and a 120 s turn-phase budget that ends 10 s before the host limit. File hashing, reservation and part transfer keep their own progress timers and do not use the turn budget. Without a configured limit each turn is sent once. Other routes (automatic create, Variant batches, scenes, source reservation) are never replayed automatically.

The JavaScript methods `startAgentTurn(input)` and `getAgentTurn(id)` use camelCase JSON (`requestId` is optional; when omitted the client generates one per call and returns it as `request_id`) over `POST agent` (new asset), `POST assets/:assetId/agent` (existing asset, sent automatically when `assetId` is set) and `GET agent/:id`; method names do not introduce an alternate HTTP path. The old `agent/turns` path has no alias.

## See an asset in 3D

Ask for an existing asset, for example "Show me asset ASSET_ID in 3D". `palatial_preview_asset` shows its model in the conversation, where you can drag to rotate it and click, then scroll, to zoom. It is free and changes nothing.

While an asset is being built, the preview shows what is being done, and shows the model as soon as Palatial has a colored one. Some builds deliver every stage together, so their model appears at the end. It checks every 10 seconds while it is on screen and replaces the model if a later stage improves it.

- It needs a client that displays MCP Apps, such as the Claude and Codex desktop apps. Codex CLI and Claude Code in a terminal show a link to the asset's page instead.
- It shows the model only. Joints, simulation and editing stay in the dashboard and `palatial_agent`.
- The 3D viewer is the dashboard's own, loaded from the site the plugin connects to. Where a client or an organization blocks it, the preview shows a link to the asset's page instead.
- Some assets with joints from before September 2026 have a model file that does not say where the parts belong. The preview does not draw those; it says so and links to the asset's page.
- Models up to 200 MiB are supported. Scenes have no preview.

## Archive, unarchive and retry export

Three MCP tools call their public routes directly, without the Agent. Each takes only `asset_id` and completes in the request:

| MCP tool | JavaScript | Route | Success |
|---|---|---|---|
| `palatial_archive_asset` | `archiveAsset(assetId)` | `DELETE assets/{id}/archive` | `{ success: true, status: "ARCHIVED" }` |
| `palatial_unarchive_asset` | `unarchiveAsset(assetId)` | `POST assets/{id}/unarchive` | `{ success: true, status: "READY" }` |
| `palatial_retry_export` | `retryExport(assetId)` | `POST assets/{id}/retry-export` | `{ success: true, export: { status: "READY" } }` |

- Archive and unarchive need `asset:write` and a workspace plan that includes archiving. Otherwise they return 403 `PLAN_ARCHIVE_NOT_INCLUDED`, or `WORKSPACE_SUSPENDED` for a suspended workspace. The client returns the server `code`, `message` and `correlationId` unchanged.
- Retry export needs `asset:export` and only applies when the asset's `export.status` is `PROCESSING_FAILED`. It does not regenerate the asset or charge tokens. Compatibility JavaScript and CLI operations remain available, but are not registered or advertised as MCP tools. The MCP server performs no startup docs/network calls or health/guide tool discovery.

## Scene generation

Five MCP tools, JavaScript methods and CLI commands cover scene generation (workspace-enabled beta). Paths are relative to the external API origin.

| MCP tool | JavaScript | CLI | Route |
|---|---|---|---|
| `palatial_create_scene` | `createScene(input)` | `scene-create --request scene.json` | `POST workspaces/{workspaceId}/scene-generations/start` |
| `palatial_get_scene` | `getScene(sceneId)` | `scene-get --scene-id ID` | `GET scene-generations/{id}` |
| `palatial_message_scene` | `messageScene(sceneId, { text, requestId?, confirmSpend?, expectedHead?, regenerateObjects? })` | `scene-message --scene-id ID --text ...` | `POST scene-generations/{id}/messages` |
| `palatial_stop_scene` | `cancelScene(sceneId)` | `scene-stop --scene-id ID` | `POST scene-generations/{id}/stop` |
| `palatial_download_scene` | `downloadScene(input)` / `downloadDraftViews(input)` | `scene-download --scene-id ID --output-dir DIR [--checkpoint \| --viewer \| --draft-views]` | `GET scene-generations/{id}/download`, `/checkpoint-download`, `/viewer-download`, or `/draft-views/file` |

- Starting a scene is paid work; the request carries `confirm_spend: true` once the user has authorized it. `POST .../start` accepts asynchronously (`202 Accepted`) with `status: "preparing"` or `"uploading"`; identical `request_id` replays return the same scene without conflict, and divergent replays return `409 request_id_reused`.
- Reading a scene (`palatial_get_scene` / `scene-get`) returns customer-safe `status`, `phase`, `progress` (`0`–`100`), `step` (`references`, `planning`, `objects`, `assembly`, `review`, `delivery`), lifecycle timestamps (`created_at`, `updated_at`, `completed_at`), `objects` (`state` and `placement`), `download`, `viewer_download`, `checkpoint_download` (`captured_at`), `latest_draft` (`views[]`), and `next_message`.
- Scene sources support photos (`PNG`, `JPEG`, `WebP`, `HEIC`, `HEIF`, `TIFF`, `DNG`), videos (`MP4`, `MOV`, `MKV`, `WebM`, `INSV`), documents (`PDF`), and 3D scans, point clouds and splats (`PLY`, `SPLAT`, `SPZ`, `KSPLAT`, `NPY`, `PCD`, `LAS`, `LAZ`, `E57`) via local `source_paths` or public HTTPS `sources` URLs.
- A scene may also start with its recording time map: the recording prep tool's manifest, named exactly `inputs-manifest.json` (`application/json`, at most 32 MiB). The scene service keeps it out of the model's evidence and packs it unchanged into the simulation bundle as `recording/inputs-manifest.json`. Any other JSON file is refused.
- `next_message` in the scene read says what a message sent now would do, decided in this order: `retry_start`, `answer`, `resume`, `relay`, `continue`, else `none` (409 `scene_not_messageable` with `reason`). A message to a running scene is relayed to its director; a waiting question takes it as the answer; a parked checkpoint resumes. Continuing a settled scene (delivered, best checkpoint, stopped, held in review) is new paid work and needs `confirm_spend: true`, as do retrying a refused start and `regenerate_objects`; a change request on a delivered scene continues the whole scene. Without it the server returns 409 `confirm_spend_required` with `next_message` and does nothing.
- Each message has a UUID `request_id` (generated when omitted, returned on the receipt and on errors). Replay the same ID and body after an uncertain outcome such as 503 `scene_message_unconfirmed`.
- Scene downloads default to the accepted simulator export ZIP (`kind: "simulator"`). Set `checkpoint: true` / `kind: "checkpoint"` (`--checkpoint`) for the current viewing/editing checkpoint ZIP, `viewer: true` / `kind: "viewer"` (`--viewer`) for the delivered `scene.glb` viewer model, or `draft_views: true` / `kind: "draft_views"` (`--draft-views` or `scene-draft-views`) to download customer-safe `latest_draft.views[]` preview PNGs to `output_dir`. An optional `version` (`--scene-version`) pins an exact SHA-256 digest and otherwise defaults to the active version; the client always uses fixed same-origin routes and verifies `ETag`, `Content-Length`, file signature, and SHA-256.
- `answerScene`, `recoverScene` and `retrySceneStart` are deprecated aliases of `messageScene` and keep working; `answerScene` and `recoverScene` need `confirm_spend: true` when they continue a scene that ended.

See `plugin/skills/palatial/references/scenes.md` (`palatial-agent guide --topic scenes`) for the full workflow.

## Install and configure

Requires Node.js 22 or newer and a Palatial workspace API key. Generation charges the shared workspace balance according to native postpaid stage billing. Your coding agent's model charges are separate.

### Plugin (recommended)

The plugin installs the MCP server and the Palatial skill together. Save your workspace key once, then add the plugin to the client you use:

```sh
npx --yes https://github.com/PalatialSim/palatial-agent-tools/releases/latest/download/palatial-agent-tools.tgz login
```

| | Codex | Claude Code |
|---|---|---|
| Add | `codex plugin marketplace add PalatialSim/palatial-agent-tools` | `claude plugin marketplace add PalatialSim/palatial-agent-tools` |
| Install | `codex plugin add palatial@palatial` | `claude plugin install palatial@palatial` |
| Update | `codex plugin marketplace upgrade palatial`, then install again | `claude plugin marketplace update palatial`, then `claude plugin update palatial@palatial` |
| Remove | `codex plugin remove palatial@palatial` | `claude plugin uninstall palatial@palatial` |

Start a fresh session and ask:

> Check that Palatial is connected.

The agent calls `palatial_check_connection`, which is free, reads only the workspace name and starts nothing.
If you registered Palatial with `palatial-agent setup` before, remove that registration first so the tools are not listed twice: `codex mcp remove palatial`, or `claude mcp remove --scope user palatial` and `rm -r ~/.claude/skills/palatial`.

### Command line and manual registration

```sh
npm install --global https://github.com/PalatialSim/palatial-agent-tools/releases/download/v0.1.27/palatial-agent-tools-0.1.27.tgz
palatial-agent login
palatial-agent doctor
palatial-agent setup --client codex
```

For Claude Code, use `palatial-agent setup --client claude-code`.
Run `palatial-agent doctor` in the terminal to check workspace access without creating an asset.
Start a fresh session in the configured client and confirm that `palatial_agent` appears in its tool list.
To update, run `palatial-agent update --apply` and restart the client.
To remove everything, unregister the server first, then delete the skill, the saved key and the package:

```sh
codex mcp remove palatial
claude mcp remove --scope user palatial
rm -r ~/.claude/skills/palatial
palatial-agent logout
npm uninstall --global @palatial/agent-tools
```

### API key

If the key is missing or invalid, check `PALATIAL_API_KEY` first because it overrides the key saved by `palatial-agent login`.
The plugin receives `PALATIAL_API_KEY` from your shell in both clients.
With `palatial-agent setup`, Codex does not pass it: use `palatial-agent login`, or add `env_vars = ["PALATIAL_API_KEY"]` under `[mcp_servers.palatial]` in the Codex `config.toml` again after each setup.
Never put API keys into tool arguments or chat.

Use `palatial-agent --help` for standalone CLI compatibility operations. Local CLI guidance is available through `palatial-agent guide`; these commands are separate from the MCP tool catalog.

## Development

```sh
npm run check
npm test
npm run test:package
npm run build:plugin
```

`plugin/` is everything a plugin user installs, for both clients: manifests, icon, skill and the bundled server `plugin/dist/palatial-agent.mjs`.
The repository is also the marketplace: `.claude-plugin/marketplace.json` for Claude Code and `.agents/plugins/marketplace.json` for Codex.
Run `npm run build:plugin` and commit `plugin/dist/` after changing `bin/` or `src/`; CI fails when they differ.
Keep the version in `package.json` and both `plugin.json` files equal: clients install an update only when the plugin version changes.

The normal `v*` Git tag workflow verifies package/tag version equality, runs checks, packs the tarball and publishes it with a SHA-256 checksum.
