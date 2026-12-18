#!/usr/bin/env node
// Writes soundbase-plugin.json from the model profiles, so a model's product,
// card and state keys live in one place. `--check` exits 1 when the file on
// disk differs from what the profiles produce (the tests run that too).
//
//   node scripts/build-manifest.mjs           rewrite soundbase-plugin.json
//   node scripts/build-manifest.mjs --check   verify it is current

import { readFileSync, writeFileSync } from 'node:fs';
import { buildManifest } from '../driver/profiles/manifest.js';

const path = new URL('../soundbase-plugin.json', import.meta.url);
const current = JSON.parse(readFileSync(path, 'utf8'));
const next = buildManifest({ version: current.version });
const text = `${JSON.stringify(next, null, 2)}\n`;

if (process.argv.includes('--check')) {
  if (readFileSync(path, 'utf8') !== text) {
    process.stderr.write('soundbase-plugin.json is out of date: run `node scripts/build-manifest.mjs`\n');
    process.exit(1);
  }
  process.stdout.write('soundbase-plugin.json is current\n');
} else {
  writeFileSync(path, text);
  process.stdout.write(`wrote soundbase-plugin.json: ${next.products.length} product(s), ${next.stateKeys.length} state key(s)\n`);
}
