import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { resolveSetupCommand, resolveWindowsExecutable, runSetup, stableNodePath } from '../src/setup.js';

test('non-Windows setup resolves codex and claude to absolute executables', { skip: process.platform === 'win32' }, async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(path.join(tmpdir(), 'safe-setup-'));
  const bin = path.join(root, 'bin');
  const cwd = path.join(root, 'cwd');
  await mkdir(bin); await mkdir(cwd);
  await writeFile(path.join(bin, 'codex'), 'fixture');
  await writeFile(path.join(bin, 'claude'), 'fixture');
  t.after(() => rm(root, { recursive: true, force: true }));
  const seen = [];
  const setup = await runSetup({
    client: 'both', env: { PATH: bin }, cwd,
    executable: '/package/bin/palatial-agent.js',
    runner: (command, args) => {
      seen.push({ command, args });
      return { status: 0, stdout: '', stderr: '' };
    },
    skillInstaller: async () => ({ installed: true, action: 'installed' }),
  });
  assert.equal(process.platform === 'win32', false);
  assert.equal(seen.length, 2);
  for (const item of seen) assert.equal(path.isAbsolute(item.command), true);
  const failed = await runSetup({
    client: 'codex', env: { PATH: bin }, cwd, executable: '/package/bin/palatial-agent.js',
    runner: () => ({ status: 1, stderr: 'Registration failed' })
  });
  assert.equal(failed.failed, true);
  assert.doesNotMatch(failed.output.next, /doctor|palatial_agent/);
  assert.equal(setup.failed, false);
  assert.match(setup.output.next, /palatial-agent doctor/);
  assert.match(setup.output.next, /palatial_agent/);
  assert.doesNotMatch(setup.output.next, /palatial_doctor|palatial_guide/);
});

