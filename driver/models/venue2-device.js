// A connected Venue 2 (VRM2WB), on the shared LecnetDevice.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'fast'  (fast[])        meters, link, battery and the per-slot flags; every page carries them
//   'rx'    (rx[])          receiver settings per slot
//   'tx'    (tx[])          transmitter settings per slot
//   'fd'    (fd)            the frame: description, network, panel lock, antenna power
//   'ug'    (groups[])      user groups U..X
//   'modules' (string[])    each slot's module hardware id ('' for an empty slot)
//
// On connect the unit is asked `detect ?` until it answers 0 (module
// detection finished) before the first page is read.

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE } from '../lecnet/reply.js';
import * as v2 from './venue2.js';

/** The poll rotation: receiver, transmitter, frame; user groups when the frame's counter moves. */
const ROTATION = Object.freeze(['pollrx', 'polltx', 'pollfd']);
const DETECT_INTERVAL_MS = 200;
const DETECT_LIMIT_MS = 20_000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const VENUE2_DIALECT = Object.freeze({
  model: v2.MODEL,
  ids: v2.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: ['pollrx', 'polltx', 'pollfd', 'pollug'],

  parsePage(poll, hex, device) {
    const expected = v2.PAGE_HEX[poll];
    if (expected == null) throw new LecnetError(`${device.host}: no layout for ${poll}`);
    if (hex.length !== expected) {
      throw new LecnetError(`${device.host} sent a ${poll} page of ${hex.length} hex characters; expected ${expected}`);
    }
    const page = v2.parsePage(poll, hex);
    const events = { fast: page.fast, [poll.slice(4)]: page.body };
    if (poll === 'pollfd') {
      if (device.groupCounter != null && page.body.groupCounter !== device.groupCounter) device.groupsChanged = true;
      device.groupCounter = page.body.groupCounter;
    }
    if (poll === 'pollug') device.groupsChanged = false;
    return { events };
  },

  async probe(device) {
    await device.readModules();
  },

  rotation(device, step) {
    if (device.groupsChanged) {
      device.groupsChanged = false;
      return 'pollug';
    }
    return ROTATION[step % ROTATION.length];
  },
});

export class Venue2Device extends LecnetDevice {
  constructor(options = {}) {
    super({ ...options, dialect: VENUE2_DIALECT });
    this.groupCounter = null;
    this.groupsChanged = false;
    this.detected = false;
    this.detectLimitMs = options.detectLimitMs ?? DETECT_LIMIT_MS;
  }

  get channelCount() {
    return v2.CHANNELS;
  }

  /** The first page waits for module detection to finish. */
  async poll(poll) {
    if (!this.detected) await this.waitForDetection();
    return super.poll(poll);
  }

  /** `detect ?` until it answers 0. A unit that refuses the query, or never finishes, is polled anyway. */
  async waitForDetection() {
    const deadline = Date.now() + this.detectLimitMs;
    try {
      while (Date.now() < deadline) {
        const v = (await this.client.query(v2.DETECT_QUERY)).trim();
        if (Number(v) === 0) break;
        await delay(DETECT_INTERVAL_MS);
      }
    } catch (err) {
      if (this.closed || this.client?.closed) throw err;
    }
    this.detected = true;
  }

  /** The module hardware id of each present slot. */
  async readModules() {
    const fast = this.state.fast ?? [];
    const out = [];
    for (let i = 0; i < v2.CHANNELS; i++) {
      out.push(fast[i]?.present ? (await this.client.query(`${v2.MODULE_HARDWARE_QUERY}(${i + 1})`).catch(() => '')).trim() : '');
    }
    this.state.modules = out;
    this.emit('modules', out);
    return out;
  }

  // --- helpers ------------------------------------------------------------------

  /** Make sure the page a write depends on has been read; a unit that will not give it cannot be written. */
  async ensure(poll) {
    const key = poll.slice(4);
    if (!this.state[key] || !this.state.fast) await this.poll(poll);
    if (!this.state[key] || !this.state.fast) throw new LecnetError(`the ${v2.MODEL} did not answer ${poll}`, { command: poll });
  }

  checkPresent(ch) {
    this.checkChannel(ch, v2.CHANNELS);
    if (!this.state.fast?.[ch - 1]?.present) throw new LecnetError(`slot ${ch} of the ${v2.MODEL} has no module`);
  }

  /** The frequencies slot `ch` can tune right now, from the latest pages. */
  tuningFor(ch) {
    const rx = this.state.rx?.[ch - 1];
    const tx = this.state.tx?.[ch - 1];
    return rx ? v2.tuningRange(rx.block, tx?.block, tx?.stepKhz ?? 25) : null;
  }

  // --- writes -------------------------------------------------------------------

  /** A per-slot setting. `key` is a CHANNEL_COMMANDS key. Resolves the read-back events ({ fast, rx }). */
  async setChannel(ch, key, value) {
    await this.ensure('pollrx');
    this.checkPresent(ch);
    const name = v2.CHANNEL_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    return this.set(name, ch, encode(key, value), 'pollrx');
  }

  /** A setting the unit takes for all six slots at once; the others keep their current values. */
  async setArray(ch, key, value) {
    await this.ensure('pollrx');
    this.checkPresent(ch);
    const name = v2.ARRAY_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    if (key === 'talkback' && value && !this.state.rx[ch - 1].talkbackAvailable) {
      throw new LecnetError(`slot ${ch} cannot use talkback in its compatibility mode`);
    }
    const current = this.state.rx.map((r, i) => currentValue(key, r, this.state.fast[i]));
    current[ch - 1] = encode(key, value);
    return this.set(name, '*', current, 'pollrx');
  }

