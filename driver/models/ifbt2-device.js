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

  /** A receiver setting for channel `ch`; `key` is an RX_COMMANDS key other than type and block. */
  async setReceiver(ch, key, value) {
    this.checkChannel(ch, ifbt2.CHANNELS);
    const name = ifbt2.RX_COMMANDS[key];
    if (!name || key === 'type' || key === 'block') throw new LecnetError(`unknown receiver setting ${key}`);
    let v = value;
    if (key === 'name') {
      v = String(value ?? '').slice(0, ifbt2.NAME_BYTES);
      if (UNQUOTABLE.test(v)) throw new LecnetError('a name cannot contain quotes or backslashes');
    } else if (typeof value === 'boolean') v = value ? 1 : 0;
    else v = Math.trunc(Number(value));
    const events = await this.set(name, ch, v, 'poll');
    return events?.main ?? null;
  }

  /**
   * The receiver type for channel `ch` (an index into RECEIVER_TYPES). A block
   * the new type cannot use moves to its first, and a frequency outside the
   * new range is brought inside it.
   */
  async setReceiverType(ch, type) {
    this.checkChannel(ch, ifbt2.CHANNELS);
    if (!ifbt2.receiverTypesFor(this.band).includes(type)) throw new LecnetError(`a ${ifbt2.RECEIVER_TYPES[type] ?? type} receiver is not offered on band ${this.band}`);
    await this.send(`rxtype(${ch})=${type}`);
    const page = await this.readBackMain();
    const blocks = ifbt2.receiverBlocksFor(this.band, type);
    if (blocks.length && !blocks.includes(page?.channels[ch - 1].rx.block)) return this.setReceiverBlock(ch, blocks[0]);
    return this.keepInRange(ch, page);
  }

  async setReceiverBlock(ch, block) {
    this.checkChannel(ch, ifbt2.CHANNELS);
    const type = this.state.main?.channels[ch - 1].rx.type;
    if (!ifbt2.receiverBlocksFor(this.band, type).includes(block)) throw new LecnetError(`block ${block} is not offered for this receiver on band ${this.band}`);
    await this.send(`rxblock(${ch})="${block}"`);
    return this.keepInRange(ch, await this.readBackMain());
  }

  /** Bring channel `ch`'s frequency inside its tuning range, if it has left it. */
  async keepInRange(ch, page) {
    const c = page?.channels[ch - 1];
    if (!c) return page;
    const t = this.tuning(ch);
    if (ifbt2.onGrid(c.frequencyKhz, t)) return page;
    return this.setChannel(ch, 'frequencyKhz', ifbt2.snapFrequency(c.frequencyKhz, t));
  }

  async readBackMain() {
    return (await this.poll('poll'))?.events?.main ?? null;
  }

  /** An IR transfer with channel `ch`'s receiver; `action` is an IR_ACTIONS key. Resolves true when it worked. */
  async irChannel(ch, action) {
    this.checkChannel(ch, ifbt2.CHANNELS);
    const code = ifbt2.IR_ACTIONS[action];
    if (code == null) throw new LecnetError(`unknown IR action ${action}`);
    const ok = await this.irTransfer(`rxir(${ch})=${code}`);
    await this.readBackMain();
    return ok;
  }

  /** A front-panel setting `name=value`; resolves the read-back page. */
  async setFrame(key, value) {
    const name = ifbt2.DEVICE_COMMANDS[key];
    if (!name || !['panelLock', 'lcdBrightness'].includes(key)) throw new LecnetError(`unknown setting ${key}`);
    const events = await this.set(name, null, typeof value === 'boolean' ? (value ? 1 : 0) : Math.trunc(Number(value)), 'poll');
    return events?.main ?? null;
  }

  /** Rewrite user group `g` (1-4): its name and its frequencies, kHz. Resolves the read-back groups. */
  async setUserGroup(g, { name, frequencies }) {
    if (!(g >= 1 && g <= ifbt2.UG_GROUPS)) throw new LecnetError(`group ${g} does not exist`);
    if (name != null) {
      const text = String(name).slice(0, ifbt2.UG_NAME_MAX);
      if (UNQUOTABLE.test(text)) throw new LecnetError('a group name cannot contain quotes or backslashes');
      await this.send(`usrgrpname(${g})="${text}"`);
    }
    if (frequencies) await this.send(`usrgrpfreq(${g})=$${ifbt2.groupWire(frequencies)}`);
    return (await this.poll('pollug'))?.events?.ug;
  }

  /** The last scan a receiver sent by IR: `{ counter, levels }`, or null when none has arrived. Read again only when the counter moves. */
  async readIrScan() {
    const counter = this.state.main?.frame.scanCounter;
    if (counter == null || counter === 255) return null;
    if (this.irScanCache?.counter === counter) return this.irScanCache;
    const { command, points, page } = ifbt2.IR_SCAN;
    const levels = new Array(points).fill(0);
    for (let offset = 0; offset < points; offset += page) {
      const count = Math.min(page, points - offset);
      const hex = await this.client.page(`${command}(${offset},${count})`);
      if (hex == null || hex.length / 2 < count) throw new LecnetError(`the ${ifbt2.MODEL} did not return its scan`);
      [...Buffer.from(hex.slice(0, count * 2), 'hex')].forEach((b, i) => (levels[offset + i] = b));
    }
    this.irScanCache = { counter, levels };
    return this.irScanCache;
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
