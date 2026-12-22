import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isNewer } from './update.js';
import { VERSION } from './version.js';
import { SHIPPED_FILES } from './shipped-skill-files.js';

// One copy of the guidance ships in the package. The Claude Code skill and
// `palatial-agent guide` both read these files, so the two delivery paths can
// never describe the API differently.
export const SKILL_NAME = 'palatial';
const OWNER = '@palatial/agent-tools';
const OWNER_FILE = '.palatial-agent-tools.json';
// The package keeps the skill inside the plugin folder; the plugin's own server is already in it.
const SKILL_ROOT = new URL(typeof PALATIAL_BUNDLE_VERSION === 'string' ? '../skills/palatial/' : '../plugin/skills/palatial/', import.meta.url);

export const GUIDE_TOPICS = [
  { topic: 'overview', file: 'SKILL.md', title: 'Palatial asset generation', description: 'Workflow, credit rules, automatic route selection and explicit generation modes.' },
  { topic: 'parameters', file: 'references/parameters.md', title: 'Create request parameters', description: 'Every create parameter, its default, the sources that accept it, and the rules that reject a request.' },
  { topic: 'recipes', file: 'references/recipes.md', title: 'Worked requests', description: 'Automatic selection, free dryRun and idempotent submission, plus explicit text, image, multiview, parametric and CAD requests.' },
  { topic: 'scenes', file: 'references/scenes.md', title: 'Scene generation', description: 'Create, read, message, stop and download scenes through the public API.' },
  { topic: 'simulations', file: 'references/simulations.md', title: 'Robot simulations', description: 'Replay a robot recording in an existing scene: prepare, approve, start, follow, stop and download.' },
  { topic: 'troubleshooting', file: 'references/troubleshooting.md', title: 'When something goes wrong', description: 'Failed, canceled, and paused jobs, partial exports, variant versus reprocess, and auth errors.' }
];

/** Skill frontmatter is metadata for Claude Code; an MCP reader wants the prose. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
function withoutFrontmatter(text) {
  const match = text.match(FRONTMATTER);
  return match ? text.slice(match[0].length).trimStart() : text;
}

export function guideTopic(topic) {
  const entry = GUIDE_TOPICS.find(item => item.topic === topic);
  if (!entry) throw new Error(`Unknown guide topic. Choose one of: ${GUIDE_TOPICS.map(item => item.topic).join(', ')}.`);
  return entry;
}

export async function readGuide(topic = 'overview') {
  const entry = guideTopic(topic);
  const text = withoutFrontmatter(await readFile(new URL(entry.file, SKILL_ROOT), 'utf8'));
  return { topic: entry.topic, title: entry.title, text, other_topics: GUIDE_TOPICS.filter(item => item.topic !== entry.topic).map(item => ({ topic: item.topic, description: item.description })) };
}

export function claudeSkillDirectory(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'skills', SKILL_NAME);
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

async function listInstalledFiles(directory, relative = '') {
  const found = [];
  const current = relative ? path.join(directory, ...relative.split('/')) : directory;
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Managed path is a symlink: ${name}.`);
    if (entry.isDirectory()) found.push(...await listInstalledFiles(directory, name));
    else if (entry.isFile()) found.push(name);
    else throw new Error(`Managed path is not a regular file: ${name}.`);
  }
  return found;
}

function safeManagedPath(directory, file) {
  if (typeof file !== 'string' || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error('Ownership marker contains an invalid managed path.');
  const destination = path.resolve(directory, file);
  if (!destination.startsWith(`${path.resolve(directory)}${path.sep}`)) throw new Error('Ownership marker contains an invalid managed path.');
  return destination;
}

/** An unmarked directory is ours only when every file in it is one this package has shipped. */
async function isShippedCopy(directory) {
  const files = await listInstalledFiles(directory);
  if (!files.includes('SKILL.md')) return false;
  for (const file of files) {
    const shipped = Object.hasOwn(SHIPPED_FILES, file) ? SHIPPED_FILES[file] : [];
    if (!shipped.includes(sha256(await readFile(path.join(directory, file))))) return false;
  }
  return true;
}

