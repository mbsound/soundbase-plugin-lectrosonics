// A connected DR frame, on the shared LecnetDevice.
//
// The rx and tx pages each cover three slots; the device keeps one six-slot
// list per kind and emits the whole list whenever either half arrives.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'fast'      (fast[6])      meters, link and battery; every page carries them
//   'rx'        (rx[6])        receiver module settings per slot
//   'tx'        (tx[6])        what each linked transmitter reports
//   'txStaged'  (tx[6])        the frame's staged transmitter settings
//   'mf'        (mf)           the frame: slots present and powered, frame attenuators, network
//   'description' (text)       the unit description, read at connect and after a change

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE } from '../lecnet/reply.js';
import * as dr from './dr.js';

/** Receiver pages come round most often; the frame page next; the transmitter pages after. */
const ROTATION = Object.freeze([
  'pollrx1', 'pollrx2', 'pollmf',
  'pollrx1', 'pollrx2', 'polltx1',
  'pollrx1', 'pollrx2', 'pollmf',
  'pollrx1', 'pollrx2', 'polltx2',
]);
/** The staged transmitter pages change only when settings are edited on the frame: read them now and then. */
const STAGED_EVERY = 48;

const DETECT_TRIES = 50;
const DETECT_GAP_MS = 200;

const EVENT_OF = Object.freeze({
  pollrx1: 'rx',
  pollrx2: 'rx',
  polltx1: 'tx',
  polltx2: 'tx',
  polltxset1: 'txStaged',
  polltxset2: 'txStaged',
  pollmf: 'mf',
});

/** Put three slots' records into the six-slot list, keeping the other half. */
function merge(prior, records, first) {
  const list = prior ? [...prior] : Array.from({ length: dr.CHANNELS }, () => null);
  records.forEach((rec, k) => (list[first - 1 + k] = rec));
  return list;
}

export const DR_DIALECT = Object.freeze({
  model: dr.MODEL,
  ids: dr.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: ['pollrx1', 'pollrx2', 'polltx1', 'polltx2', 'polltxset1', 'polltxset2', 'pollmf'],

  parsePage(poll, hex, device) {
    const expected = dr.pageBytes(poll);
    const slack = poll === 'pollmf' ? dr.MF_PADDING_BYTES : 0;
    if (!(poll in dr.BODY_BYTES) || hex.length / 2 < expected - slack) {
      throw new LecnetError(`${device.host} sent a ${poll} page of ${hex.length / 2} bytes; expected ${expected}`);
    }
    const page = dr.parsePage(poll, hex);
    const events = { fast: page.fast };
    const key = EVENT_OF[poll];
    if (page.body) events[key] = key === 'mf' ? page.body : merge(device.state[key], page.body, page.first);
    return { events };
  },

  /** The description is not on any page: read it once the pages are in. */
  async probe(device) {
    await device.description().catch(() => {
      device.state.description = '';
    });
  },

  rotation(device, step) {
    if ((step + 1) % STAGED_EVERY === 0) return dr.POLLS.txStaged[((step + 1) / STAGED_EVERY) % 2];
    return ROTATION[step % ROTATION.length];
  },
});

export class DrDevice extends LecnetDevice {
  constructor(options = {}) {
    super({ ...options, dialect: DR_DIALECT });
    this.detectGapMs = options.detectGapMs ?? DETECT_GAP_MS;
    this.awaitingDetection = false;
  }

  get channelCount() {
    return dr.CHANNELS;
  }

  async start() {
    this.awaitingDetection = true;
    return super.start();
  }

  /** The first poll after identifying waits until the frame has found its modules. */
  async poll(poll) {
    if (this.awaitingDetection) {
      this.awaitingDetection = false;
      await this.waitForDetection();
    }
    return super.poll(poll);
  }

  /** `detect ?` until it answers 0. A frame that refuses the query is taken as ready. */
  async waitForDetection() {
    for (let i = 0; i < DETECT_TRIES; i++) {
      let reply;
      try {
        reply = (await this.client.query(dr.DETECT_QUERY)).trim();
      } catch (err) {
        if (err instanceof LecnetError && err.reply != null) return;
        throw err;
      }
      if (reply === '0') return;
      await new Promise((resolve) => setTimeout(resolve, this.detectGapMs));
    }
    throw new LecnetError(`the ${dr.MODEL} at ${this.host} is still detecting its modules`);
  }

  /** The current receiver record for a slot, reading its page if it has not been read yet. */
  async rxOf(ch) {
    this.checkChannel(ch, dr.CHANNELS);
    if (!this.state.rx?.[ch - 1]) await this.poll(dr.rxPollFor(ch));
    const rx = this.state.rx?.[ch - 1];
    if (!rx) throw this.unread(dr.rxPollFor(ch));
    return rx;
  }

  async mfNow() {
    if (!this.state.mf) await this.poll(dr.POLLS.mf);
    if (!this.state.mf) throw this.unread(dr.POLLS.mf);
    return this.state.mf;
  }

  /** The error for a page the frame would not give: nothing is written on a guess. */
  unread(poll) {
    return new LecnetError(`the ${dr.MODEL} at ${this.host} did not answer ${poll}; nothing was changed`);
  }

