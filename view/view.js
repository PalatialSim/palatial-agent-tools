import { App } from '@modelcontextprotocol/ext-apps/app-with-deps';
import { ACESFilmicToneMapping, Box3, Color, Mesh, PMREMGenerator, PerspectiveCamera, RepeatWrapping, Scene, Sphere, Spherical, Texture, WebGLRenderer } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { loadModel } from './load.js';
import { standUp } from './orientation.js';

const element = id => document.getElementById(id);
const canvas = element('view');
let stage;
let viewerUrl;

function say(text, { failed = false } = {}) {
  element('status').textContent = text;
  element('status').hidden = !text;
  document.body.dataset.state = failed ? 'failed' : text ? 'loading' : 'shown';
}

// Embedded textures are decoded here because the loader reads them through blob: addresses, which the
// page's content policy refuses.
const embeddedTextures = parser => ({
  name: 'embedded-textures',
  async loadTexture(index) {
    const { json } = parser;
    const definition = json.textures[index];
    const image = json.images?.[definition.source];
    if (image?.bufferView === undefined) return null;
    const bytes = await parser.getDependency('bufferView', image.bufferView);
    const texture = new Texture(await createImageBitmap(new Blob([bytes], { type: image.mimeType }), { colorSpaceConversion: 'none' }));
    const sampler = json.samplers?.[definition.sampler] ?? {};
    texture.flipY = false;
    texture.wrapS = WRAPPING[sampler.wrapS] ?? RepeatWrapping;
    texture.wrapT = WRAPPING[sampler.wrapT] ?? RepeatWrapping;
    texture.needsUpdate = true;
    parser.associations.set(texture, { textures: index });
    return texture;
  }
});
// glTF sampler codes to three.js wrapping modes: clamp and mirror; everything else repeats.
const WRAPPING = { 33071: 1001, 33648: 1002 };

