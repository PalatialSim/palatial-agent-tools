import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod, unlink, rename } from 'node:fs/promises';

export function credentialPath(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'palatial-agent', 'credentials.json');
}

/** How this installation is run in a terminal. A plugin has no `palatial-agent` command, only its own file. */
export const cliCommand = (script = process.argv[1] || '') => /[\\/]dist[\\/]palatial-agent\.mjs$/.test(script) ? `node "${script}"` : 'palatial-agent';

/** The key and the API it belongs to. A saved API address applies only to the key saved with it. */
export async function getConnection(env = process.env) {
  const override = env.PALATIAL_API_URL?.trim() || undefined;
  if (env.PALATIAL_API_KEY?.trim()) return { apiKey: env.PALATIAL_API_KEY.trim(), baseUrl: override };
  try {
    const data = JSON.parse(await readFile(credentialPath(env), 'utf8'));
    if (typeof data.apiKey === 'string' && data.apiKey.trim()) return { apiKey: data.apiKey.trim(), baseUrl: override || (typeof data.apiUrl === 'string' ? data.apiUrl : undefined) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot read Palatial credentials. Run ${cliCommand()} login again.`);
  }
  throw new Error(`Palatial is not authenticated. Run ${cliCommand()} login in your terminal; the saved key works in every client. A key set only in your shell may not reach MCP servers. Do not paste your key into chat.`);
}

export async function getApiKey(env = process.env) {
  return (await getConnection(env)).apiKey;
}

export async function saveApiKey(apiKey, env = process.env, apiUrl = undefined) {
  if (!apiKey?.trim()) throw new Error('API key cannot be empty.');
  const file = credentialPath(env);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(file), 0o700);
  // Replace atomically rather than following an existing file symlink or
  // leaving a partially written credential behind after interruption.
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ apiKey: apiKey.trim(), ...(apiUrl ? { apiUrl } : {}) }) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function deleteApiKey(env = process.env) {
  await unlink(credentialPath(env)).catch(error => { if (error.code !== 'ENOENT') throw error; });
}
