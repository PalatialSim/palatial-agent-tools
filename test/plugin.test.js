import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PalatialClient } from '../src/client.js';
import { createServer } from '../src/mcp.js';
import { VERSION } from '../src/version.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function connected(t, server) {
  const [client, transport] = [new Client({ name: 'test', version: '1' }), InMemoryTransport.createLinkedPair()];
  await Promise.all([server.connect(transport[0]), client.connect(transport[1])]);
  t.after(() => client.close());
  return client;
}

test('both plugins carry the package version, one skill folder and one server file', async () => {
  const [claude, codex, claudeMarket, codexMarket] = await Promise.all(['plugin/.claude-plugin/plugin.json', 'plugin/.codex-plugin/plugin.json', '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json'].map(json));
  assert.equal(claude.version, VERSION);
  assert.equal(codex.version, VERSION);
  assert.deepEqual([claude.name, codex.name, claudeMarket.name, codexMarket.name], Array(4).fill('palatial'));
  assert.equal(claudeMarket.plugins[0].source, './plugin');
  assert.equal(codexMarket.plugins[0].source.path, './plugin');
  assert.equal(codex.skills, './skills/');
  const codexServer = (await json(path.join('plugin', codex.mcpServers))).mcpServers.palatial;
  assert.deepEqual(claude.mcpServers.palatial.args, ['${CLAUDE_PLUGIN_ROOT}/dist/palatial-agent.mjs', 'mcp']);
  assert.deepEqual(codexServer.args, ['dist/palatial-agent.mjs', 'mcp']);
  // Codex drops variables that are not named here, and a key set in the shell would not arrive.
  assert.ok(codexServer.env_vars.includes('PALATIAL_API_KEY'));
});

test('an installed copy of the plugin folder works alone and tells its user how to log in', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'palatial-plugin-'));
  // A client copies only this folder, so nothing outside it may be needed.
  const installed = path.join(home, 'installed');
  await cp(path.join(root, 'plugin'), installed, { recursive: true });
  const guide = spawnSync(process.execPath, [path.join(installed, 'dist/palatial-agent.mjs'), 'guide', '--topic', 'scenes'], { encoding: 'utf8' });
  assert.match(guide.stdout, /^# Scene generation/);
  t.after(() => rm(home, { recursive: true, force: true }));
  const client = new Client({ name: 'plugin', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(installed, 'dist/palatial-agent.mjs'), 'mcp'], env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, CLAUDE_CONFIG_DIR: home }, stderr: 'pipe' }));
  t.after(() => client.close());
  assert.equal(client.getServerVersion().version, VERSION);
  const result = await client.callTool({ name: 'palatial_check_connection', arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not authenticated\. Run node ".*palatial-agent\.mjs" login/);
});

test('the connection check makes one read and returns only the workspace name and id', async t => {
  const requests = [];
  const client = await connected(t, createServer({ clientFactory: async () => new PalatialClient({ apiKey: 'fixture', fetchImpl: async (url, init) => {
    requests.push([init.method, new URL(url).pathname]);
    return answer([{ id: 'w1', name: 'Robotics', purchasedTokens: 50, members: ['someone@example.com'], slackChannelId: 'C1' }]);
  } }) }));
  const tool = (await client.listTools()).tools.find(item => item.name === 'palatial_check_connection');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  const result = await client.callTool({ name: 'palatial_check_connection', arguments: {} });
  assert.deepEqual(result.structuredContent, { connected: true, workspaces: [{ id: 'w1', name: 'Robotics' }], api_origin: 'https://dashboard.palatial.cloud', client_version: VERSION });
  assert.deepEqual(requests, [['GET', '/api/v1/external/workspaces']]);
});

test('the connection check reports a rejected key as an error', async t => {
  const client = await connected(t, createServer({ clientFactory: async () => new PalatialClient({ apiKey: 'fixture', fetchImpl: async () => answer({ code: 'API_KEY_INVALID', message: 'no' }, 403) }) }));
  const result = await client.callTool({ name: 'palatial_check_connection', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'API_KEY_INVALID');
});

test('the plugin folder has what the plugin directories require and no package install', async () => {
  const files = await readdir(path.join(root, 'plugin'), { recursive: true });
  // A package.json beside a lockfile makes Claude Code install npm packages with the plugin.
  assert.ok(!files.some(file => /package(-lock)?\.json$|node_modules|\.DS_Store/.test(file)));
  assert.ok(files.includes('LICENSE'));
  const readme = await readFile(path.join(root, 'plugin/README.md'), 'utf8');
  for (const part of ['## Privacy', 'https://palatial.cloud/privacy-policy', '~/.config/palatial-agent/credentials.json', 'dashboard.palatial.cloud']) assert.ok(readme.includes(part), part);
  const codex = await json('plugin/.codex-plugin/plugin.json');
  for (const icon of [codex.interface.logo, codex.interface.composerIcon, (await json('plugin/.claude-plugin/plugin.json')).icon]) {
    const png = await readFile(path.join(root, 'plugin', icon));
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    assert.ok(width === height && width >= 512 && width <= 2048);
  }
});