async function inspectOwnedSkill(directory) {
  let directoryInfo;
  try { directoryInfo = await lstat(directory); }
  catch (error) { if (error.code === 'ENOENT') return { exists: false }; throw error; }
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) return { exists: true, owned: false, reason: 'The skill path is not a regular directory.' };
  let marker;
  try {
    const markerInfo = await lstat(path.join(directory, OWNER_FILE));
    if (markerInfo.isSymbolicLink() || !markerInfo.isFile()) throw new Error('invalid marker');
    marker = JSON.parse(await readFile(path.join(directory, OWNER_FILE), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && await isShippedCopy(directory).catch(() => false)) return { exists: true, owned: true };
    return { exists: true, owned: false, reason: 'The existing directory has no valid Palatial ownership marker.' };
  }
  if (marker.owner !== OWNER || marker.schema_version !== 1 || !marker.files || Array.isArray(marker.files) || typeof marker.files !== 'object') {
    return { exists: true, owned: false, reason: 'The existing directory has no valid Palatial ownership marker.' };
  }
  let installedFiles;
  try { installedFiles = await listInstalledFiles(directory); }
  catch (error) { return { exists: true, owned: false, reason: error.message }; }
  const previouslyManaged = new Set(Object.keys(marker.files));
  if (installedFiles.some(file => file !== OWNER_FILE && !previouslyManaged.has(file))) return { exists: true, owned: false, reason: 'The existing skill contains files this package does not own.' };
  for (const [file, expectedHash] of Object.entries(marker.files)) {
    let destination;
    try { destination = safeManagedPath(directory, file); }
    catch (error) { return { exists: true, owned: false, reason: error.message }; }
    let info;
    try { info = await lstat(destination); }
    catch { return { exists: true, owned: false, reason: `Managed file is missing: ${file}.` }; }
    if (info.isSymbolicLink() || !info.isFile()) return { exists: true, owned: false, reason: `Managed path is not a regular file: ${file}.` };
    if (typeof expectedHash !== 'string' || expectedHash !== sha256(await readFile(destination))) return { exists: true, owned: false, reason: `Managed file was modified after installation: ${file}.` };
  }
  return { exists: true, owned: true, version: marker.version, files: marker.files };
}

/**
 * Claude Code loads skills from disk, so setup copies the packaged files into
 * the user's skill directory. A directory that is not ours is left alone: the
 * user may have written their own Palatial skill, and silently replacing it
 * would destroy work this client never created.
 */
export async function installClaudeSkill({ env = process.env, dryRun = false } = {}) {
  const directory = claudeSkillDirectory(env);
  return installInspectedSkill(directory, await inspectOwnedSkill(directory), dryRun);
}

async function installInspectedSkill(directory, inspection, dryRun = false) {
  const files = GUIDE_TOPICS.map(entry => entry.file);
  if (inspection.exists && !inspection.owned) return { installed: false, action: 'skipped', path: directory, reason: `${inspection.reason} Remove or rename it, then rerun setup.` };
  const action = inspection.exists ? 'refreshed' : 'created';
  if (dryRun) return { installed: false, action: `would be ${action}`, path: directory, files };

  const parent = path.dirname(directory);
  await mkdir(parent, { recursive: true });
  const parentInfo = await lstat(parent);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) throw new Error('Claude skill parent must be a regular directory, not a symlink.');
  const staging = await mkdtemp(path.join(parent, '.palatial-stage-'));
  const backup = path.join(parent, `.palatial-backup-${randomUUID()}`);
  let backedUp = false;
  try {
    const hashes = {};
    for (const file of files) {
      const content = await readFile(new URL(file, SKILL_ROOT));
      hashes[file] = sha256(content);
      const destination = path.join(staging, file);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, content, { flag: 'wx', mode: 0o600 });
    }
    await writeFile(path.join(staging, OWNER_FILE), JSON.stringify({ owner: OWNER, schema_version: 1, version: VERSION, files: hashes }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (inspection.exists) {
      await rename(directory, backup);
      backedUp = true;
      // Inspect the exact directory we would delete. An editor or another installation
      // may have changed it while the replacement files were being written.
      if (!isDeepStrictEqual(await inspectOwnedSkill(backup), inspection)) {
        await rename(backup, directory);
        backedUp = false;
        return { installed: false, action: 'skipped', path: directory, reason: 'The skill changed during installation.' };
      }
    }
    try { await rename(staging, directory); }
    catch (error) {
      if (backedUp) { await rename(backup, directory); backedUp = false; }
      throw error;
    }
    if (backedUp) { await rm(backup, { recursive: true }); backedUp = false; }
  } finally {
    await rm(staging, { recursive: true, force: true });
    if (backedUp) await rename(backup, directory).catch(() => {});
  }
  return { installed: true, action, path: directory, files };
}

/**
 * Bring an installed skill up to this version. The MCP server runs it at startup, which every way of
 * updating the package leads to, so the skill never describes an older API than the tools beside it.
 * It only refreshes a copy this package wrote: installing one is setup's job.
 */
export async function refreshClaudeSkill({ env = process.env, version = VERSION } = {}) {
  const directory = claudeSkillDirectory(env);
  const inspection = await inspectOwnedSkill(directory);
  if (!inspection.exists) return { action: 'absent' };
  if (!inspection.owned) return { action: 'skipped', reason: inspection.reason };
  // Two installations can share one skill directory; the newer one keeps it.
  let newer = false;
  try { newer = isNewer(inspection.version, version); } catch { /* A copy without a release version is older. */ }
  if (newer) return { action: 'newer' };
  if (inspection.files) {
    const packaged = await Promise.all(GUIDE_TOPICS.map(async ({ file }) => [file, sha256(await readFile(new URL(file, SKILL_ROOT)))]));
    if (packaged.length === Object.keys(inspection.files).length && packaged.every(([file, hash]) => inspection.files[file] === hash)) return { action: 'current' };
  }
  return { action: (await installInspectedSkill(directory, inspection)).action };
}
