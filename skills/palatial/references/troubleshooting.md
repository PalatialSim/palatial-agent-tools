# When something goes wrong

In a coding agent, use the MCP tool `palatial_agent`.
Pass `asset_id` with a message to ask about, change, repair, stop or download an existing asset, and poll the returned `id` with `turn_id` alone.
The `palatial-agent` commands below run in a terminal and read or change the same assets.

## A create call errored

For a generation-start rejection, look for `tokens.required`. Report the route
minimum, `tokens.balance`, and `tokens.shortfall`; nothing was created. Tell the
user to add enough tokens to meet that minimum, then submit once. Do not retry
automatically or promise automatic resume for a rejected create. Its local
submission receipt is marked `rejected`; this is a definite rejection, not an
uncertain submission.

For a postpaid credit rejection (`billingMode: postpaid_stage_v1` or
`reason: insufficient_credits`), report the supplied net `tokens.balance` and
top-up guidance. The shared organization/workspace balance must be above zero
for the paused run to resume. Do not start checkout or retry generation
automatically.

If a submission times out or its outcome is unclear, it may still have been
accepted. The error carries the path of a local recovery receipt holding the
request ID, name, source, time, and status `submission_outcome_unknown`.

Do not submit again. Tell the user to open the Palatial dashboard and check
whether the asset exists, and give them the receipt path. The receipt is
evidence for a human, not server-side idempotency, so nothing about it makes a
retry safe.

## The job failed

`palatial-agent status --asset-id ID` reports `PROCESSING_FAILED` and includes
`failure_guidance` with the failed stage.

- Keep the top-level `asset_id` from the response as the canonical ID. Do not
  substitute a nested `details.id` unless the API calls it the asset ID.
- Stop polling. A terminal failure does not become ready later.
- A failed validation stage does not always mean nothing was produced. Do not
  request a partial export automatically. Ask the user first; after confirmation,
  run `palatial-agent download` once with
  `--allow-failed-export`, then label any package partial or unvalidated and
  name the stage that failed.
- Only successfully completed stages are charged; failed stages are not charged.
  Reprocessing uses per-stage completion billing and needs the user's
  confirmation first.
- Never create a replacement asset to find out what happened.

Report the failure reason, the failed stage, the dashboard link, and the
support path. Ask before doing anything that spends more.

## The job is in review

`REVIEW` means the attempt did not finish cleanly and Palatial staff are
reviewing it. The asset is held, not lost: the same asset becomes `READY` or
`PROCESSING_FAILED` once reviewed, usually within about two hours. The status
result carries `review_guidance`. Keep the asset ID and poll at a relaxed
interval. Do not create a replacement or reprocess on your own; that starts a
separate paid build. Cancel is accepted if the user no longer wants the asset.

## The job was canceled or paused

Canceling stops the work. It does not imply a refund and it does not delete
anything already downloaded.

For `PROCESSING_PAUSED`, first distinguish the checkpoint type. When
`billing.paused: false` and `run.awaitingContinue: true`, it is a normal pause
between stages: Palatial resumes automatically in about a minute while the
balance is above zero. Keep polling the same asset and do not reprocess or
create. When `billing.paused: true` with `pauseReason: insufficient_credits`,
report `billing_guidance`, the shared balance, and the asset ID. Running stages
can complete after the balance reaches zero and leave debt. A payment started
is not yet a posted credit. When credit posts, it offsets debt first; once the
net balance is above zero, the server automatically resumes the same asset.
Read `status_view` from `palatial-agent status` for the state and stage.
Do not create, make a Variant or reprocess as a resume action,
and do not start checkout automatically. Recommended balances of 10 or 20 tokens
are advisory, not required top-up amounts.

For any other pause reason, report `billing.pauseReason` and `status_view.message`
as returned rather than assuming it needs a top-up. A negative
balance alone does not mean a running stage is paused.

## The user wants another asset built the same way

