// A connected IFBT2, on the shared LecnetDevice.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'main'  ({ channels, frame })   everything in the `poll` page
//   'ug'    (groups[])              user groups U..X
//
// At connect the unit is asked its transmitter band (`band ?`), which bounds
// tuning when a channel's receiver block is not one the tables know.

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE } from '../lecnet/reply.js';
import * as ifbt2 from './ifbt2.js';

export const IFBT2_DIALECT = Object.freeze({
  model: ifbt2.MODEL,
  ids: ifbt2.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: ['poll', 'pollug'],

  parsePage(poll, hex, device) {
    const expected = ifbt2.pageBytes(poll);
    if (hex.length / 2 < expected) {
      throw new LecnetError(`${device.host} sent a ${poll} page of ${hex.length / 2} bytes; expected ${expected}`);
    }
    const page = ifbt2.parsePage(poll, hex);
    if (poll === 'pollug') {
      device.groupsChanged = false;
      return { events: { ug: page } };
    }
    const counter = page.frame.groupCounter;
    if (device.groupCounter != null && counter !== device.groupCounter) device.groupsChanged = true;
    device.groupCounter = counter;
    return { events: { main: page } };
  },

  async probe(device) {
    device.band = ifbt2.normalizeBand(await device.client.query('band').catch(() => ''));
  },

  // A changed group list is fetched between two `poll` pages, never twice in
  // a row: a unit that will not give the groups still has its meters read.
  rotation(device) {
    const ug = device.groupsChanged && !device.askedGroups;
    device.askedGroups = ug;
    return ug ? 'pollug' : 'poll';
  },
});

export class Ifbt2Device extends LecnetDevice {
  constructor(options = {}) {
    super({ ...options, dialect: IFBT2_DIALECT });
    this.band = 'A1';
    this.groupCounter = null;
    this.groupsChanged = false;
    this.askedGroups = false;
  }

  get channelCount() {
    return ifbt2.CHANNELS;
  }

  /** The `id ?` variant, e.g. IFBT2.0/E01. */
  get variant() {
    return this.identity?.model ?? 'IFBT2.0';
  }

  get powerLevels() {
    return ifbt2.powerLevels(this.variant);
  }

  /** The tuning range of channel `ch`, from its receiver type and block. */
  tuning(ch) {
    const c = this.state.main?.channels?.[ch - 1];
    return ifbt2.tuning({ rxBlock: c?.rx.block, rxType: c?.rx.type, band: this.band });
  }

  /** A per-channel setting. `key` is a CHANNEL_COMMANDS key. Resolves the read-back page. */
  async setChannel(ch, key, value) {
    this.checkChannel(ch, ifbt2.CHANNELS);
    const name = ifbt2.CHANNEL_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    const events = await this.set(name, ch, encode(key, value), 'poll');
    return events?.main ?? null;
  }

  /** A setting the unit takes only for both channels at once; the other keeps its current value. */
  async setArray(ch, key, value) {
    this.checkChannel(ch, ifbt2.CHANNELS);
    const name = ifbt2.ARRAY_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    if (!this.state.main) await this.poll('poll');
    if (!this.state.main) throw new LecnetError(`${this.host} has not given its settings yet, so ${name} cannot be sent for both channels`);
    const current = this.state.main.channels.map((c) => Math.trunc(Number(c[key])));
    current[ch - 1] = Math.trunc(Number(value));
    const events = await this.set(name, '*', current, 'poll');
    return events?.main ?? null;
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, ifbt2.DESC_BYTES);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    const events = await this.set(ifbt2.DEVICE_COMMANDS.description, null, value, 'poll');
    return events?.main ?? null;
  }

  /** Test tone, for the whole unit: `tone`, `toneFrequency` (Hz) or `toneLevel` (code). */
  async setTone(key, value) {
    const name = ifbt2.DEVICE_COMMANDS[key];
    if (!name || !['tone', 'toneFrequency', 'toneLevel'].includes(key)) throw new LecnetError(`unknown setting ${key}`);
    const events = await this.set(name, null, key === 'tone' ? (value ? 1 : 0) : Math.trunc(Number(value)), 'poll');
    return events?.main ?? null;
  }
}

function encode(key, value) {
  switch (key) {
    case 'name': {
      const text = String(value ?? '').slice(0, ifbt2.NAME_BYTES);
      if (UNQUOTABLE.test(text)) throw new LecnetError('a name cannot contain quotes or backslashes');
      return text;
    }
    case 'rfOn':
    case 'mute':
    case 'phaseInverted':
      return value ? 1 : 0;
    default:
      return Math.trunc(Number(value));
  }
}
