// Build the 3D preview page, then bundle the CLI and MCP server into the one file a plugin runs.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const root = fileURLToPath(new URL('..', import.meta.url));
const license = (await readFile(new URL('../node_modules/three/LICENSE', import.meta.url), 'utf8')).replaceAll('\r\n', '\n').trim();
const page = await build({
  absWorkingDir: root, entryPoints: ['view/view.js'], bundle: true, minify: true, write: false, format: 'esm', target: 'es2022', legalComments: 'none',
  banner: { js: `/*! Includes three.js:\n${license}\n\nIncludes @modelcontextprotocol/ext-apps, licensed under Apache-2.0 and MIT: https://github.com/modelcontextprotocol/ext-apps/blob/main/LICENSE */` }
});
const script = page.outputFiles[0].text.trim().replaceAll('</script', '<\\/script');
const html = (await readFile(new URL('../view/view.html', import.meta.url), 'utf8')).replaceAll('\r\n', '\n').replace('/*VIEW*/', () => script);
await writeFile(new URL('../src/preview-view.js', import.meta.url), `// Built from view/ by npm run build:plugin.\nexport default ${JSON.stringify(html)};\n`);

await build({
  absWorkingDir: root,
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
