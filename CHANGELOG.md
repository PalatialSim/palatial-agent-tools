# Changelog

## 0.1.27

- Replay a robot recording in an existing scene with five new tools: `palatial_create_simulation`, `palatial_get_simulation`, `palatial_start_simulation`, `palatial_stop_simulation` and `palatial_download_simulation`. Preparing uploads the recording and returns a plan for free. Starting needs your yes to that plan.
- Results say separately whether each replay finished, followed the recording and reached its goal.
- Simulations need an API key created after this feature was released. Older keys keep everything they could do before.
- Refusals keep the server's `field`, `user_action`, `current_revision` and `active_task_id`.

## 0.1.26

- The plugin now has a folder of its own, `plugin/`, with an icon and a README that says what it runs, sends and stores. Installing it no longer copies the package source or installs its npm dependencies. Update commands are unchanged.

## 0.1.25

- Install Palatial as a plugin in Codex and Claude Code. Both use the same MCP server and skill, and need no global npm package. See the README for the commands.
- Add `palatial_check_connection`: a free, read-only tool that confirms the connection and names the workspace. It creates, changes and charges nothing.
- `palatial-agent login --api-url URL` remembers another Palatial API address together with the key, so clients that drop shell variables use the right one.
- `palatial-agent doctor` also lists the workspace name.

## 0.1.24

- Guidance names only tools that exist. The parameter, recipe and troubleshooting pages sent agents to retired MCP tools such as `palatial_get_asset`; they now use `palatial_agent` or the matching terminal command.
- Setup can be repeated for Claude Code. A current registration is kept and one that points to another installation is replaced, unless it carries your own environment settings.
- Setup registers Homebrew's stable Node.js link, so the tools keep working after `brew upgrade`. Run setup again once to pick this up.
- Explain that Codex does not pass `PALATIAL_API_KEY` from the shell to MCP servers, and pass a custom `XDG_CONFIG_HOME` to it so the saved key is found.
- `palatial-agent update` no longer fails when a shared network address has used up GitHub's anonymous API limit. If an older version reports "Could not check GitHub Releases", install this release with the command in the README.
- `palatial-agent docs` and `doctor` read the current API page, which had outgrown the size limit.
- An asset outside the key's workspace is reported as denied access, without suggesting a credit problem.
- Add update and removal steps to the README.
- Offer Isaac Sim and MuJoCo as the simulators. Newton runs inside Isaac Sim 6.2, so `newton` is still accepted and the server builds it for Isaac Sim; a scene object target of `Newton` is packaged for Isaac Sim too.
- Retire `body_type` and `newton_solver`. The CLI still accepts them from existing request files and the server ignores them; the MCP no longer offers them. Every build is simulated after it is made, and that step decides which parts are rigid, deform or are jointed, so describe what should bend in `description`.
- Stop refusing a body type and Newton solver pair, and a `vbd` solver on Parametric Low, since neither setting is used.

## 0.1.23

- After Codex or Claude Code setup, use `palatial-agent doctor` in a terminal to check workspace access.
  Confirm that `palatial_agent` appears in a fresh client session.
- Explain how to replace an invalid API key without suggesting a credit problem.
- Correct the Claude Code setup command and point to the local `palatial-agent guide` command.

## 0.1.22

- Show which actions an asset supports when the API supplies `statusView.actions`.
  The MCP instructions distinguish single steps, source checks and whole-model edits.
  They also explain when to wait, resume, retry source preparation or download an export.
- Expose the server's compact `statusView` as `status_view` on client status reads while preserving the original response in `details`.
  Older responses without action hints remain supported.

## 0.1.21

- Start a scene with its recording time map: `palatial_create_scene` and the scene CLI accept the recording prep tool's `inputs-manifest.json` (exactly that name, `application/json`, at most 32 MiB) through `source_paths` or `sources`. Any other JSON file is still refused.
- Keep the Claude Code skill current: the MCP server refreshes an installed skill at startup when the package is newer, and `setup` also replaces copies installed before the ownership marker existed. Skills with your own edits or files are still left alone.
- Leave the route to the server when a request names none: the guidance no longer describes a client default, and such a request may carry `product_research`. Naming Diffusion or Parametric Low is unchanged.
- Remove the outdated 80-token minimum from the retry guidance.
- Correct the stated size limit of a Mad Max shape guide: the server accepts 96 MiB per file and 96 MiB together with photos. The client never enforced the old 20 MiB figure.
- Accept `parameters.face_budget` on Diffusion for a single rigid object (`structure: single_object`), from 2,000 to 200,000. The server chooses the triangle target when it is omitted.
- Correct the stated product video length limit: the server accepts up to 120 seconds (2 minutes).

