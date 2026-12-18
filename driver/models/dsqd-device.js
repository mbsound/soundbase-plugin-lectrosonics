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

/** -1, 0, 1 comparing dotted versions such as 2.1.04. */
export function compareVersions(a, b) {
  const pa = String(a ?? '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b ?? '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The poll rotation. Every page refreshes the meters; pollrx comes round most often. */
const ROTATION = Object.freeze(['pollrx', 'polltx', 'pollrx', 'pollmf']);

export const DSQD_DIALECT = Object.freeze({
  model: dsqd.MODEL,
  ids: dsqd.IDS,
  identity: ['serial', 'version', 'hversion'],
  initialPolls: ['pollrx', 'polltx', 'pollmf', 'pollug'],

  parsePage(poll, hex, device) {
    if (poll.startsWith('pollsd(')) {
      // a scan page: the fast block, then one level byte per point
      const [offset, width] = poll.slice(7, -1).split(',').map(Number);
      const fastBytes = dsqd.FAST_BYTES * dsqd.CHANNELS;
      if (hex.length / 2 < fastBytes + width) throw new LecnetError(`${device.host} sent a scan page of ${hex.length / 2} bytes; expected ${fastBytes + width}`);
      const page = dsqd.parsePage('pollrx', hex.slice(0, fastBytes * 2));
      return { events: { fast: page.fast, scanPage: { offset, levels: [...Buffer.from(hex.slice(fastBytes * 2, (fastBytes + width) * 2), 'hex')] } } };
    }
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
    device.features.locale = (await device.client.query('locale').catch(() => 'NA')).trim().slice(0, 2).toUpperCase() || 'NA';
    const fw = device.identity.firmware;
    const first = device.identity.hardware === 'DSQD-0';
    device.features.alertMaxHours = compareVersions(fw, first ? '1.2.02' : '2.1.04') >= 0 ? 100 : 10;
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

  // --- infrared transfers ------------------------------------------------------

  /**
   * Run an IR transfer and wait for its outcome. The unit answers `irok?` with
   * 255 while the transfer is under way, 0 when it failed, and anything else
   * when it succeeded. Polling pauses meanwhile.
   */
  async irTransfer(line, { timeoutMs = 15_000, gapMs = 200 } = {}) {
    const wasRunning = this.running;
    this.running = false;
    clearTimeout(this.loopTimer);
    try {
      await this.send(line);
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const reply = await this.client.ask('irok?');
        if (/ERROR/i.test(reply)) return true;
        const code = Number(String(reply).trim().split(/\s+/)[1]);
        if (code !== 255) return code !== 0;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, gapMs));
      }
    } finally {
      if (wasRunning && !this.closed) {
        this.running = true;
        this.schedule();
      }
    }
  }

  async irChannel(ch, action) {
    this.checkChannel(ch, dsqd.CHANNELS);
    const build = dsqd.IR_ACTIONS[action];
    if (!build) throw new LecnetError(`unknown IR action ${action}`);
    const ok = await this.irTransfer(build(ch));
    if (action === 'Get all') {
      await this.poll('pollrx');
      await this.poll('polltx');
    }
    return ok;
  }

  // --- the frame ------------------------------------------------------------------

  /** A frame setting `name=value`; resolves the read-back frame page. */
  async setFrame(name, value) {
    const events = await this.set(name, null, value, 'pollmf');
    return events?.mf;
  }

  /** Change the key type. The unit drops its key; transmitters need the new one. */
  async setKeyPolicy(type) {
    if (!(type >= 0 && type < dsqd.KEY_TYPES.length)) throw new LecnetError(`key type ${type} does not exist`);
    return this.setFrame('kpolicy', type);
  }

  async createKey() {
    await this.send('createkey');
    return (await this.poll('pollmf'))?.events?.mf;
  }

  /** Battery timer alert for channel `ch`, minutes, or null for off. */
  async setBatteryAlert(ch, minutes) {
    this.checkChannel(ch, dsqd.CHANNELS);
    const max = this.features.alertMaxHours ?? 10;
    const wire = minutes == null ? dsqd.alertOffValue(max) : dsqd.alertToWire(Math.min(Math.max(1, Math.round(minutes)), dsqd.alertOffValue(max)));
    const events = await this.set('txbalert', ch, wire, 'polltx');
    return events?.tx;
  }

  async resetBatteryTimer(ch) {
    this.checkChannel(ch, dsqd.CHANNELS);
    await this.send(`txbtime(${ch})=0`);
    return (await this.poll('pollrx'))?.events;
  }

  /** Rewrite user group `g` (1-4): its name and its frequencies, kHz. Resolves the read-back groups. */
  async setUserGroup(g, { name, frequencies }) {
    if (!(g >= 1 && g <= dsqd.UG_GROUPS)) throw new LecnetError(`group ${g} does not exist`);
    if (name != null) {
      const text = String(name).slice(0, dsqd.UG_NAME_MAX);
      if (UNQUOTABLE.test(text)) throw new LecnetError('a group name cannot contain quotes or backslashes');
      await this.send(`usrgrpname(${g})="${text}"`);
    }
    if (frequencies) await this.send(`usrgrpfreq(${g})=$${dsqd.groupWire(frequencies)}`);
    return (await this.poll('pollug'))?.events?.ug;
  }

  // --- scan ----------------------------------------------------------------------

  /** Start scanning; all four receivers stop receiving until it is stopped. `clear` drops the stored scan first. */
  async startScan({ clear = true } = {}) {
    if (clear) await this.send('scaninit');
    await this.send('scan=1');
  }

  async stopScan() {
    await this.send('scan=0');
  }

  /** The stored scan, every point: raw level bytes, read page by page. */
  async readScan() {
    const levels = new Array(dsqd.SCAN.points).fill(0);
    for (const { offset, width } of dsqd.scanPages()) {
      const parsed = await this.poll(`pollsd(${offset},${width})`);
      if (!parsed) throw new LecnetError(`the ${this.dialect.model} did not return its scan`);
      parsed.events.scanPage.levels.forEach((b, i) => (levels[offset + i] = b));
    }
    return levels;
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
