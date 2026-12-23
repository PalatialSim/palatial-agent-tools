import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { loadModel } from './load.js';
import { loadLibrary } from './library.js';
import { describe, follow } from './follow.js';
import { heightFor } from './size.js';

const element = id => document.getElementById(id);
const stage = element('stage');
let viewer;
let viewerUrl;
let loading;

function say(text, { failed = false } = {}) {
  element('status').textContent = text;
  element('status').hidden = !text;
  document.body.dataset.state = failed ? 'failed' : text ? 'loading' : 'shown';
}

function close() {
  viewer?.dispose();
  viewer = undefined;
  note('');
  element('reset').hidden = true;
}

// The page reports its size once it knows the room it has. A first size that is too tall would be folded away.
const app = new App({ name: 'Palatial preview', version: '1' }, {}, { autoResize: false });

// The page's own link works wherever the client can open one; elsewhere the address is shown to copy.
function fail(message) {
  close();
  say(message, { failed: true });
  if (!viewerUrl || !element('open').hidden) return;
  element('status').append(document.createElement('br'), viewerUrl);
}

app.ontoolcancelled = () => { loading?.abort(); close(); say('The preview was stopped.', { failed: true }); };
app.ontoolresult = async result => {
  loading?.abort();
  const { signal } = loading = new AbortController();
  const info = result.structuredContent;
  if (result.isError || !info?.asset_id) {
    close();
    // The reason is written for the agent, which explains it in the conversation.
    return say('This asset cannot be shown in 3D. The reason is in the reply.', { failed: true });
  }
  element('name').textContent = info.name;
  viewerUrl = info.viewer_url;
  element('open').hidden = !(viewerUrl && app.getHostCapabilities()?.openLinks);
  // The model of an earlier result is not this one's.
  close();
  say(info.live ? describe(info) : 'Loading the model…');
  const call = async (name, args) => {
    signal.throwIfAborted();
    const answer = await app.callServerTool({ name, arguments: { asset_id: info.asset_id, ...args } });
    if (answer.isError) throw new Error(answer.content?.[0]?.text || 'The model could not be read.');
    const { unavailable } = answer.structuredContent;
    if (unavailable) throw Object.assign(new Error(unavailable), { unavailable: true });
    return answer.structuredContent;
  };
  if (info.unavailable && !info.live) return fail(info.unavailable);
  try {
    const last = await follow({ ...info }, {
      signal,
      read: () => call('palatial_preview_status'),
      show: status => showModel(status, call, signal),
      report: (status, shown) => {
        if (shown) { say(''); note(status.live ? describe(status) : ''); }
        else if (!status.model || status.live) say(`${describe(status)}\n\nThe model appears here once its colors are ready.`);
      },
      wait: pause(signal)
    });
    if (!last) return;
    if (last.state === 'FAILED' || last.state === 'CANCELED') {
      if (last.shown) note(last.message); else fail(last.message);
    } else if (!last.shown) fail(last.reason ?? 'This asset has no model to show.');
  } catch (error) {
    if (signal.aborted) return;
    if (error.shown && viewer) return note('Live updates stopped. Ask to show the asset again.');
    // The rest of the model is no longer needed.
    loading.abort();
    fail(`The model could not be shown here. ${error.message}`);
  }
};

function note(text) {
  element('note').textContent = text;
  element('note').hidden = !text;
}

async function showModel(status, call, signal) {
  const progress = share => {
    if (signal.aborted) return;
    const text = `Loading the model… ${Math.round(share * 100)}%`;
    if (viewer) note(text); else say(text);
  };
  const [library, { bytes, upAxis }] = await Promise.all([
    loadLibrary(viewerUrl).catch(error => { throw Object.assign(error, { final: true }); }),
    loadModel((offset, length) => call('palatial_preview_part', { model: status.model, offset, length }), { onProgress: progress })
  ]);
  signal.throwIfAborted();
  if (!viewer) {
    const created = await library.createViewer(stage).catch(cause => { throw Object.assign(new Error('This window cannot show 3D graphics.', { cause }), { final: true }); });
    if (signal.aborted) return created.dispose();
    viewer = created;
    stage.querySelector('canvas')?.setAttribute('aria-label', '3D model. Drag or use the arrow keys to rotate it, and plus or minus to zoom.');
  }
  await viewer.show({ bytes: bytes.buffer, upAxis }, { signal });
  element('reset').hidden = false;
}

// Waits, and keeps waiting while the page is out of sight.
const pause = signal => ms => new Promise(done => {
  const finish = () => {
    if (document.hidden && !signal.aborted) return;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', wake);
    signal.removeEventListener('abort', finish);
    done();
  };
  let due = false;
  const wake = () => { if (due) finish(); };
  const timer = setTimeout(() => { due = true; finish(); }, ms);
  document.addEventListener('visibilitychange', wake);
  signal.addEventListener('abort', finish);
});

const fit = context => {
  document.body.dataset.full = String(context?.displayMode === 'fullscreen');
  document.body.style.setProperty('--height', `${heightFor(context?.containerDimensions)}px`);
};
app.onhostcontextchanged = context => fit({ ...app.getHostContext(), ...context });
app.onteardown = async () => { loading?.abort(); close(); return {}; };

element('reset').addEventListener('click', () => viewer?.resetView());
element('open').addEventListener('click', () => app.openLink({ url: viewerUrl }).catch(() => {}));
const KEYS = { ArrowLeft: [-0.15, 0], ArrowRight: [0.15, 0], ArrowUp: [0, -0.15], ArrowDown: [0, 0.15], '+': [0, 0, 0.9], '=': [0, 0, 0.9], '-': [0, 0, 1.1] };
stage.addEventListener('keydown', event => {
  if (!viewer || !KEYS[event.key] || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  viewer.turn(...KEYS[event.key]);
});
// The viewer takes focus by script when it is clicked, which browsers mark like keyboard focus. Only someone who
// moves with Tab needs the mark. Coming in from the conversation, the page sees that key only as it is released.
const tabbed = event => { if (event.key === 'Tab') document.body.dataset.keyboard = ''; };
addEventListener('keydown', tabbed, true);
addEventListener('keyup', tabbed, true);
addEventListener('pointerdown', () => { delete document.body.dataset.keyboard; }, true);
stage.addEventListener('webglcontextlost', () => {
  if (!viewer) return;
  loading?.abort();
  fail('The 3D view was closed to free memory. Ask to show the asset again.');
}, true);

app.connect().then(() => { fit(app.getHostContext()); app.setupSizeChangedNotifications(); }, error => say(`The preview could not start. ${error.message}`, { failed: true }));