function createStage() {
  const renderer = new WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = ACESFilmicToneMapping;
  const scene = new Scene();
  scene.background = new Color('#030303');
  const environment = new PMREMGenerator(renderer);
  scene.environment = environment.fromScene(new RoomEnvironment(), 0.04).texture;
  environment.dispose();
  const camera = new PerspectiveCamera(35, 1, 0.01, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  controls.enablePan = false;
  // The page sits in a scrolling conversation, so the wheel zooms only once the model has been clicked.
  controls.enableZoom = false;
  canvas.addEventListener('pointerdown', () => { canvas.focus(); controls.enableZoom = true; });
  canvas.addEventListener('blur', () => { controls.enableZoom = false; });

  // Draw only while something moves; a conversation can hold several previews.
  let frame = 0;
  const draw = () => {
    frame = 0;
    if (controls.update()) request();
    renderer.render(scene, camera);
  };
  const request = () => { frame ||= requestAnimationFrame(draw); };
  controls.addEventListener('change', request);
  const resize = () => {
    const { clientWidth: width, clientHeight: height } = canvas;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    request();
  };
  new ResizeObserver(resize).observe(canvas);

  let model;
  const home = () => {
    // Fit the bounding sphere in the narrower direction of the view.
    const half = Math.min(camera.fov, 2 * Math.atan(Math.tan(camera.fov * Math.PI / 360) * camera.aspect) * 180 / Math.PI) * Math.PI / 360;
    const distance = 1 / Math.sin(half) * 1.05;
    // From this corner the front shows whether the model faces +Z, as glTF asks, or +X.
    camera.position.set(0.8, 0.5, 1).normalize().multiplyScalar(distance);
    controls.target.set(0, 0, 0);
    controls.minDistance = 1.1;
    controls.maxDistance = distance * 4;
    controls.update();
    request();
  };
  const turn = (theta, phi, zoom = 1) => {
    const place = new Spherical().setFromVector3(camera.position);
    place.theta += theta;
    place.phi = Math.max(0.05, Math.min(Math.PI - 0.05, place.phi + phi));
    place.radius = Math.max(controls.minDistance, Math.min(controls.maxDistance, place.radius * zoom));
    camera.position.setFromSpherical(place);
    controls.update();
    request();
  };
  return {
    home,
    turn,
    show(object, up, front) {
      if (model) scene.remove(model);
      // Center the model and scale it to a sphere of radius 1, so near and far planes suit every size.
      const holder = new Scene();
      object.applyMatrix4(standUp(up, front));
      object.updateMatrixWorld(true);
      const sphere = new Box3().setFromObject(object).getBoundingSphere(new Sphere());
      if (!(sphere.radius > 0)) throw new Error('The model file is empty.');
      holder.add(object);
      holder.scale.setScalar(1 / sphere.radius);
      holder.position.copy(sphere.center).multiplyScalar(-1 / sphere.radius);
      model = holder;
      scene.add(holder);
      resize();
      home();
    },
    dispose() { cancelAnimationFrame(frame); controls.dispose(); renderer.dispose(); renderer.forceContextLoss(); }
  };
}

async function parse(bytes) {
  const loader = new GLTFLoader();
  loader.register(embeddedTextures);
  const { scene } = await loader.parseAsync(bytes.buffer, '');
  let unmapped = false;
  scene.traverse(object => {
    if (!(object instanceof Mesh)) return;
    for (const material of [object.material].flat()) {
      if (object.geometry.attributes.uv || !material.map) continue;
      // Without texture coordinates every texture samples one pixel, so show a plain surface instead.
      unmapped = true;
      Object.assign(material, { map: null, normalMap: null, roughnessMap: null, metalnessMap: null, metalness: 0, roughness: 0.7, needsUpdate: true });
      material.color.set('#8c8c8a');
    }
  });
  return { scene, unmapped };
}

const app = new App({ name: 'Palatial preview', version: '1' }, {});
let latest = 0;
app.ontoolcancelled = () => say('The preview was stopped.', { failed: true });
app.ontoolresult = async result => {
  const turn = ++latest;
  const info = result.structuredContent;
  if (result.isError || !info?.asset_id) {
    // The reason is written for the agent, which explains it in the conversation.
    return say('This asset cannot be shown in 3D. The reason is in the reply.', { failed: true });
  }
  element('name').textContent = info.name;
  viewerUrl = info.viewer_url;
  element('open').hidden = !(viewerUrl && app.getHostCapabilities()?.openLinks);
  element('note').hidden = true;
  say('Loading the model…');
  try {
    const { bytes, upAxis, frontAxis } = await loadModel(async (offset, length) => {
      const part = await app.callServerTool({ name: 'palatial_preview_part', arguments: { asset_id: info.asset_id, offset, length } });
      if (part.isError) throw new Error(part.content?.[0]?.text || 'The model could not be read.');
      return part.structuredContent;
    }, { onProgress: share => { if (turn === latest) say(`Loading the model… ${Math.round(share * 100)}%`); } });
    const { scene, unmapped } = await parse(bytes);
    if (turn !== latest) return;
    try { stage ??= createStage(); }
    catch { throw new Error('This window cannot show 3D graphics.'); }
    stage.show(scene, upAxis, frontAxis);
    element('note').hidden = !unmapped;
    element('reset').hidden = false;
    say('');
  } catch (error) {
    if (turn === latest) say(`The model could not be shown. ${error.message}`, { failed: true });
  }
};
const fit = context => { document.body.dataset.full = String(context?.displayMode === 'fullscreen'); };
app.onhostcontextchanged = context => fit({ ...app.getHostContext(), ...context });
app.onteardown = async () => { latest++; stage?.dispose(); stage = undefined; return {}; };

element('reset').addEventListener('click', () => stage?.home());
element('open').addEventListener('click', () => app.openLink({ url: viewerUrl }).catch(() => {}));
const KEYS = { ArrowLeft: [-0.15, 0], ArrowRight: [0.15, 0], ArrowUp: [0, -0.15], ArrowDown: [0, 0.15], '+': [0, 0, 0.9], '=': [0, 0, 0.9], '-': [0, 0, 1.1] };
canvas.addEventListener('keydown', event => {
  if (!stage || !KEYS[event.key] || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  stage.turn(...KEYS[event.key]);
});
canvas.addEventListener('webglcontextlost', () => { if (stage) say('The 3D view was closed to free memory. Ask to show the asset again.', { failed: true }); });

app.connect().then(() => fit(app.getHostContext()), error => say(`The preview could not start. ${error.message}`, { failed: true }));