Read `generation_route` from `palatial-agent status` (or `generationAgent` in
`details`). `diffusion` and `parametric` map straight to `shape_model`.
`mad_max` maps to `shape_model: parametric` plus `effort: mad_max`. Do not send
the record's `parameters` block back as a create request: it contains
server-owned progress fields that the API rejects or ignores, and a `shape_model` of
`mad_max` is refused by this client.

## The user wants a change to a finished asset

Two different results, and the difference matters. With `palatial_agent`, say in
the message which one the user wants.

| | Variant | Reprocess |
| --- | --- | --- |
| Produces | A new independent asset with its own ID | A new run on the same asset |
| Source asset | Preserved | Current outputs **replaced** by in-place reprocessing |
| Takes | `feedback` describing the change | `from`, optional `feedback` and `sourceRunId`, or no stage for researching-job recovery |
| Needs | The workspace `asset:variant-create` capability | Nothing extra |

Use a variant when the user wants a different version and wants to keep the
original. Use reprocess when a specific stage needs rerunning. Confirm before
either, and say out loud when `overwrite` will replace existing outputs.

For a repair, collect the requested change and what should remain unchanged.
Send it in `feedback` (up to 4,000 characters), with `from` and the chosen
`sourceRunId`. Set `mode: "auto"` for downstream work and validation. Preserve the
source identity and report a missing checkpoint as unavailable; a new generation
requires separate authorization. `destination: "variant"` is not supported by
reprocess; ask `palatial_agent` for a Variant to get an independent version.

A researching job (`effort: mad_max`, or a create with a video) can fail or be
stopped in its model build, its delivery or its completion. Run
`palatial-agent reprocess` with an empty request (`{}`) and the same asset retries that work
the same way as the Dashboard retry. There is no fixed price: a retry needs a
positive token balance, each completed step is charged, and it pauses when tokens
run out and resumes after a top-up. A new asset has its own start minimum, which
the server names when the balance is short. A model retry starts paid work, so
confirm first. When the job offers no retry, the call says so, and a new asset is
the way to build it again. Passing `from` always reprocesses that pipeline stage
instead.

## Media is pending, unavailable, or missing

Read `details.media` from `palatial-agent status` before downloading. It reports
`mesh`, `texture`, and `export` separately. `available` includes an API `href`,
not a signed URL. `pending` with `MEDIA_NOT_READY` means poll the same asset;
a billing or input pause may need action. `unavailable` with
`MEDIA_NOT_SUPPORTED` means the route does not produce that representation;
with `MEDIA_GENERATION_FAILED`, generation ended without it. Do not poll those
media types. `missing` with `MEDIA_ARTIFACT_MISSING` means the expected stored
output is absent: contact support with the asset ID and correlation ID.

`unknown` with `MEDIA_STORAGE_UNAVAILABLE` means storage could not be checked;
wait and poll, without treating it as an absent artifact. Its download response
is 503 and retryable.

Direct API downloads return 409 `MEDIA_NOT_READY` (retryable), 422
`MEDIA_NOT_SUPPORTED`, 409 `MEDIA_GENERATION_FAILED`, or 404
`MEDIA_ARTIFACT_MISSING` (the latter three are not retryable). An unknown asset
can fail the API-key scope check with 403, or return 404 `ASSET_NOT_FOUND` at
the service boundary. A 404 alone is not evidence that generation is pending.
Texture is a textured GLB, not a standalone texture image. Some routes provide
an authored USD export without separate mesh or texture GLBs. `READY` alone
never promises all representations. The manifest covers default media URLs,
not the optional legacy `final_viewer=true` texture representation.

## The download failed

Export itself does not consume tokens, and the client does not automatically
retry a failed download. Tell the user what happened and let them decide.
A first export requires a positive shared net balance. A previous server export
remains downloadable at zero or negative balance only while the server exposes
an `export.key`, including during a later paused run. `export.status: READY`
alone is not sufficient; let the download reach the server to check it.

