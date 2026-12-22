#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { PalatialClient, PalatialApiError, DEFAULT_API_URL } from '../src/client.js';
import { getConnection, saveApiKey, deleteApiKey } from '../src/auth.js';
import { serveStdio } from '../src/mcp.js';
import { VERSION } from '../src/version.js';
import { checkForUpdate, applyUpdate } from '../src/update.js';
import { readGuide, refreshClaudeSkill, GUIDE_TOPICS } from '../src/guide.js';
import { runSetup } from '../src/setup.js';
import { checkDocs } from '../src/docs.js';

const HELP = `Palatial Agent Tools ${VERSION} (Node.js 22+)

palatial-agent login                      Enter your workspace API key privately
palatial-agent login --api-url URL        Use and remember another Palatial API address
palatial-agent logout                     Delete the locally saved API key
palatial-agent doctor                     Read-only authentication/network check
palatial-agent docs                       Check docs.palatial.cloud for changes
palatial-agent update                     Check the latest release and print an install command
palatial-agent update --apply             Install the latest release globally
palatial-agent setup --client codex       Register the MCP server in Codex CLI
palatial-agent setup --client claude-code Register the MCP server in Claude Code
palatial-agent setup --client both        Register it in both terminals
palatial-agent setup --client both --dry-run  Show planned changes without applying them
palatial-agent mcp                        Run the stdio MCP server
palatial-agent guide                      Print the usage and parameter guidance
palatial-agent guide --topic parameters   Print one topic: ${GUIDE_TOPICS.map(item => item.topic).join(', ')}
palatial-agent create --request asset.json   Submit a generation request (uses credits)
palatial-agent reprocess --asset-id ID --request repair.json  Repair with feedback (uses tokens)
palatial-agent status --asset-id ID       Check an existing asset
palatial-agent download --asset-id ID --output-dir ./assets  Export READY ZIP (no charge; needs a positive balance for a first export)
palatial-agent download --asset-id ID --output-dir ./assets --allow-failed-export  Export a failed asset after confirmation
palatial-agent cancel --asset-id ID       Cancel an existing asset
palatial-agent scene-create --request scene.json  Start a scene (paid; returns 202 preparing/uploading; request needs confirm_spend: true)
palatial-agent scene-get --scene-id ID    Read a scene (status, phase, progress, step, timestamps, next_message)
palatial-agent scene-message --scene-id ID --text "..." [--request-id UUID] [--confirm-spend]
                                          [--expected-head sha256:...] [--regenerate-object ID ...]
                                          Message a scene (see next_message from scene-get):
                                          relayed while running, answers a waiting question,
                                          resumes a parked checkpoint; continuing a settled
                                          scene, retrying a refused start and
                                          --regenerate-object are new paid work and need
                                          --confirm-spend
palatial-agent scene-stop --scene-id ID   Stop a scene (free; completed work stays charged)
palatial-agent scene-download --scene-id ID --output-dir ./scenes [--scene-version sha256:...] [--checkpoint | --viewer | --draft-views]
palatial-agent scene-draft-views --scene-id ID --output-dir ./views [--scene-version sha256:...]

All command results are JSON, except guide, which prints Markdown. API keys
are read from PALATIAL_API_KEY or the local credentials file; never include keys in chat, command arguments, or git.
Creation returns an asset ID. Retain that ID and poll status; do not resubmit.
The package contains API transport only. Generation runs on Palatial servers.
Setup also installs the Palatial usage skill for Claude Code. Every client can
read the same guidance in a terminal with palatial-agent guide.
`;

function readSecret() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run login in an interactive terminal. For automation, provide PALATIAL_API_KEY through your secret manager.');
  return new Promise((resolve, reject) => {
    let value = '';
    process.stdout.write('Palatial workspace API key (input hidden): ');
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const finish = () => {
      process.stdin.off('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
    };
    const onData = buffer => {
      for (const char of buffer.toString('utf8')) {
        if (char === '\u0003') { finish(); reject(new Error('Login canceled.')); return; }
        if (char === '\r' || char === '\n') { finish(); resolve(value); return; }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else if (char >= ' ') value += char;
      }
    };
    process.stdin.on('data', onData);
  });
}

