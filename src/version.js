import { readFileSync } from 'node:fs';
// Package metadata is the sole release-version source for CLI and MCP.
// The plugin bundle has no package.json beside it, so the build writes the version in.
export const VERSION = typeof PALATIAL_BUNDLE_VERSION === 'string'
  ? PALATIAL_BUNDLE_VERSION
  : JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
