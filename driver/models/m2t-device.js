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
import * as flex from './flexlist.js';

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

  /** A beltpack setting for channel `ch`; `key` is a BELTPACK_COMMANDS key. The beltpack gets it with the next IR "Send all". */
  async setBeltpack(ch, key, value) {
    this.checkChannel(ch, m2t.CHANNELS);
    const name = m2t.BELTPACK_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown beltpack setting ${key}`);
    const r = this.readable;
    if (r.x && ['volumeLock', 'taperLinear', 'masterVolume', 'earpieceMono'].includes(key)) {
      throw new LecnetError(`an ${this.identity?.model ?? 'M2T-X'} has no beltpack ${key} setting`);
    }
    if (key === 'masterVolume' && !r.masterVolume) throw new LecnetError('this firmware has no beltpack master volume');
    return this.set(name, ch, encodeBeltpack(key, value), this.pollName);
  }

  /** A beltpack mix volume, `side` 1 or 2, 0-100. */
  async setMixVolume(ch, side, value) {
    this.checkChannel(ch, m2t.CHANNELS);
    if (side !== 1 && side !== 2) throw new LecnetError(`mix volume ${side} does not exist`);
    const v = Math.max(m2t.PERCENT.min, Math.min(m2t.PERCENT.max, Math.round(Number(value))));
    await this.send(buildSet(m2t.MIX_VOLUME_COMMAND, [ch, side], v));
    return this.readBack();
  }

  /** An IR transfer with channel `ch`'s beltpack; `action` is an IR_ACTIONS key. Resolves true when it worked. */
  async irChannel(ch, action) {
    this.checkChannel(ch, m2t.CHANNELS);
    const code = m2t.IR_ACTIONS[action];
    if (code == null) throw new LecnetError(`unknown IR action ${action}`);
    if (action === 'Send key' && !this.readable.keyPolicy) throw new LecnetError('this firmware has no encryption keys');
    const ok = await this.irTransfer(code === 'irsendkey' ? 'irsendkey' : `rxir(${ch})=${code}`);
    await this.readBack();
    return ok;
  }

  /** A front-panel or key setting `name=value`; resolves the read-back page's events. */
  async setFrame(name, value) {
    return this.set(name, null, value, this.pollName);
  }

  async setKeyPolicy(type) {
    if (!this.readable.keyPolicy) throw new LecnetError('this firmware has no encryption keys');
    if (!(type >= 0 && type < m2t.KEY_POLICY.length)) throw new LecnetError(`key type ${type} does not exist`);
    return this.setFrame(m2t.FRAME_COMMANDS.keyPolicy, type);
  }

  async createKey() {
    if (!this.readable.keyPolicy) throw new LecnetError('this firmware has no encryption keys');
    await this.send('createkey');
    return this.readBack();
  }

  /**
   * The last scan a receiver sent this unit by IR: `{ counter, levels }` (raw
   * bytes, one per point of `irScan`), or null when none has arrived. Read
   * again only when the page's scan counter changes.
   */
  async readIrScan() {
    const counter = this.state.frame?.scanCounter;
    if (counter == null || counter === 255) return null;
    if (this.irScanCache?.counter === counter) return this.irScanCache;
    const geo = this.irScan;
    const levels = new Array(geo.points).fill(0);
    for (let offset = 0; offset < geo.points; offset += m2t.IR_SCAN_PAGE) {
      const count = Math.min(m2t.IR_SCAN_PAGE, geo.points - offset);
      const hex = await this.client.page(`${geo.command}(${offset},${count})`);
      if (hex == null || hex.length / 2 < count) throw new LecnetError(`the ${this.dialect.model} did not return its scan`);
      [...Buffer.from(hex.slice(0, count * 2), 'hex')].forEach((b, i) => (levels[offset + i] = b));
    }
    this.irScanCache = { counter, levels };
    return this.irScanCache;
  }

  /** Where a received scan's points lie: the transmitter's block, 100 kHz apart. */
  get irScan() {
    return m2t.irScanOf(this.features.band, this.identity?.firmware ?? '');
  }

  /**
   * Send a FlexList to the beltpack held at the IR port, replacing the list it
   * holds. Polling stops meanwhile. Resolves true when every entry went;
   * rejects when the unit has no tunnel (firmware before FlexLists).
   */
  async sendFlexList(entries) {
    const list = entries.slice(0, flex.LIMIT);
    for (const e of list) {
      if (!flex.isComplete(e)) throw new LecnetError('every FlexList entry needs a name and a frequency');
      if (UNQUOTABLE.test(e.name)) throw new LecnetError('a FlexList name cannot contain quotes or backslashes');
    }
    return this.whilePaused(async () => {
      try {
        await this.send(`tunnel=${flex.TUNNEL_NETWORK}`);
      } catch (err) {
        throw new LecnetError(`this ${this.identity?.model ?? m2t.MODEL} cannot send FlexLists (it refused the IR tunnel); FlexLists need firmware 4.0.03 or later`);
      }
      let ok = true;
      try {
        // the clear is tried twice: the first command through a new tunnel can be lost
        await this.send('flexclear').catch(() => this.send('flexclear'));
        for (let i = 0; i < list.length && ok; i++) {
          for (const line of flex.entryLines(list[i], i + 1)) {
            await this.send(line);
          }
        }
      } catch {
        ok = false;
      } finally {
        await this.send('tunnel=0').catch(() => {});
      }
      return ok;
    });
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

function encodeBeltpack(key, value) {
  switch (key) {
    case 'name':
      return text(value);
    case 'useTxName':
    case 'panelLock':
    case 'volumeLock':
    case 'taperLinear':
    case 'batteryAlert':
    case 'earpieceMono':
      return value ? 1 : 0;
    case 'width':
    case 'masterVolume':
      return Math.max(m2t.PERCENT.min, Math.min(m2t.PERCENT.max, Math.round(Number(value))));
    case 'balance':
      return Math.max(m2t.BALANCE.min, Math.min(m2t.BALANCE.max, Math.round(Number(value))));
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
