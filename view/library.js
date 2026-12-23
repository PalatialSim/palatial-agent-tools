// Palatial's own 3D viewer, loaded from the Palatial site so that viewer changes reach installed plugins.
export const VIEWER_PATH = '/embed/viewer/v1/viewer.js';
const CONTRACT = 1;

// viewer_url comes from the MCP server, and the client lets this page load scripts from that site only.
export const libraryAddress = viewerUrl => new URL(VIEWER_PATH, viewerUrl).href;

export async function loadLibrary(viewerUrl, { load = address => import(address), waitMs = 30000 } = {}) {
  let timer;
  try {
    const library = await Promise.race([
      load(libraryAddress(viewerUrl)),
      new Promise((_, refuse) => { timer = setTimeout(() => refuse(new Error('timed out')), waitMs); })
    ]);
    if (library.contract !== CONTRACT || typeof library.createViewer !== 'function') throw new Error('unknown version');
    return library;
  } catch (cause) {
    throw new Error('The 3D viewer did not load in this window.', { cause });
  } finally {
    clearTimeout(timer);
  }
}