  /** Diversity for the pair holding slot `ch`; every pair is sent, the others with their current modes. */
  async setDiversity(ch, mode) {
    await this.ensure('pollrx');
    this.checkPresent(ch);
    const pair = v2.pairOf(ch);
    const m = mode ? 1 : 0;
    if (m === 1) {
      const a = 2 * pair - 2;
      const both = this.state.fast[a]?.present && this.state.fast[a + 1]?.present;
      if (!both || this.state.rx[a].block !== this.state.rx[a + 1].block) {
        throw new LecnetError(`ratio diversity needs modules of the same block in slots ${a + 1} and ${a + 2}`);
      }
    }
    const current = Array.from({ length: v2.PAIRS }, (_, p) => this.state.rx[2 * p].diversityMode ?? 0);
    current[pair - 1] = m;
    return this.set(v2.DIVERSITY_COMMAND, '*', current, 'pollrx');
  }

  /**
   * Tune slot `ch` to `khz`, clamped to what the slot can tune and snapped to
   * its step. The pilot block follows: a wideband transmitter's comes from the
   * frequency, a narrowband transmitter's is its own block. Resolves the
   * read-back events ({ fast, rx }).
   */
  async setFrequency(ch, khz) {
    await this.ensure('pollrx');
    await this.ensure('polltx');
    this.checkPresent(ch);
    const range = this.tuningFor(ch);
    if (!range) throw new LecnetError(`slot ${ch} reports no module block`);
    const target = snapToRange(khz, range);
    const rx = this.state.rx[ch - 1];
    const tx = this.state.tx[ch - 1];
    const scanning = !!this.state.fast[ch - 1]?.scanning;
    const pilotNow = scanning ? rx.pilotBlockStored : rx.pilotBlock;
    const pilot = v2.isNarrowband(rx.block, tx.block) ? String(tx.block) : v2.pilotBlockForKhz(target, pilotNow);
    if (pilot && /^\d+$/.test(pilot) && pilot !== pilotNow) {
      const pilots = this.state.rx.map((r, i) => Number((this.state.fast[i]?.scanning ? r.pilotBlockStored : r.pilotBlock) || 0));
      pilots[ch - 1] = Number(pilot);
      await this.send(`${v2.ARRAY_COMMANDS.pilotBlock}(*)={${pilots.join(',')}}`);
    }
    return this.set(v2.CHANNEL_COMMANDS.frequencyIndex, ch, v2.khzToIndex(target, rx.block), 'pollrx');
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, v2.DESC_MAX);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    return this.set(v2.FRAME_COMMANDS.description, null, value, 'pollfd');
  }

  /** A frame setting: panelLock (boolean) or antennaPower (0..3). Resolves the read-back events ({ fast, fd }). */
  async setFrame(key, value) {
    const name = v2.FRAME_COMMANDS[key];
    if (!name || key === 'description') throw new LecnetError(`unknown setting ${key}`);
    const v = key === 'panelLock' ? (value ? 1 : 0) : Math.max(0, Math.min(v2.ANTENNA_POWER.length - 1, Math.trunc(Number(value))));
    return this.set(name, null, v, 'pollfd');
  }
}

/** Clamp to the range, then snap to the step grid counted from the block start. */
export function snapToRange(khz, { minKhz, maxKhz, stepKhz, baseKhz }) {
  const n = Number.isFinite(khz) ? khz : minKhz;
  const snapped = Math.round((n - baseKhz) / stepKhz) * stepKhz + baseKhz;
  return Math.min(maxKhz, Math.max(minKhz, snapped));
}

function encode(key, value) {
  switch (key) {
    case 'name': {
      const text = String(value ?? '').slice(0, v2.NAME_MAX);
      if (UNQUOTABLE.test(text)) throw new LecnetError('a name cannot contain quotes or backslashes');
      return text;
    }
    case 'mute':
    case 'powered':
    case 'phaseInverted':
    case 'squelchBypass':
    case 'talkback':
      return value ? 1 : 0;
    case 'audioLevel':
      return Math.max(v2.AUDIO_LEVEL.min, Math.min(v2.AUDIO_LEVEL.max, Math.round(Number(value))));
    case 'smartNr':
      return Math.max(0, Math.min(v2.SMART_NR.length - 1, Math.trunc(Number(value))));
    case 'groupTuning':
      return Math.max(0, Math.min(v2.GROUP_TUNING.length - 1, Math.trunc(Number(value))));
    case 'compat': {
      const code = Math.trunc(Number(value));
      if (!v2.isCompatCode(code)) throw new LecnetError(`compatibility mode ${value} does not exist on a ${v2.MODEL}`);
      return code;
    }
    default:
      return Math.trunc(Number(value));
  }
}

function currentValue(key, rx, fast) {
  switch (key) {
    case 'audioLevel':
      return rx.audioLevel;
    case 'squelchBypass':
      return fast?.squelchBypass ? 1 : 0;
    case 'groupTuning':
      return rx.groupTuning;
    case 'compat':
      return rx.compat;
    case 'talkback':
      return rx.talkback ? 1 : 0;
    case 'pilotBlock':
      return Number((fast?.scanning ? rx.pilotBlockStored : rx.pilotBlock) || 0);
    default:
      throw new LecnetError(`no current value for ${key}`);
  }
}