## 0.1.20

- **Scene generation downloads & API parity:**
  - Support downloading delivered `scene.glb` viewer models (`viewer: true` / `kind: "viewer"` / `--viewer` via `/viewer-download`) and saved draft preview PNGs (`draft_views: true` / `kind: "draft_views"` / `--draft-views` / `scene-draft-views` via `/draft-views/file`).
  - Support optional `version` (`--scene-version`) on scene downloads (defaulting to the active server version while still verifying `ETag`, `Content-Length`, file signature, and SHA-256).
  - Document and handle asynchronous `202 Accepted` scene starts (`status: "preparing"` or `"uploading"`), customer-safe `progress` (`0`–`100`), `step`, lifecycle timestamps (`created_at`, `updated_at`, `completed_at`), `objects[].state`/`placement`, and `checkpoint_download.captured_at`.

## 0.1.19

- **Native Agent turns & file transport:**
  - Send local images, CAD/3D files, MP4/MOV videos, PDFs, and text documents in one `palatial_agent` or `startAgentWithFiles` call, using single multipart POSTs up to 64 MiB and resumable direct part uploads up to 1 GiB total.
  - Message an existing asset via `POST assets/{assetId}/agent` when `asset_id` is supplied; the Agent infers whether to edit in place or create a Variant from the message and project context.
  - Enforce the 300 MiB MP4/MOV product video size limit before transfer (60-second duration limit validated by the server).
  - Save digest receipts and confirmed upload parts locally so retries with the same `request_id` replay without re-sending bytes, resume interrupted direct uploads from the first unconfirmed part, or replay a lost completion response.
  - Bound Agent turn recovery with caller `request_id` preservation, `AGENT_TURN_OUTCOME_UNKNOWN` reporting, a four-send ceiling when `PALATIAL_HOST_TIMEOUT_MS` / `hostTimeoutMs` is configured, canonical receipt matching for omitted-ID retries, and automatic `503 RUN_RETRY_STARTING` replay honoring `Retry-After`.
- **Direct asset lifecycle MCP tools:**
  - Add `palatial_archive_asset` (`DELETE assets/{id}/archive`), `palatial_unarchive_asset` (`POST assets/{id}/unarchive`), and `palatial_retry_export` (`POST assets/{id}/retry-export`) with matching JavaScript client methods (`archiveAsset`, `unarchiveAsset`, `retryExport`).
- **Scene generation MCP tools & CLI (workspace-enabled beta):**
  - Register `palatial_create_scene`, `palatial_get_scene`, `palatial_message_scene`, `palatial_stop_scene`, and `palatial_download_scene`, along with CLI commands `scene-create`, `scene-get`, `scene-message`, `scene-stop`, and `scene-download` and JavaScript `messageScene`.
  - Support local and HTTPS scene sources for photos (`PNG`, `JPEG`, `WebP`, `HEIC`, `HEIF`, `TIFF`, `DNG`), videos (`MP4`, `MOV`, `MKV`, `WebM`, `INSV`), documents (`PDF`), and 3D scans, point clouds, and splats (`PLY`, `SPLAT`, `SPZ`, `KSPLAT`, `NPY`, `PCD`, `LAS`, `LAZ`, `E57`), plus `application/octet-stream` for HTTPS URLs.
  - Stream scene exports without a fixed size cap, support explicit checkpoint downloads (`checkpoint: true` / `--checkpoint`), and cancel failed download streams cleanly.
- **Asset creation, status & guidance improvements:**
  - Support `product_research` (`on`, `specs_only`, `off`) on Parametric Low in `create()` and the CLI, validating incompatible settings (`face_budget`, `collision_quality=x_high`, multiple engines, and photo counts above 15) before sending.
  - Allow Mad Max image requests to use the full server photo budget (up to 15 photos; 14 with a reference mesh; 13 with a reference mesh and video).
  - Surface `review_guidance` when an asset is in `REVIEW` status, correct CLI export cost wording, use neutral research status guidance, and document how to convert unsupported `.jt` and `.sldprt` files.

## 0.1.18

- Preserve generation descriptions beyond older client caps and relay the server-owned length validation.
- Read Mad Max combined input limits from the server contract instead of stale local guidance.

