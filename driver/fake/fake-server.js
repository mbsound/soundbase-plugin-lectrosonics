// FakeLecnet: the TCP side of a simulated Lectrosonics unit. It accepts
// connections, splits what arrives into CR-terminated lines (ignoring the
// Ctrl-X a client sends on connect), and answers each line with whatever the
// subclass's `answer(line)` returns, terminated CR LF.
//
// Subclasses implement `answer(line)` and, optionally, `animate(intervalMs)`
// to move their meters. Helpers below parse the three line shapes.

import net from 'node:net';

export const SET_RE = /^([a-z0-9_]+)(?:\(([^)]*)\))?\s*=\s*(.*)$/i;
export const QUERY_RE = /^([a-z0-9_]+)(?:\(([^)]*)\))?\s*\?$/i;
export const PAGE_RE = /^([a-z0-9_]+)(?:\(([^)]*)\))?\?\s*\$$/i;

/** Classify a line: { kind: 'page'|'query'|'set'|'action', name, index, value }. */
export function parseLine(line) {
  let m;
  if ((m = PAGE_RE.exec(line))) return { kind: 'page', name: m[1].toLowerCase(), index: m[2] ?? null };
  if ((m = QUERY_RE.exec(line))) return { kind: 'query', name: m[1].toLowerCase(), index: m[2] ?? null };
  if ((m = SET_RE.exec(line))) return { kind: 'set', name: m[1].toLowerCase(), index: m[2] ?? null, value: m[3] };
  const a = /^([a-z0-9_]+)(?:\(([^)]*)\))?$/i.exec(line);
  if (a) return { kind: 'action', name: a[1].toLowerCase(), index: a[2] ?? null };
  return { kind: 'unknown', name: '', index: null };
}

export class FakeLecnet {
  constructor() {
    this.server = null;
    this.port = null;
    this.sockets = new Set();
    this.log = [];
    this.silent = false; // when true, commands get no answer (a unit that stopped responding)
    this.meterTimer = null;
  }

  async start(port = 0, host = '127.0.0.1') {
    this.server = net.createServer((sock) => this.accept(sock));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, resolve);
    });
    this.port = this.server.address().port;
    return this.port;
  }

  async stop() {
    clearInterval(this.meterTimer);
    for (const s of this.sockets) s.destroy();
    await new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Drop every client connection, as a unit that rebooted would. */
  dropClients() {
    for (const s of this.sockets) s.destroy();
  }

  /** Run `fn` every `intervalMs` to move the meters; subclasses call this from animate(). */
  every(intervalMs, fn) {
    clearInterval(this.meterTimer);
    this.meterTimer = setInterval(fn, intervalMs);
    this.meterTimer.unref?.();
  }

  accept(sock) {
    this.sockets.add(sock);
    sock.setEncoding('latin1');
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.replace(/\x18/g, '');
      let cr;
      while ((cr = buf.search(/[\r\n]/)) >= 0) {
        const line = buf.slice(0, cr).trim();
        buf = buf.slice(cr + 1);
        if (!line) continue;
        this.log.push(line);
        if (this.silent) continue;
        sock.write(`${this.answer(line)}\r\n`);
      }
    });
    sock.on('close', () => this.sockets.delete(sock));
    sock.on('error', () => {});
  }

  answer() {
    return 'ERROR';
  }
}
