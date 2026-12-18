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

  /** The tuning step of slot `ch`, 25 or 100 kHz; every slot is sent, the others with their current steps. */
  async setStepSize(ch, stepKhz) {
    await this.ensure('pollrx');
    await this.ensure('polltx');
    this.checkPresent(ch);
    if (stepKhz !== 25 && stepKhz !== 100) throw new LecnetError(`a step of ${stepKhz} kHz does not exist`);
    const steps = this.state.tx.map((t) => t.stepKhz);
    steps[ch - 1] = stepKhz;
    await this.send(`${v2.ARRAY_COMMANDS.stepSize}(*)={${steps.join(',')}}`);
    await this.poll('polltx');
    // the frequency stays on the new grid
    return this.setFrequency(ch, this.state.rx[ch - 1].frequencyKhz);
  }

  /**
   * The transmitter block of slot `ch`: one of the module block's narrow
   * blocks for a narrowband transmitter, or the module block itself. The
   * frequency is brought inside the range that leaves.
   */
  async setTxBlock(ch, block) {
    await this.ensure('pollrx');
    await this.ensure('polltx');
    this.checkPresent(ch);
    const rxBlock = this.state.rx[ch - 1].block;
    if (block !== rxBlock && !v2.txBlocksFor(rxBlock).includes(block)) throw new LecnetError(`block ${block} is not inside module block ${rxBlock}`);
    await this.send(`txblock(${ch})="${block}"`);
    await this.poll('polltx');
    return this.setFrequency(ch, this.state.rx[ch - 1].frequencyKhz);
  }

  /** Send slot `ch`'s frequency, mode and step to a transmitter held at the IR port. Resolves true once the unit has taken it. */
  async irSend(ch, { timeoutMs = 10_000, gapMs = 200 } = {}) {
    await this.ensure('pollrx');
    await this.ensure('polltx');
    this.checkPresent(ch);
    const rx = this.state.rx[ch - 1];
    const fast = this.state.fast[ch - 1];
    const tx = this.state.tx[ch - 1];
    return this.whilePaused(async () => {
      // wait until the unit is free to send
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const busy = Number(String(await this.client.query('txsendset').catch(() => '0')).trim());
        if (!busy) break;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, gapMs));
      }
      if (olderThan(this.identity?.firmware, '1.0.1')) {
        await this.send(`txsendset(${ch})`);
        return true;
      }
      const khz = fast?.scanning ? rx.frequencyStoredKhz : rx.frequencyKhz;
      const stored = fast?.scanning ? rx.pilotBlockStored : rx.pilotBlock;
      const text = v2.irSendText({
        // the pilot block holding the frequency; a narrowband transmitter's own block
        pilotBlock: v2.isNarrowband(rx.block, tx.block) ? String(tx.block) : v2.pilotBlockForKhz(khz, stored) ?? stored,
        frequencyKhz: khz,
        compat: rx.compat,
        stepKhz: tx.stepKhz,
      });
      await this.send(`txsendset(${ch})="${text}"`);
      return true;
    });
  }

  /** Start slot `ch`'s battery timer again. */
  async resetBatteryTimer(ch) {
    this.checkPresent(ch);
    await this.send(`txbtime(${ch})=0`);
    return (await this.poll('pollrx'))?.events;
  }

  /** Rewrite user group `g` (1-4): its name and its frequencies, kHz. Resolves the read-back groups. */
  async setUserGroup(g, { name, frequencies }) {
    if (!(g >= 1 && g <= v2.UG_GROUPS)) throw new LecnetError(`group ${g} does not exist`);
    if (name != null) {
      const text = String(name).slice(0, v2.UG_NAME_BYTES);
      if (UNQUOTABLE.test(text)) throw new LecnetError('a group name cannot contain quotes or backslashes');
      await this.send(`usrgrpname(${g})="${text}"`);
    }
    if (frequencies) {
      const out = Buffer.alloc(v2.UG_SLOTS * 2, 0xff);
      frequencies.slice(0, v2.UG_SLOTS).forEach((khz, i) => out.writeUInt16BE(khz / v2.UG_STEP_KHZ, i * 2));
      await this.send(`usrgrpfreq(${g})=$${out.toString('hex').toUpperCase()}`);
    }
    return (await this.poll('pollug'))?.events?.ug;
  }

  // --- scan ----------------------------------------------------------------------

  /** Scan with slot `ch`'s module, clearing its stored scan first; it receives nothing until the scan stops. */
  async startScan(ch) {
    await this.ensure('pollrx');
    this.checkPresent(ch);
    this.scanBuffer = { slot: ch, levels: new Array(v2.scanGeometry(this.state.rx[ch - 1].block).points).fill(0) };
    await this.send(`rxscaninit(${ch})=1`);
    await this.send(`${v2.ARRAY_COMMANDS.scan}(*)={${Array.from({ length: v2.CHANNELS }, (_, i) => (i === ch - 1 ? 1 : 0)).join(',')}}`);
  }

  async stopScan() {
    await this.send(`${v2.ARRAY_COMMANDS.scan}(*)={${new Array(v2.CHANNELS).fill(0).join(',')}}`);
  }

  /** The scan so far of slot `ch`: raw level bytes, one per point, filled in as the module sweeps. */
  async readScan(ch) {
    const geo = v2.scanGeometry(this.state.rx?.[ch - 1]?.block);
    if (this.scanBuffer?.slot !== ch || this.scanBuffer.levels.length !== geo.points) this.scanBuffer = { slot: ch, levels: new Array(geo.points).fill(0) };
    const hex = await this.client.page(`pollsd(${ch})`);
    if (hex == null) throw new LecnetError(`the ${v2.MODEL} did not return its scan`);
    const b = Buffer.from(hex, 'hex');
    let at = v2.FAST_BYTES * v2.CHANNELS;
    if (b.length < at + 2) throw new LecnetError(`the ${v2.MODEL} sent a scan page of ${b.length} bytes`);
    let k = b.readInt16BE(at);
    at += 2;
    if (k < 0 || k >= geo.points) return this.scanBuffer.levels;
    for (; at < b.length; at++) {
      this.scanBuffer.levels[k] = b[at];
      k = (k + 1) % geo.points;
    }
    return this.scanBuffer.levels;
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, v2.DESC_MAX);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    return this.set(v2.FRAME_COMMANDS.description, null, value, 'pollfd');
  }

  /** A frame setting: panelLock (boolean), antennaPower (0..3) or backlight (1..4). Resolves the read-back events ({ fast, fd }). */
  async setFrame(key, value) {
    const name = v2.FRAME_COMMANDS[key];
    if (!name || key === 'description') throw new LecnetError(`unknown setting ${key}`);
    const v =
      key === 'panelLock'
        ? value
          ? 1
          : 0
        : key === 'backlight'
          ? Math.max(1, Math.min(v2.BACKLIGHT.length, Math.trunc(Number(value))))
          : Math.max(0, Math.min(v2.ANTENNA_POWER.length - 1, Math.trunc(Number(value))));
    return this.set(name, null, v, 'pollfd');
  }
}

/** True when dotted version `a` is older than `b`; an unknown version counts as current. */
function olderThan(a, b) {
  if (!a) return false;
  const pa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0;
  }
  return false;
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
    case 'talkbackOutput': {
      const out = Math.trunc(Number(value));
      if (!(out >= 1 && out <= v2.CHANNELS)) throw new LecnetError(`there is no output ${value}`);
      return out - 1;
    }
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
    case 'talkbackOutput':
      return rx.talkbackOutput - 1;
    default:
      throw new LecnetError(`no current value for ${key}`);
  }
}
