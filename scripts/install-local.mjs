#!/usr/bin/env node
// Installs this working copy into the local SoundBase Desktop as an unpacked
// plugin, for trying changes (card layouts above all) in the real app.
//
//   npm run install:local            build the manifest, copy, restart the plugin process
//   npm run install:local -- --dry   show what would be copied, change nothing
//
// It copies only what the plugin runs on (main.js, adapter.js, driver/, the
// manifest, package.json, node_modules) into
//   ~/Library/Application Support/SoundBase Desktop/plugins/<plugin id>/
// replacing what was there. If SoundBase is running the plugin, its process is
// stopped so the host starts it again from the new files.
//
// The host keeps the manifest it read when it loaded the plugin, and a
// device's product (its card) from when the device was added. So after a
// change to a layout or a state key: reload the plugin from SoundBase's
// Plugins panel, then remove and re-add the device.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest } from '../driver/profiles/manifest.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dry = process.argv.includes('--dry');

function appData() {
  if (process.env.SB_APP_DATA) return process.env.SB_APP_DATA;
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'SoundBase Desktop');
  if (platform() === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'SoundBase Desktop');
  return join(homedir(), '.config', 'SoundBase Desktop');
}

// 1. the manifest, from the profiles
const manifestPath = join(ROOT, 'soundbase-plugin.json');
const current = JSON.parse(readFileSync(manifestPath, 'utf8'));
const manifest = buildManifest({ version: current.version });
const text = `${JSON.stringify(manifest, null, 2)}\n`;
if (readFileSync(manifestPath, 'utf8') !== text) {
  if (dry) process.stdout.write('would rebuild soundbase-plugin.json from the profiles\n');
  else {
    writeFileSync(manifestPath, text);
    process.stdout.write('rebuilt soundbase-plugin.json from the profiles\n');
  }
}

// 2. copy
const ENTRIES = ['main.js', 'adapter.js', 'driver', 'soundbase-plugin.json', 'package.json', 'LICENSE', 'README.md', 'node_modules'];
if (!existsSync(join(ROOT, 'node_modules', '@soundbase', 'plugin-shell'))) {
  process.stderr.write('node_modules is missing: run `npm ci` first\n');
  process.exit(1);
}
const pluginsDir = join(appData(), 'plugins');
if (!existsSync(pluginsDir)) {
  process.stderr.write(`no SoundBase plugins folder at ${pluginsDir}\n(is SoundBase Desktop installed? set SB_APP_DATA to its data folder otherwise)\n`);
  process.exit(1);
}
const target = join(pluginsDir, manifest.id);
process.stdout.write(`${dry ? 'would install' : 'installing'} ${manifest.name} ${manifest.version} into ${target}\n`);
for (const p of manifest.products) process.stdout.write(`  ${p.deviceTypeId}  (${p.model.displayName}, ${p.traits.channelCount} ch)\n`);
if (dry) process.exit(0);

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const entry of ENTRIES) {
  const from = join(ROOT, entry);
  if (!existsSync(from)) continue;
  cpSync(from, join(target, entry), { recursive: true, dereference: true });
}
// nothing the runtime does not need: tests, docs and dev scripts stay behind
const size = (dir) => readdirSync(dir).reduce((n, f) => {
  const p = join(dir, f);
  const s = statSync(p);
  return n + (s.isDirectory() ? size(p) : s.size);
}, 0);
process.stdout.write(`copied ${(size(target) / 1024).toFixed(0)} KB\n`);

// 3. restart the plugin process if the host is running it
const pidsDir = join(appData(), 'plugin-pids');
let restarted = false;
if (existsSync(pidsDir)) {
  for (const f of readdirSync(pidsDir)) {
    try {
      const rec = JSON.parse(readFileSync(join(pidsDir, f), 'utf8'));
      if (rec.id !== manifest.id) continue;
      process.kill(rec.pid, 'SIGTERM');
      restarted = true;
      process.stdout.write(`stopped the running plugin (pid ${rec.pid}); SoundBase starts it again from the new files\n`);
    } catch {
      // a stale pid file, or a process that already exited
    }
  }
}
process.stdout.write(
  [
    '',
    restarted ? 'Code changes are live now.' : 'SoundBase is not running this plugin yet.',
    'In SoundBase:',
    '  - first install: open Plugins and enable (or reload) "Lectrosonics Wireless"',
    '  - simulated units: plugin settings → tick "Simulate units"; all five models then appear when adding a device',
    '  - after a layout or state-key change: reload the plugin in Plugins, then remove and re-add the device',
    '',
  ].join('\n'),
);