## 0.1.17 — optional Agent request identity

- Make `request_id` optional for `palatial_agent` and `requestId` optional for the JavaScript client. Each omitted-ID submission is new work; explicit identical IDs and input retain idempotent replay and billing protection.
- Forward omission to the server for ordinary intents. Local-file transport creates one identity per call and shares it across reservation, upload and submission without mutating caller input.
- Keep poll-only calls and native source-reservation requirements unchanged. Mutations are never retried automatically.

## 0.1.16 — one native unattended Agent entry

- Expose exactly one MCP tool, `palatial_agent`, for asset intent and polling. The server always executes unattended against saved project data through shared owning services; no caller execution policy, answers, selections or confirmations.
- Use `POST /external/agent` and `GET /external/agent/{id}`. The old `/agent/turns` path is removed without an alias. Legacy JavaScript/CLI operations remain available outside the MCP catalog.
- Integrate explicit local image/CAD/video files as transport: native unpaid reservation, verified multipart upload and saved exact-input replay after response loss. No API key is forwarded to storage and mutations are never automatically retried.
- Preserve host-owned structured media/download outcomes and native billing pauses. Keep this new Backend contract explicitly Dev-preview until owning promotion.

## 0.1.15 — optional Variant batch count

- Let the server model infer omitted batch `count` from feedback without a
  client-side default. An explicit count still wins and remains validated.
- Preserve omitted count through direct submission, optional free previews,
  signed-quote submission and exact idempotent replay.
- Explain `VARIANT_BATCH_COUNT_REQUIRED` for ambiguous requests and retain
  the normal server count cap, queueing and independent child billing.

## 0.1.14 — direct Variant batch submission

- Submit Variant batches with count, feedback and a stable `request_id` in one
  call; the server owns planning, pricing and admission when `quoteId` is omitted.
- Keep free `dryRun` previews and explicit signed `quoteId` submission available
  for callers who want to inspect and freeze a plan first.
- Preserve idempotent replay, independent child billing and queue semantics;
  mutation failures are never retried automatically by the client.
- Make direct submission primary in tool guidance and packaged examples.

## 0.1.13 — quoted Variant batches

- Add `palatial_create_variant_batch` and `palatial_get_variant_batch`, with
  matching API-client methods for server-owned batches of independent variants.
- Preview distinct model-generated requirements and total/per-item estimates
  with a free `dryRun`; submit the approved `quoteId` with a stable
  `request_id` sent as `Idempotency-Key`.
- Preserve queued children, partial failures, Viewer links and actionable
  server errors without client-side creation loops or automatic mutation retries.
- Document quote approval, per-child billing and safe replay in `palatial_guide`.
  Release after the batch API is deployed and verified.

## 0.1.12 — automatic mode on existing creation APIs

- Add `mode: auto` to the existing `palatial_create_asset` tool for text,
  photos and CAD, with optional quality/engine goals and free `dryRun`.
  Existing local file argument names are preserved and uploaded as unified
  `files`; HTTPS source URLs are passed as `urls`.
- Reuse the same automatic submission, idempotency identity, receipt and
  typed-error handling for the primary tool and `palatial_create_auto` shortcut.
  Both use the existing `/external/assets/create` with `mode: auto`.
- Keep explicit-mode creation and legacy `shape_model: auto` semantics.
  Automatic mode refuses manual settings, named views, video, shape guides and
  file-purpose overrides instead of dropping inputs or selecting defaults.
- Document the existing-API contract and automatic examples in the shared guide.
  Release only after those API routes serve automatic mode in the target environment.

## 0.1.11 — automatic asset generation

- Add `palatial_create_auto` and `PalatialClient.createAuto` to submit text,
  local photos/CAD or HTTPS sources to the shared automatic-generation API.
  The server selects the mode, required settings and reason; the client
  contains no route selection rules.
- Support free `dryRun` selection without asset creation or local submission
  receipts. Submissions send a stable `Idempotency-Key`, retained before the
  request and returned with the asset so identical replays recover uncertainty.
- Preserve typed selection errors and correction remedies, and document
  automatic selection, dry runs, input limits and replay recovery in the
  packaged MCP guide and Claude skill.
- Keep an existing asset ID in replay errors so its status can be inspected;
  allow automatic intake/selection three minutes without changing ordinary
  create or read deadlines.
- Release only after the target API serves `POST /external/assets/create/auto`.

## 0.1.10 — scene create-and-start and declared input purposes

