// A connected OctoPack2, on the shared LecnetDevice.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'fast'  (fast[])        meters, link, slot and battery state; every page carries them
//   'rx'    (rx[])          receiver settings per channel, with each module's band
//   'tx'    (tx[])          what each receiver holds about its transmitter
//   'fd'    (fd)            the frame: description, network, versions
//   'ug'    (groups[])      user groups U and V per module, as group channel indexes
//   'aux'   (string[])      module firmware per module ('' for an empty slot)
//   'sd'    ({ channel, start, levels })  a module's scan data, while it scans

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE } from '../lecnet/reply.js';
import * as op from './octopack2.js';

/** The poll rotation. Every page refreshes the meters; pollrx comes round most often. */
const ROTATION = Object.freeze(['pollrx', 'polltx', 'pollrx', 'pollfd']);

/** How many times in a row a module's pollug is asked for before it is left alone. */
const UG_TRIES = 3;

const emptyGroups = () => Array.from({ length: op.MODULES }, () => ({ U: [], V: [] }));

/** The user groups a module holds, as `usrgrpfreq(m,g)` numbers them. */
export const USER_GROUPS = Object.freeze({ U: 1, V: 2 });

export const OCTOPACK2_DIALECT = Object.freeze({
  model: op.MODEL,
  ids: op.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: ['pollrx', 'polltx', 'pollfd', ...Array.from({ length: op.MODULES }, (_, m) => op.ugPoll(m + 1))],

  parsePage(poll, hex, device) {
    const base = op.pollBase(poll);
    const expected = op.pageBytes(poll);
    if (!Number.isFinite(expected) || hex.length / 2 < expected) {
      throw new LecnetError(`${device.host} sent a ${poll} page of ${hex.length / 2} bytes; expected ${expected}`);
    }
    const page = op.parsePage(poll, hex);
    const events = { fast: page.fast };
    noteGroupCounters(device, page.groupCounters);
    if (page.body) {
      if (base === 'pollug') {
        const m = page.body.module;
        const groups = (device.state.ug ?? emptyGroups()).map((g) => ({ ...g }));
        if (m >= 1 && m <= op.MODULES) groups[m - 1] = { U: page.body.U, V: page.body.V };
        device.groupsChanged.delete(m);
        device.groupTries.delete(m);
        events.ug = groups;
      } else {
        events[base.slice(4)] = page.body;
      }
    }
    return { events };
  },

  /** Read each fitted module's firmware once. */
  async probe(device) {
    const aux = [];
    for (let m = 1; m <= op.MODULES; m++) {
      const present = device.state.fast?.[2 * (m - 1)]?.present;
      aux.push(present ? (await device.client.query(`${op.FLAT_COMMANDS.moduleFirmware}(${m})`).catch(() => '')).trim() : '');
    }
    device.state.aux = aux;
    device.emit('aux', aux);
  },

  // A changed module's groups are read ahead of the rotation, but a module
  // whose pollug is refused or unreadable is given up on after a few tries
  // (until its counter moves again) so the other pages keep coming.
  rotation(device, step) {
    if (device.groupsChanged.size) {
      const m = Math.min(...device.groupsChanged);
      const tries = (device.groupTries.get(m) ?? 0) + 1;
      if (tries >= UG_TRIES) {
        device.groupsChanged.delete(m);
        device.groupTries.delete(m);
      } else {
        device.groupTries.set(m, tries);
      }
      return op.ugPoll(m);
    }
    return ROTATION[step % ROTATION.length];
  },
});

/** A module whose user-group counter moved since the last page has its groups re-read. */
function noteGroupCounters(device, counters) {
  if (device.groupCounters) {
    counters.forEach((c, m) => {
      if (c !== device.groupCounters[m]) device.groupsChanged.add(m + 1);
    });
  }
  device.groupCounters = counters;
}

export class OctoPack2Device extends LecnetDevice {
  constructor(options = {}) {
    super({ ...options, dialect: OCTOPACK2_DIALECT });
    this.groupCounters = null;
    this.groupsChanged = new Set();
    this.groupTries = new Map();
  }

  get channelCount() {
    return op.CHANNELS;
  }

