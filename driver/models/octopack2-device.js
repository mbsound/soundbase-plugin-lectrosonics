// A connected OctoPack2, on the shared LecnetDevice.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'fast'  (fast[])        meters, link, slot and battery state; every page carries them
//   'rx'    (rx[])          receiver settings per channel, with each module's band
//   'tx'    (tx[])          what each receiver holds about its transmitter
//   'fd'    (fd)            the frame: description, network, versions
//   'ug'    (groups[])      user groups U and V per module, as group channel indexes
//   'aux'   (string[])      module firmware per module ('' for an empty slot)

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE } from '../lecnet/reply.js';
import * as op from './octopack2.js';

/** The poll rotation. Every page refreshes the meters; pollrx comes round most often. */
const ROTATION = Object.freeze(['pollrx', 'polltx', 'pollrx', 'pollfd']);

/** How many times in a row a module's pollug is asked for before it is left alone. */
const UG_TRIES = 3;

const emptyGroups = () => Array.from({ length: op.MODULES }, () => ({ U: [], V: [] }));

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
    const values = this.state.rx.map((r, i) => currentValue(key, r, this.state.fast[i]));
    values[ch - 1] = Math.trunc(Number(value));
    const events = await this.set(op.CHANNEL_COMMANDS[key], '*,*', values, 'pollrx');
    return events?.rx;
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

function currentValue(key, rx, fast) {
  switch (key) {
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