- Converge the scene MCP surface to create-and-start, status, Stop and download,
  plus optional manual answers. New creates call the shared Nest one-shot start
  endpoint with local files or HTTPS source URLs and optional `auto_continue`.
- Stream large local files to the returned signed storage URL without forwarding
  the API key. Upload completion automatically starts the scene; callers never
  need generate, multipart operations, recover or retry-start.
- Preserve stable scene request UUIDs and explicit spending authorization.
  Previously uploaded source descriptors and legacy list/recover/retry client
  methods and cached deprecated tool calls remain compatible, while fresh MCP discovery omits them.
- Make download version optional while retaining accepted SHA-256 version,
  ETag, byte count, package digest and cached-receipt verification.
- Rewrite the packaged scenes guide around the four-operation flow and cover
  inline/URL start, signed streaming and failure identity, manual answers,
  cancellation, download integrity and deprecated client compatibility.



- Add `source: files` to `palatial_create_asset`: photos, 3D files and PDF
  datasheets in one `files` list, each 3D file with an optional `purpose`
  (`exact_geometry`, `shape_reference` or `unused`). It posts to the API's
  unified `POST /external/assets/create`, which chooses the route from the
  purposes with the same rules as the Palatial Dashboard and refuses an unclear
  purpose with `BUILD_INPUT_PURPOSE_REQUIRED`. Release this only after that
  endpoint serves the target environment; `text`, `image` and `cad` are unchanged.
- A `shape_reference` may also be a STEP, OBJ, STL or PLY file; the API converts it
  to a GLB before the Mad Max build reads it.

## 0.1.9 — create modes and live documentation checks

- Add explicit create modes with route-specific, typed parameters. The MCP
  requires modes for text/image and omits redundant shape/texture-model fields;
  the CLI/API client keeps legacy request files. Reject unsupported settings
  before submission.
- Simplify the MCP to rigid assets without body_type, auto_scale or replace_glass.
  Offer auto/low/medium/high/sdf collision quality; auto omits the API override
  (currently medium for Diffusion/Low). Keep legacy client requests compatible.
- Surface native research/build job status on INIT and detailed asset reads,
  including failures hidden by an asset still reporting INIT. Preserve both
  states, validate job/asset binding and report inaccessible job status as unknown.
- Add MP4/MOV video input and Mad Max scanned GLB references; enforce mode,
  research, photo-count, engine and face-budget limits.
- Check docs.palatial.cloud on every MCP startup with persistent article hashes,
  changed-page excerpts, offline fallback, palatial_check_docs and CLI docs.
  The packaged skill directs agents to the live API reference.


- Share the validated reprocess feedback schema across MCP and the API client;
  add `palatial-agent reprocess --asset-id ID --request repair.json`.
- Align reprocessing with the overwrite-only API; independent versions use
  `palatial_create_variant`. Feedback edits require an explicit stage and carry
  the selected source run and supported processing settings.

- Preserve sanitized billing metadata, advisory balance warnings, and financial
  error codes through the client, submission receipts, and MCP responses.
- Record definite generation-start rejections as `rejected`, with consistent
  top-up guidance in MCP. Keep recovery guidance for uncertain submissions.
- Explain route start minimums, postpaid stage charges, normal checkpoint
  auto-resume, and same-asset resumption after a posted top-up leaves the
  shared net balance positive. Export itself does not consume tokens; a later
  paused run can use an earlier export only while the server exposes its key.
- Retire the public Parametric `medium` effort; new requests use `low` or
  `mad_max`.
- Wrap array-valued list and batch results in MCP `structuredContent` records
  while keeping their raw JSON in the text response, as required by the MCP
  result schema.

- A 4xx response now carries the API's own reason, for example
  `Invalid request (HTTP 400). BAD_REQUEST: <message>`. Only the structured
  `code` and `message` fields are read, bounded to 500 characters and
  redacted; any other response body stays out of the error.
- A create the API rejects with a 4xx records `status: rejected`, the HTTP
  status and the reason in its recovery receipt instead of
  `submission_outcome_unknown`, since nothing was created.


## 0.1.8 — reprocess wording for researching jobs

- The `palatial_reprocess_asset` description, README and troubleshooting
  guidance match the API: without `from`, a researching job retries its failed
  or stopped model build, delivery or completion, whether or not it already
  has pipeline work; with `from`, the call always reprocesses that stage.

## 0.1.7 — stop and retry researching jobs