  /** The channel's receiver settings, refusing a slot with no module in it. */
  async occupied(ch) {
    this.checkChannel(ch, op.CHANNELS);
    if (!this.state.rx || !this.state.fast) await this.poll('pollrx');
    if (!this.state.rx || !this.state.fast) throw new LecnetError(`the ${op.MODEL} has not reported its receivers; channel ${ch} cannot be set`);
    if (!this.state.fast[ch - 1].present) {
      throw new LecnetError(`slot ${op.moduleOf(ch)} of the ${op.MODEL} has no receiver module; channel ${ch} cannot be set`);
    }
    return this.state.rx[ch - 1];
  }

  /** As `occupied`, and the module's band must be one this driver can tune. */
  async fitted(ch) {
    const rx = await this.occupied(ch);
    if (!op.blockRange(rx.block)) {
      throw new LecnetError(
        rx.block
          ? `slot ${op.moduleOf(ch)} of the ${op.MODEL} reports band "${rx.block}", which is not known; channel ${ch} cannot be set`
          : `slot ${op.moduleOf(ch)} of the ${op.MODEL} has no receiver module; channel ${ch} cannot be set`,
      );
    }
    return rx;
  }

  /**
   * Tune a channel, kHz, on its module's band. The pilot block the receiver
   * expects is updated first when the new frequency needs a different one.
   * Resolves the read-back pollrx body.
   */
  async setFrequency(ch, khz) {
    const rx = await this.fitted(ch);
    const index = op.khzToIndex(khz, rx.block);
    if (index == null) throw new LecnetError(`${khz / 1000} MHz is outside band ${rx.block} of slot ${op.moduleOf(ch)}`);
    const scanning = this.state.fast[ch - 1].scanning;
    const tx = this.state.tx?.[ch - 1];
    const current = scanning ? rx.pilotBlockStored : rx.pilotBlock;
    const pilot = op.requiredPilotBlock(rx, tx, khz);
    if (pilot !== current) {
      const blocks = this.state.rx.map((r, i) => (this.state.fast[i].scanning ? r.pilotBlockStored : r.pilotBlock));
      blocks[ch - 1] = pilot;
      await this.send(`${op.FLAT_COMMANDS.pilotBlock}(*)={${blocks.join(',')}}`);
    }
    const events = await this.set(op.CHANNEL_COMMANDS.frequency, [op.moduleOf(ch), op.subOf(ch)], index, 'pollrx');
    return events?.rx;
  }

  /**
   * A channel setting the unit takes as the whole eight-channel vector,
   * `name(*,*)={...}`; the other channels carry their current values.
   * `key` is one of VECTOR_COMMANDS. Resolves the read-back pollrx body.
   */
  async setVector(ch, key, value) {
    if (!op.VECTOR_COMMANDS.includes(key)) throw new LecnetError(`unknown setting ${key}`);
    await this.fitted(ch);
    const onTx = TX_KEYS.has(key);
    if (onTx && !this.state.tx) await this.poll('polltx');
    if (onTx && !this.state.tx) throw new LecnetError(`the ${op.MODEL} has not reported its transmitter settings; channel ${ch} cannot be set`);
    const values = this.state.rx.map((r, i) => currentValue(key, r, this.state.fast[i], this.state.tx?.[i]));
    values[ch - 1] = Math.trunc(Number(value));
    const events = await this.set(op.CHANNEL_COMMANDS[key], '*,*', values, onTx ? 'polltx' : 'pollrx');
    return onTx ? events?.tx : events?.rx;
  }

  /**
   * A module setting, for the module channel `ch` is on. `key` is one of
   * MODULE_SINGLE_COMMANDS (sent as `name(m)=v`) or MODULE_VECTOR_COMMANDS
   * (sent as `name(*)={a,b,c,d}`, the other modules at their current values).
   * Resolves the read-back pollrx body.
   */
  async setModule(ch, key, value) {
    await this.fitted(ch);
    const m = op.moduleOf(ch);
    const v = Math.trunc(Number(value));
    let events;
    if (op.MODULE_SINGLE_COMMANDS.includes(key)) {
      events = await this.set(op.MODULE_COMMANDS[key], m, v, 'pollrx');
    } else if (op.MODULE_VECTOR_COMMANDS.includes(key)) {
      if (key === 'block606' && !this.state.tx) await this.poll('polltx');
      const values = Array.from({ length: op.MODULES }, (_, i) => currentModuleValue(key, this.state.rx[2 * i], this.state.tx?.[2 * i]));
      values[m - 1] = v;
      await this.send(`${op.MODULE_COMMANDS[key]}(*)={${values.join(',')}}`);
      if (key === 'block606') await this.poll('polltx');
      events = (await this.poll('pollrx'))?.events;
    } else {
      throw new LecnetError(`unknown setting ${key}`);
    }
    return events?.rx;
  }

