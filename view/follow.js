// Follow a build while its preview is open: report each status, and show the model whenever there is a newer one.
export const POLL_MS = 10000;
export const MAX_PAUSE_MS = 120000;
const GIVE_UP_AFTER = 8;

// `first` is what the preview tool answered. A reopened conversation repeats an old answer, so an unfinished
// build is read again at once. Resolves with the last status, or undefined when `signal` ends it.
export async function follow(first, { read, show, report, wait, signal }) {
  let status = first;
  let shown;
  // Models that cannot be shown correctly, which a later stage may still replace.
  let refused;
  let failures = 0;
  for (let known = true; ; known = false) {
    try {
      if (!known) status = await read();
      if (signal.aborted) return;
      report(status, Boolean(shown));
      if (status.model && status.model !== shown && status.model !== refused?.model) {
        try { await show(status); } catch (error) {
          if (!error.unavailable || signal.aborted) throw error;
          refused = { model: status.model, reason: error.message };
        }
        if (signal.aborted) return;
        if (status.model !== refused?.model) {
          shown = status.model;
          report(status, true);
        }
      }
      failures = 0;
      if (!status.live) return { ...status, shown: Boolean(shown), reason: refused?.reason ?? status.unavailable };
      if (known) continue;
    } catch (error) {
      if (signal.aborted) return;
      // A finished model that cannot be drawn will not get better by waiting.
      if (error.final || ++failures >= (status.live ? GIVE_UP_AFTER : 1)) throw Object.assign(error, { shown: Boolean(shown) });
    }
    await wait(Math.min(POLL_MS * 2 ** failures, MAX_PAUSE_MS));
    if (signal.aborted) return;
  }
}

export function describe({ state, message, step, stages = [] }) {
  // What is being done now is closer to the truth than a stage that may cover several of them.
  if (state === 'RUNNING' && step) return step;
  // A stage this build does not need is neither ahead nor done.
  const needed = stages.filter(stage => stage.status !== 'skipped');
  if (state !== 'RUNNING' || !needed.length) return message || 'Building';
  const current = needed.find(stage => stage.status === 'running')?.label;
  const done = needed.filter(stage => stage.status === 'completed').length;
  return `${current ? `Building: ${current}` : 'Building'} (${done} of ${needed.length} stages done)`;
}