- `palatial_reprocess_asset` accepts a request without `from`. A researching
  job (`effort: mad_max`, or a create with a video) that failed before it
  reached the pipeline retries its failed research or model build that way,
  at the same price as the Dashboard retry. Every other asset still needs a
  stage, and the API says so.
- `palatial_cancel_asset` is documented to stop a researching job that is
  still researching or waiting for its build to start, which the API now
  supports.
- `palatial_get_asset` reports `generation_route` while a job runs, because
  the status route the tool polls now carries `generationAgent`.

## 0.1.6 — product research mode

- `palatial_create_asset` accepts `product_research` (`on`, `specs_only`, or
  `off`) on an image request with `effort: mad_max`. `on` is the default and
  researches the real product on the web, its pages and its product photos.
  `specs_only` reads the web for identity and specifications but uses no web
  images, so the model is built only from the uploaded images. `off` looks
  nothing up and builds from the uploaded images and description alone.
- A narrowed mode on any other route, or without images, is refused before
  anything is sent, because the API would accept it and do nothing.
## 0.1.5 — public generation route on asset reads

- The API now publishes how an asset was built as `generationAgent`
  (`diffusion`, `parametric`, or `mad_max`) and names the Mad Max progress
  blocks `madMaxBuild`, `madMaxBuildHistory`, and `madMaxSimulation`.
  `palatial_get_asset` surfaces the label as `generation_route` with a note on
  how to request that route again; records without the field are unchanged.
- `mad_max` is a route label, not a `shape_model` value. A request that copies
  it into `shape_model` is refused before anything is sent, with the correct
  form (`shape_model: parametric`, `effort: mad_max`) in the message.
- `generationRoute()` and `createOptionsForRoute()` are exported from the client
  for integrations that translate a finished asset into a new request.
- Packaged guidance covers reading the route back and warns against replaying a
  record's `parameters` block as a create.

## 0.1.4 — WebP reference images

- `palatial_create_asset` accepts WebP reference images for single-image,
  named multiview, Parametric multi-image, and CAD reference requests, and
  uploads them as `image/webp` multipart parts. Its schema and packaged
  guidance now match the external create contract.
- The guidance now marks the legacy `reconstruct` field as ignored by the
  current Queue. Supplied views still reach generation; one image does not
  trigger synthetic view generation.

## 0.1.3 — direct create route capabilities

- `palatial_create_asset` now forwards `effort` for Parametric text and image
  builds (`low`, `medium`, `mad_max`) and `reconstruct` for image requests.
- CAD reference images are optional. Without one, the client uploads only the
  mesh and leaves texture generation off by default. Direct meshes may specify
  an exact `meters_per_unit` instead of named `units`.
- A GLB that contains bound embedded textures can request appearance preservation;
  the API inspects the bytes before accepting it. Other direct mesh formats
  still cannot prove external texture sidecars from one upload.
- The MCP schema, packaged guidance, and transport tests reflect these routes.

## 0.1.2 — create parameter parity

### Create parameter parity

- `palatial_create_asset` accepts `body_type`, so a request can ask for a soft
  object (cloth, garments, cable, rope) rather than only a rigid one, with
  `newton_solver` beside it. The API silently swaps a solver the body type
  cannot use, so a contradictory pair is refused here and the error names the
  value that body type accepts.
- `repair_mesh`, `replace_glass`, and `auto_scale` are accepted on every source.
- CAD requests accept `regenerate_parts`, `keep_existing_textures`,
  `keep_existing_shape`, and `physics_validation_only`, so a mesh that is
  already correct can go through collision, physics and validation without
  having its appearance or parts rebuilt. The combinations that contradict each
  other are refused before anything is spent.
- The parameter reference documents all nine, the worked requests gain a soft
  object and a keep-what-was-supplied CAD example, and the existing test that
  pins the reference against the schema now covers them.
- Keeping a CAD appearance is refused up front on the formats that cannot carry
  one. A direct mesh is a single uploaded file, so it cannot prove the material
  and texture sidecars an authored appearance lives in, and the API refuses the
  request. `keep_existing_textures`, `physics_validation_only`, and
  `apply_textures: false` are now rejected for OBJ, GLB, GLTF, STL, PLY, and FBX
  with a message naming the formats that do work, rather than reaching the API
  as an error code with no field attached.

Deliberately still not accepted: `quad_topo`, which the API rejects at any value
but its default; `reconstruct`, which the file inputs already decide;
`meters_per_unit` and `source_up_axis`, which are the canonical forms of the
`units` and `up_direction` fields already accepted.