  /**
   * Move a module's transmitters to block 606 or back to the band. Each
   * channel of the module is kept inside the span its transmitter can reach
   * and given the pilot block it then needs. Resolves the read-back pollrx body.
   */
  async setBlock606(ch, on) {
    const rx = await this.fitted(ch);
    if (!op.offersBlock606(rx.block)) throw new LecnetError(`band ${rx.block} cannot use block 606`);
    await this.setModule(ch, 'block606', on ? 1 : 0);
    const first = 2 * (op.moduleOf(ch) - 1) + 1;
    let out = this.state.rx;
    for (const c of [first, first + 1]) {
      const r = this.state.rx[c - 1];
      const t = this.state.tx?.[c - 1];
      const khz = this.state.fast[c - 1].scanning ? r.frequencyStoredKhz : r.frequencyKhz;
      const win = op.tuningWindow(r.block, op.tuningStepKhz(r.block, r.groupTuning, t?.stepKhz), t?.block);
      if (!win || khz == null) continue;
      const snapped = Math.min(win.maxKhz, Math.max(win.minKhz, Math.round((khz - win.minKhz) / win.stepKhz) * win.stepKhz + win.minKhz));
      out = (await this.setFrequency(c, snapped)) ?? out;
    }
    return out;
  }

  /**
   * Send the channel's settings to its transmitter over IR (an SRc module).
   * Resolves true when the unit took the command.
   */
  async sendToTransmitter(ch) {
    await this.fitted(ch);
    try {
      await this.send(`${op.CHANNEL_COMMANDS.sendToTx}(${op.moduleOf(ch)},${op.subOf(ch)})`);
      return true;
    } catch (err) {
      if (err instanceof LecnetError) return false;
      throw err;
    }
  }

  /**
   * Replace user group U or V of the module channel `ch` is on, as kHz.
   * Resolves every module's groups as read back.
   */
  async setUserGroup(ch, letter, frequencies) {
    const rx = await this.fitted(ch);
    const g = USER_GROUPS[letter];
    if (!g) throw new LecnetError(`group ${letter} is not a user group`);
    if (frequencies.length > op.UG_MAX_ENTRIES) throw new LecnetError(`a user group holds at most ${op.UG_MAX_ENTRIES} frequencies`);
    const indexes = frequencies.map((khz) => {
      const idx = op.groupKhzToIndex(khz, rx.block);
      if (idx == null) throw new LecnetError(`${khz / 1000} MHz is outside band ${rx.block} of slot ${op.moduleOf(ch)}`);
      return idx;
    });
    const m = op.moduleOf(ch);
    await this.send(`${op.MODULE_COMMANDS.userGroup}(${m},${g})=$${op.groupWire(indexes)}`);
    return (await this.poll(op.ugPoll(m)))?.events?.ug ?? this.state.ug;
  }

  // --- scan -----------------------------------------------------------------

  /** The modules that can scan: fitted, powered, on a band this driver knows. */
  scanModules() {
    const out = [];
    for (let m = 1; m <= op.MODULES; m++) {
      const f = this.state.fast?.[2 * (m - 1)];
      const r = this.state.rx?.[2 * (m - 1)];
      if (f?.present && f.powered && op.moduleScan(r?.block)) out.push(m);
    }
    return out;
  }

  /** The span the scan covers: every module that can scan, on one 100 kHz grid. */
  scanGeometry() {
    return op.scanUnion(this.scanModules().map((m) => op.moduleScan(this.state.rx[2 * (m - 1)].block))) ?? op.SCAN_DEFAULT;
  }