  /** Read a page now; a frame that refuses it is an error, not a stale answer. */
  async fresh(poll, key) {
    const value = (await this.poll(poll))?.events?.[key];
    if (!value) throw this.unread(poll);
    return value;
  }

  /** Refuse a write to a slot with no module in it. */
  async checkPresent(ch) {
    this.checkChannel(ch, dr.CHANNELS);
    const mf = await this.mfNow();
    if (!mf.present[ch - 1]) throw new LecnetError(`slot ${ch} of the ${dr.MODEL} has no receiver module`);
  }

  async readRx(ch) {
    return (await this.poll(dr.rxPollFor(ch)))?.events?.rx ?? this.state.rx;
  }

  /** Tune a slot. `khz` must already be on the block's grid and inside it. */
  async setFrequency(ch, khz) {
    await this.checkPresent(ch);
    const rx = await this.rxOf(ch);
    const range = dr.blockRange(rx.block);
    if (!range) throw new LecnetError(`slot ${ch} reports block ${rx.block}, which this plugin cannot tune`);
    if (khz < range.minKhz || khz > range.maxKhz || (khz - range.minKhz) % dr.STEP_KHZ !== 0) {
      throw new LecnetError(`${khz} kHz is not a channel of block ${rx.block}`);
    }
    await this.send(`${dr.CHANNEL_COMMANDS.index}(${ch})=${dr.khzToIndex(rx.block, khz)}`);
    return this.readRx(ch);
  }

  async setMute(ch, on) {
    await this.checkPresent(ch);
    await this.set(dr.CHANNEL_COMMANDS.mute, ch, on ? 1 : 0);
    return this.readRx(ch);
  }

  async setName(ch, text) {
    await this.checkPresent(ch);
    const value = String(text ?? '').slice(0, dr.NAME_BYTES);
    if (UNQUOTABLE.test(value)) throw new LecnetError('a name cannot contain quotes or backslashes');
    await this.set(dr.CHANNEL_COMMANDS.name, ch, value);
    return this.readRx(ch);
  }

  /** Module power. Resolves the frame page, which carries it. */
  async setPowered(ch, on) {
    await this.checkPresent(ch);
    return this.set(dr.CHANNEL_COMMANDS.powered, ch, on ? 1 : 0, dr.POLLS.mf).then((e) => e?.mf ?? this.state.mf);
  }

  /**
   * Main output level, dBu (clamped to -35..+8). The frame attenuator and the
   * module attenuator are both set, per slot. Resolves { rx, mf } as read back.
   */
  async setMainLevel(ch, level) {
    await this.checkPresent(ch);
    const mf = await this.mfNow();
    const pair = Math.floor((ch - 1) / 2);
    if (mf.outputTypes[pair] === 1) throw new LecnetError(`outputs ${pair * 2 + 1}/${pair * 2 + 2} are AES digital; their level is fixed`);
    const l = Math.max(dr.MAIN_LEVEL.min, Math.min(dr.MAIN_LEVEL.max, Math.round(level)));
    const { frame, module } = dr.levelToAttn(dr.MAIN_LEVEL, l);
    await this.send(`${dr.CHANNEL_COMMANDS.mainFrameAttn}(${ch})=${frame}`);
    await this.send(`${dr.CHANNEL_COMMANDS.mainModuleAttn}(${ch})=${module}`);
    const newMf = (await this.poll(dr.POLLS.mf))?.events?.mf ?? this.state.mf;
    return { mf: newMf, rx: await this.readRx(ch) };
  }

  /**
   * Monitor level, dBFS (clamped to -43..0). The unit takes both monitor
   * attenuators only for all six slots at once; the other slots are sent the
   * values they hold now, read fresh. If any of those cannot be read, nothing
   * is sent. Resolves { rx, mf } as read back.
   */
  async setMonitorLevel(ch, level) {
    await this.checkPresent(ch);
    const l = Math.max(dr.MONITOR_LEVEL.min, Math.min(dr.MONITOR_LEVEL.max, Math.round(level)));
    const { frame, module } = dr.levelToAttn(dr.MONITOR_LEVEL, l);
    const mf = await this.fresh(dr.POLLS.mf, 'mf');
    let rx;
    for (const p of dr.POLLS.rx) rx = await this.fresh(p, 'rx');
    if (rx.some((r) => !r)) throw this.unread(dr.POLLS.rx.join(' / '));
    const frames = [...mf.monitorAttn];
    const modules = rx.map((r) => r.attnB);
    frames[ch - 1] = frame;
    modules[ch - 1] = module;
    await this.set(dr.ARRAY_COMMANDS.monitorFrameAttn, '*', frames);
    await this.set(dr.ARRAY_COMMANDS.monitorModuleAttn, '*', modules);
    const newMf = (await this.poll(dr.POLLS.mf))?.events?.mf ?? this.state.mf;
    return { mf: newMf, rx: await this.readRx(ch) };
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, dr.DESC_BYTES);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    await this.set(dr.FRAME_COMMANDS.description, null, value);
    return this.description();
  }

  /** The description, as the unit holds it (it is not on any page). */
  async description() {
    this.state.description = (await this.client.query(dr.FRAME_COMMANDS.description)).trim();
    this.emit('description', this.state.description);
    return this.state.description;
  }
}