If the output directory already holds a file for that asset, the client refuses
rather than overwriting. Use a new directory. When a previous download and its
receipt are both intact and the checksum matches, the client reuses the local
file without downloading it again.

## Authentication and access errors

| What you see | What it means |
| --- | --- |
| Not authenticated | No key reached the tools. The user runs `palatial-agent login` in a terminal; the saved key works in every client. Codex does not pass `PALATIAL_API_KEY` from the shell to MCP servers. |
| Invalid or expired API key | The key was rejected. The user checks it in the Palatial dashboard. |
| Generation-start `insufficient_tokens` | Read `tokens.required`, `tokens.balance` and `tokens.shortfall`. Nothing was created; add enough tokens to meet the route minimum, then submit once. |
| Paused-run `insufficient_credits` | The shared organization/workspace net balance must be above zero. Report the numeric balance when returned. Credit-paused jobs resume on the same asset after enough credit posts to cover debt and leave a positive balance. |
| Access denied (`ASSET_SCOPE_DENIED`) | The asset ID is mistyped, or belongs to a workspace this key cannot read. Use a key created in the asset's workspace. |
| Access denied or insufficient credits | A legacy response without a specific billing code. The user checks workspace permissions and balance in the dashboard. |
| Asset or workspace not found | Usually a mistyped asset ID, or a key scoped to a different workspace. |
| Request conflicts with asset state | The asset is not in a state that allows this, for example requesting a first export before outputs are ready. |
| Rate limit reached | Wait and retry reads. Do not retry writes automatically. |

Never ask the user to paste a key into the conversation, and never put one in a
tool argument or a command line.

## The tools are missing entirely

The user reruns `palatial-agent setup` and starts a fresh coding-agent session.
An MCP process already running keeps its old version until the client restarts.

## INIT while research has already failed

Mad Max and video builds have a native research/build job before the Queue
starts. While the asset says INIT, `palatial-agent status` includes its generation_job.
Check that job separately: failed does not become success because the asset
still says INIT. Report its error, message and both IDs; a missing job response
means unavailable, not running or successful. A question or automation.blocked
needs attention in the dashboard. Never create a replacement merely to poll.

product_research_evidence_missing means research could not retain a usable
product view. A useful real-product identity, page or reference photo may be
needed. Preserve the existing run; do not retry or spend on another build
without user authorization.

## An Agent interaction is pending or its submission is uncertain

Poll `palatial_agent` with the receipt's `id` as `turn_id`. A completed turn means
that interaction finished; inspect its reply, question, references, confirmation
and media before deciding the next step. It does not mean generation completed.
If submission timed out, preserve the same explicit or saved `request_id` and
identical input for replay. `request_id` is optional, but a call without it is
a new request and must not be used to retry an uncertain submission. Never make a replacement request ID to retry. Report structured server
errors unchanged. Do not answer a question, pick references, or confirm a paid
proposal automatically to recover from an error.

A stop recorded as requested during planning has not cancelled the build yet.
Wait for the terminal turn's `result.stop`: native stop runs after the planner
releases its lifecycle lease. A pinned legacy conversation returns 409
`AGENT_LEGACY_CONVERSATION`; a disabled workspace returns 409
`AGENT_UNAVAILABLE`. Explain the refusal and preserve the project identity;
do not silently switch to low-level generation.

## An Agent reply's download link does not work

Read `downloads` from `palatial_agent` (when polling with `turn_id`) and use the
exact host-resolved `downloadUrl` for the requested media type. The Palatial planner sees
only the stable API `href`; do not reconstruct a signed token from its reply.
Read the turn again for a freshly resolved URL after expiry, or use `href`
with the API key through the native media endpoint. Check structured per-media
errors (`{ href, error: { code, statusCode, message, retryable } }`) and the
`media` manifest. Reading the turn revalidates read and export permissions. A
completed turn alone proves neither output availability nor completed generation. Existing permissions and billing still
apply; never create a replacement asset to repair a URL.
