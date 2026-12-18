// One TCP control connection to a Lectrosonics unit.
//
// The unit answers every command with exactly one line and never speaks
// unprompted, so the client keeps one request in flight at a time: write
// `command\r`, wait for the next `\n`-terminated line. A reply that arrives
// after its request timed out would answer the wrong question, so after a
// timeout the client waits out a short quiet gap and drops whatever turns up
// in it before sending anything else.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { LecnetError, isOk, okValue, pageBody, unquote, parseList } from './reply.js';

export const DEFAULT_PORT = 4080;
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const RESYNC_GAP_MS = 250;
const MAX_CONSECUTIVE_FAILURES = 5;
const MAX_LINE = 64 * 1024;
/** Ctrl-X: clears whatever partial command the unit is holding. Sent once on connect. */
export const CANCEL = Buffer.from([0x18]);

export class LecnetClient extends EventEmitter {
  constructor({ host, port = DEFAULT_PORT, timeoutMs = DEFAULT_TIMEOUT_MS, connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS, sendGapMs = 0 } = {}) {
    super();
    if (!host) throw new Error('a Lectrosonics unit needs an IP address');
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.sendGapMs = sendGapMs;
    this.socket = null;
    this.buffer = '';
    this.queue = [];
    this.inFlight = null;
    this.failures = 0;
    this.quietUntil = 0;
    this.closed = false;
    this.traffic = null; // optional (dir, line) => void, for the CLI and logs
  }

  get connected() {
    return !!this.socket && !this.closed;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      socket.once('close', () => {
        clearTimeout(timer);
        if (!this.socket) reject(new LecnetError(this.closed ? 'connection closed' : `cannot reach ${this.host}:${this.port}`));
      });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new LecnetError(`no answer from ${this.host}:${this.port} within ${this.connectTimeoutMs} ms`));
      }, this.connectTimeoutMs);
      this.connecting = socket;
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 10_000);
        this.socket = socket;
        resolve();
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        reject(new LecnetError(`cannot reach ${this.host}:${this.port}: ${err.code ?? err.message}`));
      });
    });
    if (this.closed) {
      // closed while the connection was being made: do not hold the unit's one control connection
      this.socket.destroy();
      throw new LecnetError('connection closed');
    }
    this.socket.setEncoding('utf8');
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (err) => this.fail(new LecnetError(`connection to ${this.host} failed: ${err.code ?? err.message}`)));
    this.socket.on('close', () => this.fail(new LecnetError(`${this.host} closed the connection`)));
    this.socket.write(CANCEL);
    this.quietUntil = Date.now() + RESYNC_GAP_MS;
  }

  onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) this.buffer = this.buffer.slice(-MAX_LINE);
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r+$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      this.onLine(line);
    }
  }

  onLine(line) {
    if (line.trim() === '') return; // a blank line answers nothing
    const req = this.inFlight;
    // Only a line that arrives after its request went out answers it. The quiet
    // gap delays sending; it must not also drop the reply to a request it let through.
    if (!req || req.writtenAt == null) {
      this.traffic?.('drop', line);
      return; // nothing asked for it: a late answer to a request that already timed out
    }
    this.traffic?.('in', line);
    this.inFlight = null;
    clearTimeout(req.timer);
    this.failures = 0;
    req.resolve(line);
    this.pump();
  }

  /** Send one command line and resolve with the unit's one-line reply. */
  request(command, { timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new LecnetError(`not connected to ${this.host}`, { command }));
    if (/[\r\n]/.test(command)) return Promise.reject(new LecnetError('a command is one line', { command }));
    return new Promise((resolve, reject) => {
      this.queue.push({ command, timeoutMs, resolve, reject, writtenAt: null, timer: null });
      this.pump();
    });
  }

  pump() {
    if (this.inFlight || this.closed || !this.socket) return;
    const req = this.queue.shift();
    if (!req) return;
    this.inFlight = req;
    const wait = Math.max(0, this.quietUntil - Date.now(), this.sendGapMs);
    const send = () => {
      if (this.closed || this.inFlight !== req) return;
      this.buffer = '';
      req.writtenAt = Date.now();
      this.traffic?.('out', req.command);
      this.socket.write(`${req.command}\r`);
      req.timer = setTimeout(() => this.timeout(req), req.timeoutMs);
    };
    if (wait > 0) setTimeout(send, wait);
    else send();
  }

  timeout(req) {
    if (this.inFlight !== req) return;
    this.inFlight = null;
    this.quietUntil = Date.now() + RESYNC_GAP_MS;
    this.failures += 1;
    req.reject(new LecnetError(`${this.host} did not answer "${req.command}"`, { command: req.command }));
    if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
      this.fail(new LecnetError(`${this.host} stopped answering (${this.failures} commands in a row)`));
      return;
    }
    this.pump();
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    const pending = [this.inFlight, ...this.queue].filter(Boolean);
    this.inFlight = null;
    this.queue = [];
    for (const req of pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.socket?.destroy();
    this.emit('lost', err);
  }

  close() {
    if (this.closed) {
      this.socket?.destroy();
      return;
    }
    this.closed = true;
    const pending = [this.inFlight, ...this.queue].filter(Boolean);
    this.inFlight = null;
    this.queue = [];
    for (const req of pending) {
      clearTimeout(req.timer);
      req.reject(new LecnetError('connection closed'));
    }
    this.socket?.end();
    this.socket?.destroy();
    this.connecting?.destroy();
  }

  // --- the three shapes of exchange ---------------------------------------

  /** `name ?` -> the value text (quotes removed). Throws on a refusal. */
  async query(name) {
    const reply = await this.request(`${name} ?`);
    const value = okValue(reply);
    if (value == null) throw new LecnetError(`${this.host} refused "${name} ?": ${reply}`, { command: name, reply });
    return unquote(value);
  }

  /** `name ?` -> a list from `{a,b,c}`. */
  async queryList(name) {
    const reply = await this.request(`${name} ?`);
    const value = okValue(reply);
    if (value == null) throw new LecnetError(`${this.host} refused "${name} ?": ${reply}`, { command: name, reply });
    return parseList(value);
  }

  /** A set or action command; resolves true when acknowledged, false on a refusal. */
  async command(line) {
    return isOk(await this.request(line));
  }

  /** A command whose reply text matters (e.g. `irok?`). Resolves the raw reply. */
  async ask(line) {
    return this.request(line);
  }

  /** `<poll>? $` -> the hex page, or null when the unit answers ERROR (poll not supported). */
  async page(poll) {
    const reply = await this.request(`${poll}? $`);
    const body = pageBody(reply);
    if (body == null && !/ERROR/i.test(reply)) {
      throw new LecnetError(`${this.host} sent an unreadable page for ${poll}: ${reply.slice(0, 60)}`, { command: poll, reply });
    }
    return body;
  }
}
