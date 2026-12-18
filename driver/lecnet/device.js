// LecnetDevice: one connected Lectrosonics unit, whatever the model.
//
// The wire is the same for every model; what differs is the model's dialect:
// which ids it answers to, which poll pages it has, how each page is laid out,
// and which page to poll next. A dialect object supplies those, and this class
// does the rest: connect, identify, read every page once, poll in rotation,
// and write with a read-back.
//
// Events:
//   'page'      (poll, parsed)    every page read, after the keyed events below
//   <key>       (value)           for each entry of parsed.events, e.g. 'rx', 'fast'
//   'pollError' (Error, n)        a poll that failed without losing the connection; n = failures in a row
//   'lost'      (Error)           the connection is gone; the device is finished
//
// A dialect is:
//   {
//     model:        'DSQD'                      display name in messages
//     ids:          ['DSQD', 'DSQD/AES3']       `id ?` replies this dialect drives (upper case)
//     identity:     ['serial', 'version', ...]  extra queries read once at connect (optional)
//     initialPolls: ['pollrx', ...]             read once, in order, before polling starts
//     rotation(device, step) -> poll name       the next poll; may consult device.state
//     parsePage(poll, hex, device) -> { events: { key: value, ... } }   throws on a bad page
//     probe?(device)                            async feature detection after the initial read
//     pollGapMs?                                pause between polls (default 40)
//   }

import { EventEmitter } from 'node:events';
import { LecnetClient, DEFAULT_PORT } from './client.js';
import { LecnetError, buildSet } from './reply.js';

const DEFAULT_POLL_GAP_MS = 40;
const DEFAULT_IDENTITY = Object.freeze(['serial', 'version', 'hversion']);
/** 'a DSQD', 'an IFBT2', 'an M2T', 'an OctoPack2'. */
export const withArticle = (name) => `${/^[aeiou]/i.test(name) || /^[FHLMNRSX][A-Z0-9]/.test(name) ? 'an' : 'a'} ${name}`;

export class LecnetDevice extends EventEmitter {
  constructor({ host, port = DEFAULT_PORT, dialect, pollGapMs, client = {} } = {}) {
    super();
    if (!dialect) throw new Error('a LecnetDevice needs a dialect');
    this.host = host;
    this.port = port;
    this.dialect = dialect;
    this.pollGapMs = pollGapMs ?? dialect.pollGapMs ?? DEFAULT_POLL_GAP_MS;
    this.clientOptions = client;
    this.client = null;
    this.identity = null;
    this.state = {};
    this.features = {};
    this.running = false;
    this.step = 0;
    this.loopTimer = null;
    this.closed = false;
  }

  /** Connect, identify, read every page once, then start polling. Resolves the identity. */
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
    const id = (await this.client.query('id')).trim();
    if (!this.dialect.ids.includes(id.toUpperCase())) {
      throw new LecnetError(`${this.host} is ${id ? withArticle(id) : 'a device that did not say what it is'}, not ${withArticle(this.dialect.model)}`);
    }
    this.identity = { model: id };
    for (const q of this.dialect.identity ?? DEFAULT_IDENTITY) {
      this.identity[q === 'version' ? 'firmware' : q === 'hversion' ? 'hardware' : q] = (await this.client.query(q).catch(() => '')).trim();
    }
    for (const poll of this.dialect.initialPolls) await this.poll(poll);
    if (this.dialect.probe) await this.dialect.probe(this);
    this.running = true;
    this.schedule();
    return this.identity;
  }

  /** Send one poll and publish what it carries. Resolves the parsed page, or null when the unit answers ERROR. */
  async poll(poll) {
    const hex = await this.client.page(poll);
    if (hex == null) return null;
    const parsed = this.dialect.parsePage(poll, hex, this);
    for (const [key, value] of Object.entries(parsed.events ?? {})) {
      this.state[key] = value;
      this.emit(key, value);
    }
    this.emit('page', poll, parsed);
    return parsed;
  }

  schedule() {
    if (!this.running || this.closed) return;
    this.loopTimer = setTimeout(() => this.tick(), this.pollGapMs);
  }

  async tick() {
    if (!this.running || this.closed) return;
    try {
      const poll = this.dialect.rotation(this, this.step);
      this.step += 1;
      if (poll) await this.poll(poll);
      this.pollFailures = 0;
    } catch (err) {
      if (this.closed) return;
      this.pollFailures = (this.pollFailures ?? 0) + 1;
      this.emit('pollError', err, this.pollFailures);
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

  // --- writes -----------------------------------------------------------------

  /** Send a set or action line; a refusal throws with the line. */
  /**
   * An IR transfer: send `line`, then ask `irok?` until the unit is done
   * (255 = still busy, 0 = failed, anything else = done). Polling pauses
   * meanwhile. Resolves true when the transfer worked.
   */
  async irTransfer(line, { timeoutMs = 15_000, gapMs = 200 } = {}) {
    return this.whilePaused(async () => {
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
    });
  }

  /** Run `fn` with polling stopped, then start it again. */
  async whilePaused(fn) {
    const wasRunning = this.running;
    this.running = false;
    clearTimeout(this.loopTimer);
    try {
      return await fn();
    } finally {
      if (wasRunning && !this.closed) {
        this.running = true;
        this.schedule();
      }
    }
  }

  async send(line) {
    const ok = await this.client.command(line);
    if (!ok) throw new LecnetError(`the ${this.dialect.model} refused "${line}"`, { command: line });
  }

  /** `name(index)=value`, then the page that holds it. Resolves that page's events. */
  async set(name, index, value, readBack) {
    await this.send(buildSet(name, index, value));
    if (!readBack) return null;
    return (await this.poll(readBack))?.events ?? null;
  }

  checkChannel(ch, count) {
    if (!Number.isInteger(ch) || ch < 1 || ch > count) throw new LecnetError(`channel ${ch} does not exist on ${withArticle(this.dialect.model)}`);
  }
}
