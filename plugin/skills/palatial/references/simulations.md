# Robot simulations

Replay a robot recording in a scene your workspace already has, and get measurements for each replay. The public API, MCP and Dashboard share one simulation service: a simulation prepared here also appears in the Dashboard of the person who owns the API key.

This version uses existing scenes only. It cannot build a scene, or simulate a robot without a recording. Simulations currently charge no tokens. The spending cap limits the compute of one run: 25 USD by default, 1,000 USD at most.

## Workflow

| Step | MCP tool | JavaScript | Starts work |
|---|---|---|---|
| List scenes and recent simulations | `palatial_get_simulation` without `task_id` | `getSimulation({})` | no |
| Prepare or change | `palatial_create_simulation` | `createSimulation(input)` | no |
| Start | `palatial_start_simulation` | `startSimulation(input)` | **yes** |
| Follow | `palatial_get_simulation` with `task_id` | `getSimulation({ task_id })` | no |
| Stop | `palatial_stop_simulation` | `stopSimulation({ task_id })` | no |
| Download | `palatial_download_simulation` | `downloadSimulation({ task_id, output_dir })` | no |

1. **Choose a scene.** List the scenes and take `scene_id` and `version` from `scenes`. A recording can be replayed only in a scene built from that recording, so most scenes are in `unusable_scenes` with the reason. If several scenes fit, ask the user. `available: false` with `starting: true` means the service is waking up; list again after a few seconds.
2. **Prepare.** Pass a UUID `request_id`, `recording_path`, `scene_id`, `scene_version` and any settings the user gave. The files are uploaded and the plan comes back.
   - `status: "uploading"` or `"preparing"`: call again with exactly the same input. Nothing is sent twice.
   - `next_action: "provide_inputs"`: read `missing_inputs`. Each entry has a `field` and a `reason`. `field: "scene"` means this scene cannot replay this recording; choose another one or tell the user why.
   - `next_action: "start"`: the plan is ready.
   - To change a setting, call again with the same `request_id` and the new value. Other inputs stay.
3. **Ask.** Show the user the scene, number of replays, estimated minutes and spending cap, and wait for a yes. "Run a simulation" is a request to prepare one. It is not approval of a plan the user has not seen.
4. **Start** with `expected_revision` and `plan_digest` from the plan they approved, and `confirm_spend: true`. Repeating the call returns the same run.
5. **Follow.** Read every 15 to 30 seconds while `next_action` is `wait`. A run takes about ten minutes, and longer when it waits behind others. `status: "unknown"` means keep reading; never start a replacement.
6. **Report and download.** Report the three answers below, then download if the user wants the files.

## Recordings

- **DROID folder:** `trajectory.h5` and exactly one `metadata_*.json` at the top, and `recordings/MP4/*.mp4`. Only these files are uploaded. Raw ZED files and calibration files are not used. The recording names its robot.
- **MCAP file:** also needs `calibration_mapping_path`, `robot` (from the list) and `goal`.

Without a `goal`, a DROID recording is replayed only to measure how closely the robot follows it. To judge a placement, prepare the draft with its scene first, read `scene_elements`, and pass their `element_id` values as `object_element_id`, `target_element_id` and `support_element_id`.

## Reading the result

`completed` means the run ended and its files are ready. It is not success. Three answers stay separate, in `result` and for each replay:

| Question | Field | Values |
|---|---|---|
| Did the replay finish? | `run` | `finished`, `failed`, `cancelled`, `unknown` |
| Did the robot follow the recording? | `tracking` | `passed`, `failed`, `not_measured` |
| Did it reach the goal? | `goal` | `reached`, `not_reached`, `no_goal`, `not_measured` |

`measurements` holds the values and limits behind `tracking`. Say "not measured" for a missing value, never zero or passed.

## Refusals

| Code | Meaning |
|---|---|
| `API_KEY_ACTION_DENIED` | The key was made before simulations existed. The user creates a new key in workspace settings and signs in again. |
| `confirm_spend_required` | No consent was sent. Nothing started. |
| `SIMULATION_PLAN_CHANGED` | The plan differs from the approved one. Read it and ask again. |
| `SIMULATION_WORKSPACE_BUSY` | `active_task_id` is running. One simulation runs per workspace. |
| `SIMULATION_INPUT_INVALID` | `field` and the message say what to fix. |
| `SIMULATION_TASK_READ_ONLY` | It has started or ended. Prepare a new one with a new `request_id`. |
| `SIMULATION_PLAN_UNAVAILABLE` | The service is still waking up. Send the same request again. |
| `NOT_FOUND` "Simulation tasks are unavailable" | Simulations are off for this workspace. |

A start can also be refused by the simulation service. The simulation then stays a draft with the reason in `error`. Change the input it names, show the new plan and ask again. The same plan would be refused again.
