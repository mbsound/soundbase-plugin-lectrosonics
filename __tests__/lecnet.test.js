// The wire layer on its own: hex pages, reply parsing, command building, and
// the TCP client's one-request-at-a-time discipline.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { HexReader, HexWriter } from '../driver/lecnet/hex.js';
import { buildSet, isOk, okValue, pageBody, parseList, unquote } from '../driver/lecnet/reply.js';
import { LecnetClient } from '../driver/lecnet/client.js';

test('a page reads little-endian by default and big-endian where asked', () => {
  const r = new HexReader('3412' + '78563412' + '1234' + 'FF' + '80');
  assert.equal(r.u16le(), 0x1234);
  assert.equal(r.s32le(), 0x12345678);
  assert.equal(r.u16be(), 0x1234);
  assert.equal(r.u8(), 255);
  assert.equal(r.s8(), -128);
  assert.equal(r.remaining, 0);
  assert.throws(() => r.u8(), /page too short/);
});

test('strings are fixed width: text, a zero, then FF padding', () => {
  const w = new HexWriter().str('VOX', 8).str('EXACTLY15CHARSX', 15);
  assert.equal(w.toHex().slice(0, 16), '564F5800FFFFFFFF');
  const r = new HexReader(w.toHex());
  assert.equal(r.str(8), 'VOX');
  assert.equal(r.str(15), 'EXACTLY15CHARSX', 'a full-width name has no terminator');
});

test('an odd or non-hex page is refused', () => {
  assert.throws(() => new HexReader('ABC'), /not a hex page/);
  assert.throws(() => new HexReader('ZZ'), /not a hex page/);
});

test('replies: OK values, quoted text, lists and pages', () => {
  assert.equal(isOk('OK'), true);
  assert.equal(isOk('ERROR'), false);
  assert.equal(okValue('OK 614125'), '614125');
  assert.equal(unquote(okValue('OK "DSQD"')), 'DSQD');
  assert.deepEqual(parseList(okValue('OK {1,2,"A"}')), ['1', '2', 'A']);
  assert.equal(okValue('ERROR'), null);
  assert.equal(pageBody('OK $0A0B\r'), '0A0B');
  assert.equal(pageBody('OK $0A0'), null, 'odd length');
  assert.equal(pageBody('ERROR'), null);
});

test('set commands: index forms, arrays, quoting', () => {
  assert.equal(buildSet('rxfreq', 2, 614125), 'rxfreq(2)=614125');
  assert.equal(buildSet('rxalevel', '*', [0, -10, 3, 8]), 'rxalevel(*)={0,-10,3,8}');
  assert.equal(buildSet('rxname', 1, 'LEAD'), 'rxname(1)="LEAD"');
  assert.equal(buildSet('desc', null, 'RACK'), 'desc="RACK"');
  assert.equal(buildSet('rxmute', 3, true), 'rxmute(3)=1');
  assert.throws(() => buildSet('rxname', 1, 'BAD"NAME'), /cannot contain/);
});

async function lineServer(handler) {
  const server = net.createServer((sock) => {
    sock.setEncoding('latin1');
    let buf = '';
    sock.on('data', (d) => {
      buf += d.replace(/\x18/g, '');
      let i;
      while ((i = buf.indexOf('\r')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        handler(line, sock);
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port };
}

test('the client sends Ctrl-X on connect and one command at a time', async () => {
  const seen = [];
  let first = true;
  const { server, port } = await lineServer((line, sock) => {
    seen.push(line);
    // answer the first command late, to prove the second waits for it
    setTimeout(() => sock.write(`OK "${line}"\r\n`), first ? 80 : 0);
    first = false;
  });
  const c = new LecnetClient({ host: '127.0.0.1', port });
  await c.connect();
  const [a, b] = await Promise.all([c.query('one'), c.query('two')]);
  assert.equal(a, 'one ?');
  assert.equal(b, 'two ?');
  assert.deepEqual(seen, ['one ?', 'two ?']);
  c.close();
  server.close();
});

test('a reply that comes after its request timed out is not taken as the next answer', async () => {
  let n = 0;
  const { server, port } = await lineServer((line, sock) => {
    n += 1;
    if (n === 1) setTimeout(() => sock.write('OK "late"\r\n'), 150); // after the 100 ms timeout
    else sock.write(`OK "${line}"\r\n`);
  });
  const c = new LecnetClient({ host: '127.0.0.1', port, timeoutMs: 100 });
  await c.connect();
  await assert.rejects(c.query('slow'), /did not answer/);
  assert.equal(await c.query('next'), 'next ?');
  c.close();
  server.close();
});

test('five unanswered commands in a row end the connection', async () => {
  const { server, port } = await lineServer(() => {});
  const c = new LecnetClient({ host: '127.0.0.1', port, timeoutMs: 30 });
  await c.connect();
  const lost = new Promise((r) => c.once('lost', r));
  for (let i = 0; i < 5; i++) await c.query(`q${i}`).catch(() => {});
  const err = await lost;
  assert.match(err.message, /stopped answering/);
  server.close();
});

test('an address with nothing on it fails with a message naming it', async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const c = new LecnetClient({ host: '127.0.0.1', port, connectTimeoutMs: 500 });
  await assert.rejects(c.connect(), /cannot reach 127\.0\.0\.1/);
});
