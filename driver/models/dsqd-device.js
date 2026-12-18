// A connected DSQD, on the shared LecnetDevice.
//
// Events (besides 'page', 'pollError', 'lost'):
//   'fast'  (fast[])        meters, link and battery; every page carries them
//   'rx'    (rx[])          receiver settings per channel
//   'tx'    (tx[])          transmitter settings per channel ({ live, staged })
//   'mf'    (mf)            the frame: description, network, panel lock
//   'ug'    (groups[])      user groups U..X
//   'tt'    (bool[])        test tone per channel

import { LecnetDevice } from '../lecnet/device.js';
import { LecnetError, UNQUOTABLE } from '../lecnet/reply.js';
import * as dsqd from './dsqd.js';

/** The poll rotation. Every page refreshes the meters; pollrx comes round most often. */
const ROTATION = Object.freeze(['pollrx', 'polltx', 'pollrx', 'pollmf']);

export const DSQD_DIALECT = Object.freeze({
  model: dsqd.MODEL,
  ids: dsqd.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: ['pollrx', 'polltx', 'pollmf', 'pollug'],

  parsePage(poll, hex, device) {
    const expected = dsqd.pageBytes(poll);
    if (hex.length / 2 < expected - (poll === 'pollmf' ? 2 : 0)) {
      throw new LecnetError(`${device.host} sent a ${poll} page of ${hex.length / 2} bytes; expected ${expected}`);
    }
    const page = dsqd.parsePage(poll, hex);
    const events = { fast: page.fast };
    if (page.body) events[poll.slice(4)] = page.body;
    if (poll === 'pollmf' && page.body?.groupCounter != null) {
      if (device.groupCounter != null && page.body.groupCounter !== device.groupCounter) device.groupsChanged = true;
      device.groupCounter = page.body.groupCounter;
    }
    return { events };
  },

  async probe(device) {
    device.features.testTones = (await device.client.page('polltt')) != null;
    if (device.features.testTones) await device.poll('polltt');
  },

  rotation(device, step) {
    if (device.groupsChanged) {
      device.groupsChanged = false;
      return 'pollug';
    }
    if (device.features.testTones && device.state.mf?.testTonesAvailable && (step + 1) % 8 === 0) return 'polltt';
    return ROTATION[step % ROTATION.length];
  },
});

export class DsqdDevice extends LecnetDevice {
  constructor(options = {}) {
    super({ ...options, dialect: DSQD_DIALECT });
    this.features = { testTones: false };
    this.groupCounter = null;
    this.groupsChanged = false;
  }

  get channelCount() {
    return dsqd.CHANNELS;
  }

  /** A per-channel setting. `key` is a CHANNEL_COMMANDS key. Resolves the read-back page body. */
  async setChannel(ch, key, value) {
    this.checkChannel(ch, dsqd.CHANNELS);
    const name = dsqd.CHANNEL_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    const poll = key.startsWith('tx') ? 'polltx' : key === 'testTone' ? 'polltt' : 'pollrx';
    const events = await this.set(name, ch, encode(key, value), poll);
    return events?.[poll.slice(4)];
  }

  /** A setting the unit takes only for all four channels at once; the others keep their current values. */
  async setArray(ch, key, value) {
    this.checkChannel(ch, dsqd.CHANNELS);
    const name = dsqd.ARRAY_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    const fromTx = key.startsWith('tx');
    const poll = fromTx ? 'polltx' : 'pollrx';
    if (!(fromTx ? this.state.tx : this.state.rx)) await this.poll(poll);
    const current = fromTx ? this.state.tx.map((t) => currentTx(t.staged, key)) : this.state.rx.map((r) => currentRx(r, key));
    current[ch - 1] = encode(key, value);
    const events = await this.set(name, '*', current, poll);
    return events?.[poll.slice(4)];
  }

  /**
   * The diversity mode of the pair that channel `ch` belongs to. The unit takes
   * one value per pair, for both pairs at once; the other pair keeps its mode.
   */
  async setDiversity(ch, mode) {
    this.checkChannel(ch, dsqd.CHANNELS);
    if (![dsqd.DIVERSITY_SWITCHED, dsqd.DIVERSITY_COMBINED, dsqd.DIVERSITY_FREQUENCY].includes(mode)) {
      throw new LecnetError(`diversity mode ${mode} does not exist on a DSQD`);
    }
    if (!this.state.rx && !(await this.poll('pollrx'))) throw new LecnetError('the DSQD did not answer pollrx; nothing was changed');
    const pairs = [this.state.rx[0].diversity, this.state.rx[2].diversity];
    pairs[Math.ceil(ch / 2) - 1] = mode;
    const events = await this.set('rxdivmode', '*', pairs, 'pollrx');
    return events?.rx;
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, dsqd.DESC_BYTES);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    const events = await this.set(dsqd.FRAME_COMMANDS.description, null, value, 'pollmf');
    return events?.mf;
  }
}

function encode(key, value) {
  switch (key) {
    case 'name':
    case 'txName': {
      const text = String(value ?? '').slice(0, dsqd.NAME_BYTES);
      if (UNQUOTABLE.test(text)) throw new LecnetError('a name cannot contain quotes or backslashes');
      return text;
    }
    case 'txBlock':
      return String(value ?? '');
    case 'mute':
    case 'powered':
    case 'phaseInverted':
    case 'testTone':
    case 'talkback':
      return value ? 1 : 0;
    default:
      return Math.trunc(Number(value));
  }
}

function currentRx(rx, key) {
  switch (key) {
    case 'audioLevel':
      return rx.audioLevel;
    case 'compat':
      return rx.compat;
    case 'groupTuning':
      return rx.groupTuning;
    case 'talkback':
      return rx.talkback ? 1 : 0;
    case 'talkbackOutput':
      return rx.talkbackOutput;
    default:
      throw new LecnetError(`no current value for ${key}`);
  }
}

function currentTx(tx, key) {
  if (key === 'txStepKhz') return tx.stepKhz;
  throw new LecnetError(`no current value for ${key}`);
}