async function fakeClients(t) {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(path.join(tmpdir(), 'repeat-setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const cwd = path.join(root, 'cwd');
  await mkdir(bin); await mkdir(cwd);
  for (const name of ['codex', 'claude']) await writeFile(path.join(bin, name), 'fixture');
  return { env: { PATH: bin }, cwd, node: '/usr/bin/node', executable: '/package/bin/palatial-agent.js', skillInstaller: async () => ({ installed: true, action: 'refreshed' }) };
}

test('repeating Claude Code setup keeps a current registration and replaces a stale one', { skip: process.platform === 'win32' }, async t => {
  const options = await fakeClients(t);
  const attempt = async (registered, { removes = 0, extra = '  Environment:\n\nTo remove this server, run: claude mcp remove palatial -s user\n' } = {}) => {
    const calls = [];
    const setup = await runSetup({ ...options, client: 'claude-code', runner: (_command, args) => {
      calls.push(args[1]);
      if (args[1] === 'get') return registered ? { status: 0, stdout: `palatial:\n  Scope: User config\n  Command: /usr/bin/node\n  Args: ${registered} mcp\n${extra}` } : { status: 1, stderr: 'No MCP server named "palatial".' };
      if (args[1] === 'remove') return { status: removes, stderr: '' };
      return calls.filter(call => call === 'add').length > 1 ? { status: 0, stdout: 'Added' } : { status: 1, stderr: 'MCP server palatial already exists in user config' };
    } });
    return { calls, setup };
  };
  const current = await attempt(options.executable);
  assert.equal(current.setup.failed, false);
  assert.deepEqual(current.calls, ['add', 'get']);
  const stale = await attempt('/old/bin/palatial-agent.js');
  assert.equal(stale.setup.failed, false);
  assert.deepEqual(stale.calls, ['add', 'get', 'remove', 'add']);
  // A project or local registration is not ours to remove, and an unrelated failure is reported as it came.
  const foreign = await attempt('/old/bin/palatial-agent.js', { removes: 1 });
  assert.equal(foreign.setup.failed, true);
  assert.deepEqual(foreign.calls, ['add', 'get', 'remove']);
  const customized = await attempt('/old/bin/palatial-agent.js', { extra: '  Environment:\n    PALATIAL_API_KEY=fixture\n' });
  assert.deepEqual(customized.calls, ['add', 'get']);
  assert.equal(customized.setup.failed, true);
  assert.doesNotMatch(JSON.stringify(customized.setup.output), /fixture/);
  const unrelated = await attempt(null);
  assert.equal(unrelated.setup.failed, true);
  assert.match(unrelated.setup.output.results[0].message, /already exists/);
});

test('Codex setup names a moved credentials directory and explains the key it can see', { skip: process.platform === 'win32' }, async t => {
  const options = await fakeClients(t);
  const seen = [];
  const runner = (_command, args) => { seen.push(args); return { status: 0, stdout: '' }; };
  const setup = await runSetup({ ...options, client: 'codex', runner, env: { ...options.env, XDG_CONFIG_HOME: '/config' } });
  assert.deepEqual(seen[0].slice(0, 6), ['mcp', 'add', 'palatial', '--env', 'XDG_CONFIG_HOME=/config', '--']);
  assert.match(setup.output.next, /palatial-agent login.*does not pass PALATIAL_API_KEY/);
  await runSetup({ ...options, client: 'codex', runner });
  assert.ok(!seen[1].includes('--env'));
  assert.doesNotMatch((await runSetup({ ...options, client: 'claude-code', runner })).output.next, /Codex/);
});

test('setup registers the Homebrew Node link that survives an upgrade', () => {
  const cellar = '/opt/homebrew/Cellar/node@22/22.23.1/bin/node';
  const linked = '/opt/homebrew/opt/node@22/bin/node';
  assert.equal(stableNodePath(cellar, file => file === linked ? cellar : file), linked);
  assert.equal(stableNodePath(cellar, file => file === linked ? '/opt/homebrew/Cellar/node@22/22.24.0/bin/node' : file), cellar);
  assert.equal(stableNodePath(cellar, file => { if (file === linked) throw new Error('ENOENT'); return file; }), cellar);
  assert.equal(stableNodePath('/usr/local/bin/node'), '/usr/local/bin/node');
});

test('Windows setup uses an absolute PATH executable and ignores the working directory', () => {
  const cwd = path.resolve('/project');
  const planted = path.join(cwd, 'codex.EXE');
  const real = path.resolve('/tools/codex.EXE');
  const files = new Set([planted, real, path.join(cwd, 'via-link.EXE')]);
  const resolved = resolveWindowsExecutable('codex', {
    cwd,
    pathEnv: `${cwd};.;/tools`,
    pathExt: '.EXE',
    fileExists: candidate => files.has(candidate),
    realPath: candidate => candidate === path.resolve('/tools/alias.EXE') ? planted : candidate,
  });
  assert.equal(resolved, real);
});

test('Windows setup refuses a PATH entry whose real file is inside the working directory', () => {
  const cwd = path.resolve('/project');
  const planted = path.join(cwd, 'claude.EXE');
  assert.throws(
    () => resolveWindowsExecutable('claude', {
      cwd,
      pathEnv: '/tools',
      pathExt: '.EXE',
      fileExists: candidate => candidate === path.resolve('/tools/claude.EXE'),
      realPath: candidate => candidate === path.resolve('/tools/claude.EXE') ? planted : candidate,
    }),
    /claude was not found on PATH/,
  );
});

test('Windows lookup ignores POSIX shims and relative PATH entries', () => {
  const cwd = path.resolve('/project');
  const executable = path.resolve('/tools/codex.CMD');
  assert.equal(resolveWindowsExecutable('codex', {
    cwd, pathEnv: `relative;.;${path.resolve('/tools')}`, pathExt: '.CMD',
    fileExists: candidate => [path.resolve('/tools/codex'), executable].includes(candidate),
    realPath: candidate => candidate,
  }), executable);
});

test('Windows lookup permits explicit user installation directories beneath cwd', () => {
  const cwd = path.resolve('/home');
  const executable = path.join(cwd, 'AppData', 'npm', 'codex.CMD');
  assert.equal(resolveWindowsExecutable('codex', {
    cwd, pathEnv: path.dirname(executable), pathExt: '.CMD',
    fileExists: candidate => candidate === executable, realPath: candidate => candidate,
  }), executable);
});

test('Windows setup runs a PATH batch shim with literal arguments through the system shell', { skip: process.platform !== 'win32' }, async t => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const { windowsSetupInvocation } = await import('../src/setup.js');
  const root = await mkdtemp(path.join(tmpdir(), 'palatial setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'node_modules', '.bin');
  await mkdir(bin, { recursive: true });
  const script = path.join(root, 'print.cjs');
  await writeFile(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const shim = path.join(bin, 'codex.cmd');
  await writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  await writeFile(path.join(root, 'cmd.exe'), 'untrusted cwd program');
  const args = ['mcp', 'a b', 'a&b', 'quote"value', 'x%PATH%y'];
  const invocation = windowsSetupInvocation(shim, args);
  assert.equal(invocation.command, path.join(process.env.SystemRoot, 'System32', 'cmd.exe'));
  const result = spawnSync(invocation.command, invocation.args, { ...invocation.options, cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.deepEqual(JSON.parse(result.stdout.trim()), args);
});


test('setup can resolve an installed executable when cwd is the filesystem root', () => {
  const executable = resolveSetupCommand(path.basename(process.execPath), {
    cwd: path.parse(process.execPath).root,
    env: { PATH: path.dirname(process.execPath) },
  });
  assert.equal(path.isAbsolute(executable), true);
});
