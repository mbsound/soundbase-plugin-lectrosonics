// Where FlexLists are kept: one per M2T, by serial number, in the plugin's
// private data directory when SoundBase gives it one; in memory otherwise.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { normalize, LIMIT } from './models/flexlist.js';

const FILE = 'flexlists.json';
let cache = null;

const dir = () => {
  const d = process.env.SB_PLUGIN_DATA_DIR;
  return typeof d === 'string' && d ? d : null;
};

function load() {
  if (cache) return cache;
  cache = {};
  const d = dir();
  if (!d) return cache;
  try {
    const parsed = JSON.parse(readFileSync(join(d, FILE), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) if (Array.isArray(v)) cache[k] = v.slice(0, LIMIT).map(normalize);
    }
  } catch {
    // no file yet, or unreadable: start empty
  }
  return cache;
}

/** The list kept for `unitKey` (a copy). */
export const getList = (unitKey) => (load()[unitKey] ?? []).map((e) => ({ ...e }));

/** Keep `list` for `unitKey`, written through to disk when there is a data directory. */
export function setList(unitKey, list) {
  const all = load();
  all[unitKey] = list.slice(0, LIMIT).map(normalize);
  const d = dir();
  if (!d) return;
  mkdirSync(d, { recursive: true });
  const tmp = join(d, `${FILE}.tmp`);
  writeFileSync(tmp, JSON.stringify(all, null, 1));
  renameSync(tmp, join(d, FILE));
}

/** Forget what is cached, so the next read comes from disk (tests). */
export const resetCache = () => {
  cache = null;
};