  /** Clear each module's scan and start every module that can scan. Their receivers go off air. */
  async startScan() {
    const modules = this.scanModules();
    if (!modules.length) throw new LecnetError(`the ${op.MODEL} has no powered receiver module to scan with`);
    for (const m of modules) await this.send(`${op.MODULE_COMMANDS.scanInit}(${m})=1`);
    const on = Array.from({ length: op.MODULES }, (_, i) => (modules.includes(i + 1) ? 1 : 0));
    await this.send(`${op.MODULE_COMMANDS.scan}(*)={${on.join(',')}}`);
    this.scanBuffers = new Map(
      modules.map((m) => {
        const block = this.state.rx[2 * (m - 1)].block;
        return [m, { block, levels: new Array(op.moduleScan(block).points).fill(0) }];
      }),
    );
  }

  /** Stop every module's scan; the receivers return to their frequencies. */
  async stopScan() {
    this.scanBuffers = null;
    await this.send(`${op.MODULE_COMMANDS.scan}(*)={${new Array(op.MODULES).fill(0).join(',')}}`);
  }

  /**
   * Read what each scanning module has added since the last read and return
   * the levels over `scanGeometry()`, raw (RSSI scale); points no module
   * covers, or not scanned yet, are 0. Where two modules overlap the higher
   * level is kept.
   */
  async readScan() {
    if (!this.scanBuffers) throw new LecnetError(`the ${op.MODEL} is not scanning`);
    for (const [m, buf] of this.scanBuffers) {
      const parsed = await this.poll(op.sdPoll(2 * (m - 1) + 1));
      const sd = parsed?.events?.sd;
      if (!sd) continue;
      const size = buf.levels.length;
      if (sd.start < 0 || sd.start >= size) continue;
      sd.levels.forEach((b, k) => (buf.levels[(sd.start + k) % size] = b));
    }
    const geo = op.scanUnion([...this.scanBuffers.values()].map((b) => op.moduleScan(b.block)));
    const out = new Array(geo.points).fill(0);
    for (const buf of this.scanBuffers.values()) {
      const g = op.moduleScan(buf.block);
      buf.levels.forEach((b, k) => {
        const i = Math.round((g.startKhz + k * g.stepKhz - geo.startKhz) / geo.stepKhz);
        if (i >= 0 && i < out.length && b > out[i]) out[i] = b;
      });
    }
    return out;
  }

  /** Power a channel's module on or off; both its channels follow. Resolves the read-back pollrx body. */
  async setPowered(ch, on) {
    await this.occupied(ch);
    const events = await this.set(op.MODULE_COMMANDS.powered, op.moduleOf(ch), on ? 1 : 0, 'pollrx');
    return events?.rx;
  }

  async setName(ch, text) {
    const value = String(text ?? '').slice(0, op.NAME_MAX);
    if (UNQUOTABLE.test(value)) throw new LecnetError('a name cannot contain quotes or backslashes');
    await this.fitted(ch);
    const events = await this.set(op.FLAT_COMMANDS.name, ch, value, 'pollrx');
    return events?.rx;
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, op.DESC_MAX);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    const events = await this.set(op.FLAT_COMMANDS.description, null, value, 'pollfd');
    return events?.fd;
  }
}

const TX_KEYS = new Set(['txStep', 'batteryType']);

function currentModuleValue(key, rx, tx) {
  switch (key) {
    case 'diversity':
      return rx.diversityMode ?? 0;
    case 'talkback':
      return rx.talkbackEnable ? 1 : 0;
    case 'block606':
      return tx?.block === '606' ? 1 : 0;
    default:
      throw new LecnetError(`no current value for ${key}`);
  }
}

function currentValue(key, rx, fast, tx) {
  switch (key) {
    case 'mixTrim':
      return rx.mixTrim;
    case 'batteryAlert':
      return rx.batteryAlertMin;
    case 'txStep':
      return op.txStepWire(tx?.stepKhz);
    case 'batteryType':
      return tx?.batteryType ?? 0;
    case 'compat':
      return rx.compat;
    case 'smartNr':
      return rx.smartNr;
    case 'audioLevel':
      return rx.audioLevel;
    case 'groupTuning':
      return rx.groupTuning;
    case 'phase':
      return fast.phaseInverted ? 1 : 0;
    case 'pilotBypass':
      return fast.pilotBypass ? 1 : 0;
    default:
      throw new LecnetError(`no current value for ${key}`);
  }
}