## 0.1.1 — agent usage guidance

### Agent guidance

- Packaged usage guidance under `skills/palatial/`: a workflow overview, a full
  `palatial_create_asset` parameter reference with defaults and cross-field
  rules, worked requests for each input type, and a troubleshooting guide.
- `palatial_guide` MCP tool, so any client including Codex CLI can read that
  guidance locally without an API call.
- `palatial-agent guide [--topic <topic>]` prints the same guidance as Markdown,
  so a person can read what their agent reads without a key or a network call.
- The same four documents are published as `palatial://guide/*` MCP resources.
- `palatial-agent setup` installs the guidance as a Claude Code skill in
  `~/.claude/skills/palatial`, refreshes its own copy on a later run, and
  refuses to overwrite a skill it did not write.
- Claude skill ownership now uses a package marker plus per-file SHA-256 hashes,
  rejects symlink and edited-file targets, stages the whole tree before an
  atomic replacement, permits an intentional symlinked Claude config root,
  refreshes owned installs across package file additions/removals, and makes
  partial setup return a nonzero status.
- Create validation now matches source-specific API rules, including field
  applicability, workspace/name constraints, and format-specific CAD units and
  up-axis requirements.
- Failed assets require explicit user confirmation through
  `allow_failed_export` before the client can make a billable export request.
- Parameter guidance records effective collision and mesh defaults without
  exposing internal provider routing, and guide responses no longer duplicate
  the full document in structured output.
- Server instructions now point a client at the guidance before its first
  create call.
- Tests assert that the parameter reference documents every field and every
  closed value the create schema accepts, so a new parameter cannot ship
  undocumented.
- The folded-in asset recovery notes replace the unreferenced
  `skills/palatial-asset-recovery.md`, which no client ever loaded.

### Changed

- `palatial-agent setup --dry-run` now prints an object with `commands`, plus
  `claude_code_skill` when Claude Code is in scope, instead of a bare array.

## 0.1.0 — first public release

This release provides the Palatial public thin client for Codex CLI and Claude
Code. It runs as a local stdio MCP server, sends only explicitly selected
inputs to the Palatial API, and keeps generation and provider orchestration on
Palatial infrastructure.

### MCP tools

- `palatial_doctor` — check authentication, connectivity, package version, and
  available updates.
- `palatial_create_asset` — create text, image, multiview, or CAD assets.
- `palatial_get_asset` — poll an existing asset without creating a replacement.
- `palatial_get_asset_details` — retrieve the full asset record.
- `palatial_list_assets` — list workspace assets with search and status filters.
- `palatial_batch_get_statuses` — check up to 100 assets in one request.
- `palatial_get_pipeline_progress` — inspect stage-level processing progress.
- `palatial_create_variant` — create an independent asset variant using feedback.
- `palatial_reprocess_asset` — reprocess from a pipeline stage in place or as a
  variant.
- `palatial_download_asset` — download a READY export ZIP with a SHA-256 receipt.
- `palatial_cancel_asset` — cancel queued, active, or paused processing.

### CLI and release operations

- Private API-key login, logout, and read-only doctor checks.
- Codex CLI and Claude Code MCP registration, including dry-run setup.
- Semantic package and MCP server version alignment.
- `palatial-agent update` to check the latest GitHub Release.
- `palatial-agent update --apply` for an explicit global update.
- Cached update checks with a 24-hour interval and restart guidance.
- Release changelog and versioned GitHub Release tarball distribution.

### Safety and transport

- Local stdio transport; no local GPU, inbound port, Docker daemon, or hosted
  MCP server is required.
- HTTPS-only Palatial API requests and credential redaction in errors.
- No automatic retry of ambiguous create, variant, reprocess, or cancel writes.
- Local recovery receipts for accepted submissions.
- Export redirect credential isolation and ZIP SHA-256 verification.
- Existing output files are preserved; downloads are not silently overwritten.
- Input and download size limits, source-specific validation, units, axes,
  articulation, segmentation, texture, and decimation controls.

### Validation

- Node.js 22+ support.
- Contract and MCP transport tests with fixture-only API calls.
- Cross-platform CI on Ubuntu, macOS, and Windows.
- Clean-package installation and stdio MCP smoke validation, built from the
  current checkout on every supported CI operating system.
- No production generation canary or native simulator acceptance is implied by
  this release; those remain separate release checks.

After updating, restart Codex or Claude Code so it launches the new MCP process.
