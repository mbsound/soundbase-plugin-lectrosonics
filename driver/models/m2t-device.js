// A connected M2T or M2T-X, on the shared LecnetDevice.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'channels'  (channels[])   per RF carrier: frequency, name, RF, power, mode, inputs
//   'beltpacks' (beltpacks[])  the settings the unit holds for each channel's beltpack
//   'frame'     (frame)        description, network, panel lock, key policy
//
// At connect the unit is asked `band ?` (firmware that has it) and polled
// with `poll2? $`; a unit that answers ERROR is polled with `poll? $` from
// then on.

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE, buildSet, formatValue } from '../lecnet/reply.js';
import * as m2t from './m2t.js';

export const M2T_DIALECT = Object.freeze({
  model: m2t.MODEL,
  ids: m2t.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: [],

  parsePage(poll, hex, device) {
    const id = device.identity?.model ?? 'M2T';
    const firmware = device.identity?.firmware ?? '';
    const f = m2t.featuresOf(id, firmware);
    const min = m2t.pageBytes({ masterVolume: f.masterVolume, flagsE: false, x: f.x });
    if (hex.length / 2 < min) {
      throw new LecnetError(`${device.host} sent a ${poll} page of ${hex.length / 2} bytes; expected at least ${min}`);
    }
    const page = m2t.parsePage(poll, hex, { id, firmware });
    return { events: { channels: page.channels, beltpacks: page.beltpacks, frame: page.frame } };
  },

  async probe(device) {
    const id = device.identity.model;
    const f = m2t.featuresOf(id, device.identity.firmware);
    let band = '';
    if (f.bandQuery) band = await device.client.query('band').catch(() => '');
    device.features.band = m2t.blockOf(id, band);
    device.tuning = m2t.tuningOf(id, band);
    if ((await device.poll(m2t.POLLS.poll2)) == null) {
      device.features.poll2 = false;
      if ((await device.poll(m2t.POLLS.poll)) == null) throw new LecnetError(`${device.host} refused both poll pages`);
    }
  },

  rotation(device) {
    return device.pollName;
  },
});

export class M2tDevice extends LecnetDevice {
  constructor(options = {}) {
    super({ ...options, dialect: M2T_DIALECT });
    this.features = { poll2: true, band: 'A1B1' };
    this.tuning = m2t.tuningOf('M2T', '');
  }

  get channelCount() {
    return m2t.CHANNELS;
  }

  /** The page this unit is polled with. */
  get pollName() {
    return this.features.poll2 ? m2t.POLLS.poll2 : m2t.POLLS.poll;
  }

  /** What this unit's model and firmware make readable. */
  get readable() {
    return m2t.featuresOf(this.identity?.model ?? 'M2T', this.identity?.firmware ?? '');
  }

  get powerLevels() {
    return m2t.powerLevelsOf(this.identity?.model ?? 'M2T');
  }

  async readBack() {
    return (await this.poll(this.pollName))?.events ?? null;
  }

  /** A per-channel setting; `key` is a CHANNEL_COMMANDS key. Resolves the read-back page's events. */
  async setChannel(ch, key, value) {
    this.checkChannel(ch, m2t.CHANNELS);
    const name = m2t.CHANNEL_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    if (key === 'compat' && !this.readable.compatBits) throw new LecnetError(`this ${this.identity?.model ?? m2t.MODEL} does not report its compatibility mode`);
    return this.set(name, ch, encodeChannel(key, value), this.pollName);
  }

  /** A per-input setting; `key` is an INPUT_COMMANDS key, `input` 1 or 2. */
  async setInput(ch, input, key, value) {
    this.checkChannel(ch, m2t.CHANNELS);
    if (input !== 1 && input !== 2) throw new LecnetError(`input ${input} does not exist on an ${m2t.MODEL}`);
    const name = m2t.INPUT_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    const v = encodeInput(key, value);
    // input names take a space after the comma
    await this.send(key === 'name' ? `${name}(${ch}, ${input})=${formatValue(v)}` : buildSet(name, [ch, input], v));
    return this.readBack();
  }

  /** Mute or unmute both inputs of a channel in one command; the other channel's inputs keep their current state. */
  async setChannelMute(ch, muted) {
    this.checkChannel(ch, m2t.CHANNELS);
    if (!this.state.channels) await this.readBack();
    const values = this.state.channels.flatMap((c, i) => c.inputs.map((input) => (i === ch - 1 ? (muted ? 1 : 0) : input.mute ? 1 : 0)));
    return this.set(m2t.INPUT_COMMANDS.mute, '*,*', values, this.pollName);
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, m2t.DESC_BYTES);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    return this.set(m2t.FRAME_COMMANDS.description, null, value, this.pollName);
  }
}

function text(value) {
  const t = String(value ?? '').slice(0, m2t.NAME_BYTES);
  if (UNQUOTABLE.test(t)) throw new LecnetError('a name cannot contain quotes or backslashes');
  return t;
}

function encodeChannel(key, value) {
  switch (key) {
    case 'name':
      return text(value);
    case 'rfOn':
      return value ? 1 : 0;
    default:
      return Math.trunc(Number(value));
  }
}

function encodeInput(key, value) {
  switch (key) {
    case 'name':
      return text(value);
    case 'mute':
    case 'phaseInverted':
      return value ? 1 : 0;
    case 'trim':
      return Math.max(m2t.TRIM.min, Math.min(m2t.TRIM.max, Math.trunc(Number(value))));
    default:
      return Math.trunc(Number(value));
  }
}
