import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { loadModel } from './load.js';
import { loadLibrary } from './library.js';

const element = id => document.getElementById(id);
const stage = element('stage');
let viewer;
let viewerUrl;
let latest = 0;
let loading;

function say(text, { failed = false } = {}) {
  element('status').textContent = text;
  element('status').hidden = !text;
  document.body.dataset.state = failed ? 'failed' : text ? 'loading' : 'shown';
}

function close() {
  viewer?.dispose();
  viewer = undefined;
  element('reset').hidden = true;
}

const app = new App({ name: 'Palatial preview', version: '1' }, {});

// The page's own link works wherever the client can open one; elsewhere the address is shown to copy.
function fail(message) {
  close();
  say(message, { failed: true });
  if (!viewerUrl || !element('open').hidden) return;
  element('status').append(document.createElement('br'), viewerUrl);
}

app.ontoolcancelled = () => { latest++; loading?.abort(); say('The preview was stopped.', { failed: true }); };
app.ontoolresult = async result => {
  const turn = ++latest;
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
  say('Loading the model…');
  try {
    const [library, { bytes, upAxis }] = await Promise.all([
      loadLibrary(viewerUrl),
      loadModel(async (offset, length) => {
        signal.throwIfAborted();
        const part = await app.callServerTool({ name: 'palatial_preview_part', arguments: { asset_id: info.asset_id, offset, length } });
        if (part.isError) throw new Error(part.content?.[0]?.text || 'The model could not be read.');
        return part.structuredContent;
      }, { onProgress: share => { if (!signal.aborted) say(`Loading the model… ${Math.round(share * 100)}%`); } })
    ]);
    if (turn !== latest) return;
    if (!viewer) {
      const created = await library.createViewer(stage).catch(cause => { throw new Error('This window cannot show 3D graphics.', { cause }); });
      if (turn !== latest) return created.dispose();
      viewer = created;
      stage.querySelector('canvas')?.setAttribute('aria-label', '3D model. Drag or use the arrow keys to rotate it, and plus or minus to zoom.');
    }
    await viewer.show({ bytes: bytes.buffer, upAxis }, { signal });
    if (turn !== latest) return;
    element('reset').hidden = false;
    say('');
  } catch (error) {
    if (turn !== latest) return;
    // The rest of the model is no longer needed.
    loading.abort();
    fail(`The model could not be shown here. ${error.message}`);
  }
};
const fit = context => { document.body.dataset.full = String(context?.displayMode === 'fullscreen'); };
app.onhostcontextchanged = context => fit({ ...app.getHostContext(), ...context });
app.onteardown = async () => { latest++; loading?.abort(); close(); return {}; };

element('reset').addEventListener('click', () => viewer?.resetView());
element('open').addEventListener('click', () => app.openLink({ url: viewerUrl }).catch(() => {}));
const KEYS = { ArrowLeft: [-0.15, 0], ArrowRight: [0.15, 0], ArrowUp: [0, -0.15], ArrowDown: [0, 0.15], '+': [0, 0, 0.9], '=': [0, 0, 0.9], '-': [0, 0, 1.1] };
stage.addEventListener('keydown', event => {
  if (!viewer || !KEYS[event.key] || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  viewer.turn(...KEYS[event.key]);
});
stage.addEventListener('webglcontextlost', () => { if (viewer) fail('The 3D view was closed to free memory. Ask to show the asset again.'); }, true);

app.connect().then(() => fit(app.getHostContext()), error => say(`The preview could not start. ${error.message}`, { failed: true }));
