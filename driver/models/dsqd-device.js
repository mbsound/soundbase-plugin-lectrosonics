// A connected DSQD: identity, a poll loop that keeps a full picture of the
// unit, and writes that are always followed by a read-back from the unit.
//
// Events:
//   'fast'  (fast[])        meters, link and battery; every page carries them
//   'rx'    (rx[])          receiver settings per channel
//   'tx'    (tx[])          transmitter settings per channel ({ live, staged })
//   'mf'    (mf)            the frame: description, network, panel lock
//   'ug'    (groups[])      user groups U..X
//   'tt'    (bool[])        test tone per channel
//   'lost'  (Error)         the connection is gone; the device is finished

import { EventEmitter } from 'node:events';
import { LecnetClient, DEFAULT_PORT } from '../lecnet/client.js';
import { LecnetError, buildSet, UNQUOTABLE } from '../lecnet/reply.js';
import * as dsqd from './dsqd.js';

const DEFAULT_POLL_GAP_MS = 40;
/** The poll rotation. Every page refreshes the meters; pollrx comes round most often. */
const ROTATION = Object.freeze(['pollrx', 'polltx', 'pollrx', 'pollmf']);

export class DsqdDevice extends EventEmitter {
  constructor({ host, port = DEFAULT_PORT, pollGapMs = DEFAULT_POLL_GAP_MS, client = {} } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.pollGapMs = pollGapMs;
    this.clientOptions = client;
    this.client = null;
    this.identity = null;
    this.state = { fast: null, rx: null, tx: null, mf: null, ug: null, tt: null };
    this.features = { testTones: false };
    this.running = false;
    this.step = 0;
    this.groupCounter = null;
    this.loopTimer = null;
    this.closed = false;
  }

  get channelCount() {
    return dsqd.CHANNELS;
  }

  /** Connect, identify, read everything once, then start polling. */
  async open() {
    try {
      return await this.start();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async start() {
    this.client = new LecnetClient({ host: this.host, port: this.port, ...this.clientOptions });
    this.client.on('lost', (err) => this.lose(err));
    await this.client.connect();
    const id = await this.client.query('id');
    if (!dsqd.IDS.includes(id.toUpperCase())) {
      throw new LecnetError(`${this.host} is a ${id || 'device that did not say what it is'}, not a DSQD`);
    }
    const ask = (name) => this.client.query(name).catch(() => '');
    this.identity = {
      model: id,
      serial: await ask('serial'),
      firmware: await ask('version'),
      hardware: await ask('hversion'),
    };
    await this.readAll();
    this.features.testTones = (await this.client.page('polltt')) != null;
    if (this.features.testTones) await this.poll('polltt');
    this.running = true;
    this.schedule();
    return this.identity;
  }

  /** One page of every kind: a full picture of the unit. */
  async readAll() {
    for (const poll of ['pollrx', 'polltx', 'pollmf', 'pollug']) await this.poll(poll);
  }

  /** Send one poll and publish what it carries. Resolves the parsed page, or null if unsupported. */
  async poll(poll) {
    const hex = await this.client.page(poll);
    if (hex == null) return null;
    const expected = dsqd.pageBytes(poll);
    if (hex.length / 2 < expected - (poll === 'pollmf' ? 2 : 0)) {
      throw new LecnetError(`${this.host} sent a ${poll} page of ${hex.length / 2} bytes; expected ${expected}`);
    }
    const page = dsqd.parsePage(poll, hex);
    this.state.fast = page.fast;
    this.emit('fast', page.fast);
    if (page.body) {
      const key = poll.slice(4); // rx, tx, mf, ug, tt
      this.state[key] = page.body;
      this.emit(key, page.body);
      if (poll === 'pollmf' && page.body.groupCounter != null) {
        if (this.groupCounter != null && page.body.groupCounter !== this.groupCounter) this.groupsChanged = true;
        this.groupCounter = page.body.groupCounter;
      }
    }
    return page;
  }

  schedule() {
    if (!this.running || this.closed) return;
    this.loopTimer = setTimeout(() => this.tick(), this.pollGapMs);
  }

  async tick() {
    if (!this.running || this.closed) return;
    let poll = ROTATION[this.step % ROTATION.length];
    this.step += 1;
    if (this.groupsChanged) {
      this.groupsChanged = false;
      poll = 'pollug';
    } else if (this.features.testTones && this.state.mf?.testTonesAvailable && this.step % 8 === 0) {
      poll = 'polltt';
    }
    try {
      await this.poll(poll);
    } catch (err) {
      if (this.closed) return;
      this.emit('pollError', err);
    }
    this.schedule();
  }

  lose(err) {
    if (this.closed) return;
    this.running = false;
    clearTimeout(this.loopTimer);
    this.closed = true;
    this.emit('lost', err);
  }

  close() {
    this.running = false;
    this.closed = true;
    clearTimeout(this.loopTimer);
    this.client?.close();
  }

  // ---------------------------------------------------------------------------
  // Writes. Each one is followed by a fresh page, so the caller gets what the
  // unit actually holds, which is what gets reported.
  // ---------------------------------------------------------------------------

  checkChannel(ch) {
    if (!Number.isInteger(ch) || ch < 1 || ch > dsqd.CHANNELS) throw new LecnetError(`channel ${ch} does not exist on a DSQD`);
  }

  async send(line) {
    const ok = await this.client.command(line);
    if (!ok) throw new LecnetError(`the DSQD refused "${line}"`, { command: line });
  }

  /** A per-channel receiver setting. `key` is a CHANNEL_COMMANDS key. Resolves the read-back rx[]. */
  async setChannel(ch, key, value) {
    this.checkChannel(ch);
    const name = dsqd.CHANNEL_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    await this.send(buildSet(name, ch, encode(key, value)));
    const page = await this.poll(key.startsWith('tx') ? 'polltx' : key === 'testTone' ? 'polltt' : 'pollrx');
    return page?.body;
  }

  /**
   * A setting the unit takes only for all four channels at once. The other
   * channels are sent their current values, read from the latest page.
   */
  async setArray(ch, key, value) {
    this.checkChannel(ch);
    const name = dsqd.ARRAY_COMMANDS[key];
    if (!name) throw new LecnetError(`unknown setting ${key}`);
    const fromTx = key.startsWith('tx');
    if (!(fromTx ? this.state.tx : this.state.rx)) await this.poll(fromTx ? 'polltx' : 'pollrx');
    const current = fromTx ? this.state.tx.map((t) => currentTx(t.staged, key)) : this.state.rx.map((r) => currentRx(r, key));
    current[ch - 1] = encode(key, value);
    await this.send(buildSet(name, '*', current));
    const page = await this.poll(fromTx ? 'polltx' : 'pollrx');
    return page?.body;
  }

  async setDescription(text) {
    const value = String(text ?? '').slice(0, dsqd.DESC_BYTES);
    if (UNQUOTABLE.test(value)) throw new LecnetError('the description cannot contain quotes or backslashes');
    await this.send(buildSet(dsqd.FRAME_COMMANDS.description, null, value));
    const page = await this.poll('pollmf');
    return page?.body;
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
    default:
      throw new LecnetError(`no current value for ${key}`);
  }
}

function currentTx(tx, key) {
  if (key === 'txStepKhz') return tx.stepKhz;
  throw new LecnetError(`no current value for ${key}`);
}
