// Bundle the CLI and MCP server into the one file a plugin runs.
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
await build({
  absWorkingDir: new URL('..', import.meta.url).pathname,
  entryPoints: ['bin/palatial-agent.js'],
  outfile: 'plugin/dist/palatial-agent.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  legalComments: 'eof',
  define: { PALATIAL_BUNDLE_VERSION: JSON.stringify(version) },
  // Bundled CommonJS dependencies call require(), which an ES module does not have.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" }
});