async function sceneCommand(client, command, values) {
  if (command === 'scene-create') {
    if (!values.request) throw new Error('Provide --request pointing to a JSON file.');
    return client.createScene(JSON.parse(await readFile(values.request, 'utf8')));
  }
  const sceneId = values['scene-id'];
  if (!sceneId) throw new Error('Provide --scene-id.');
  if (command === 'scene-get') return client.getScene(sceneId);
  if (command === 'scene-stop') return client.cancelScene(sceneId);
  if (command === 'scene-message') {
    return client.messageScene(sceneId, {
      text: values.text, requestId: values['request-id'], confirmSpend: values['confirm-spend'] === true ? true : undefined,
      expectedHead: values['expected-head'], regenerateObjects: values['regenerate-object']
    });
  }
  if (!values['output-dir']) throw new Error('Provide --output-dir.');
  if (command === 'scene-draft-views') {
    return client.downloadDraftViews({ scene_id: sceneId, output_dir: values['output-dir'], ...(values['scene-version'] ? { version: values['scene-version'] } : {}) });
  }
  return client.downloadScene({
    scene_id: sceneId, output_dir: values['output-dir'],
    ...(values['scene-version'] ? { version: values['scene-version'] } : {}),
    ...(values.checkpoint ? { checkpoint: true } : {}),
    ...(values.viewer ? { viewer: true } : {}),
    ...(values['draft-views'] ? { draft_views: true } : {})
  });
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    client: { type: 'string' }, 'dry-run': { type: 'boolean' }, request: { type: 'string' },
    'asset-id': { type: 'string' }, 'scene-id': { type: 'string' }, text: { type: 'string' }, 'request-id': { type: 'string' },
    'confirm-spend': { type: 'boolean' }, 'expected-head': { type: 'string' }, 'regenerate-object': { type: 'string', multiple: true }, 'scene-version': { type: 'string' },
    'api-url': { type: 'string' }, 'output-dir': { type: 'string' }, checkpoint: { type: 'boolean' }, viewer: { type: 'boolean' }, 'draft-views': { type: 'boolean' }, 'allow-failed-export': { type: 'boolean' }, apply: { type: 'boolean' }, topic: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' }
  } });
  const command = positionals[0];
  if (values.version) { console.log(VERSION); return; }
  if (values.help || !command) { console.log(HELP); return; }
  if (positionals.length > 1) throw new Error('Unexpected positional arguments. Run palatial-agent --help.');
  if (command === 'mcp') {
    // Guidance is optional: a skill directory that cannot be written must not stop the tools.
    await refreshClaudeSkill().catch(() => {});
    await serveStdio();
    return;
  }
  if (command === 'docs') return checkDocs();
  if (command === 'guide') {
    // The guidance is a document a person reads, so it prints as Markdown
    // rather than as a JSON string full of escaped newlines. It needs no key.
    const guide = await readGuide(values.topic || 'overview');
    process.stdout.write(guide.text.endsWith('\n') ? guide.text : `${guide.text}\n`);
    return;
  }
  if (command === 'update') {
    const update = await checkForUpdate({ force: true, disabled: false });
    if (update.status !== 'checked') throw new Error('Could not check GitHub Releases. Try again later.');
    return values.apply ? applyUpdate({ latest: update.latest }) : update;
  }
  if (command === 'setup') {
    const executable = realpathSync(fileURLToPath(import.meta.url));
    // Claude Code also loads the packaged skill from disk.
    const setup = await runSetup({ client: values.client, executable, dryRun: values['dry-run'] === true });
    if (setup.failed) process.exitCode = 1;
    return setup.output;
  }
  if (command === 'login') {
    const baseUrl = values['api-url'] || process.env.PALATIAL_API_URL || DEFAULT_API_URL;
    // Validates the address before asking for a key.
    new PalatialClient({ apiKey: 'unset', baseUrl });
    const apiKey = await readSecret();
    await new PalatialClient({ apiKey, baseUrl }).doctor();
    await saveApiKey(apiKey, process.env, baseUrl === DEFAULT_API_URL ? undefined : baseUrl);
    return { authenticated: true, message: 'Workspace key saved locally with restricted file permissions. PALATIAL_API_KEY, if set, takes precedence.' };
  }
  if (command === 'logout') {
    await deleteApiKey();
    return { saved_key_deleted: true, message: 'Also unset PALATIAL_API_KEY if configured. Deleting the local copy does not revoke the key in Palatial.' };
  }
  const sceneCommands = ['scene-create', 'scene-get', 'scene-message', 'scene-stop', 'scene-download', 'scene-draft-views'];
  if (![...sceneCommands, 'doctor', 'create', 'reprocess', 'status', 'download', 'cancel'].includes(command)) throw new Error('Unknown command. Run palatial-agent --help.');
  const connection = await getConnection();
  const client = new PalatialClient({ apiKey: connection.apiKey, baseUrl: connection.baseUrl || DEFAULT_API_URL });
  if (sceneCommands.includes(command)) return sceneCommand(client, command, values);
  if (command === 'doctor') return { ...(await client.doctor()), version: VERSION, update: await checkForUpdate(), docs: await checkDocs() };
  if (command === 'create' || command === 'reprocess') {
    if (!values.request) throw new Error('Provide --request pointing to a JSON file.');
    if (command === 'reprocess' && !values['asset-id']) throw new Error('Provide --asset-id.');
    const request = JSON.parse(await readFile(values.request, 'utf8'));
    return command === 'create' ? client.create(request) : client.reprocess(values['asset-id'], request);
  }
  if (!values['asset-id']) throw new Error('Provide --asset-id.');
  if (command === 'status') return client.getAsset(values['asset-id']);
  if (command === 'cancel') return client.cancel(values['asset-id']);
  if (!values['output-dir']) throw new Error('Provide --output-dir.');
  return client.download(values['asset-id'], values['output-dir'], { allowFailedExport: values['allow-failed-export'] === true });
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  // A server refusal keeps its code and fields (such as next_message and request_id) next to the message.
  const { message, ...details } = error instanceof PalatialApiError ? error.toJSON() : {};
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Command failed.', ...details }));
  process.exitCode = 1;
}
