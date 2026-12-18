// What happens when things go wrong: odd replies, a unit that stops making
// sense, connections closed at awkward moments, and every model's profile fed
// less than it expects.

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { LecnetClient } from '../driver/lecnet/client.js';
import { LecnetDevice } from '../driver/lecnet/device.js';
import { DsqdDevice } from '../driver/models/dsqd-device.js';
import { FakeDsqd } from '../driver/fake/fake-dsqd.js';
import { PROFILES } from '../driver/profiles/index.js';
import { createMonitoringAdapter, discoverDevices, shutdownDiscovery, getSimulator, PRODUCT_DSQD, SIM_DEVICE_ID } from '../adapter.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${what}`);
};

async function lineServer(handler) {
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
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
  return { server, sockets, port: server.address().port, stop: () => new Promise((r) => (sockets.forEach((s) => s.destroy()), server.close(r))) };
}

test.after(() => shutdownDiscovery());

// --- the client --------------------------------------------------------------

test('blank lines and a token before OK do not confuse the client', async () => {
  const srv = await lineServer((line, sock) => sock.write(`\r\n\r\n> OK "${line}"\r\n`));
  const c = new LecnetClient({ host: '127.0.0.1', port: srv.port });
  await c.connect();
  assert.equal(await c.query('id'), 'id ?');
  assert.equal(await c.command('rxmute(1)=1'), true);
  c.close();
  await srv.stop();
});

test('a reply split across packets is put back together', async () => {
  const srv = await lineServer((line, sock) => {
    sock.write('OK $0A');
    setTimeout(() => sock.write('0B0C\r'), 20);
    setTimeout(() => sock.write('\n'), 40);
  });
  const c = new LecnetClient({ host: '127.0.0.1', port: srv.port });
  await c.connect();
  assert.equal(await c.page('pollrx'), '0A0B0C');
  c.close();
  await srv.stop();
});

test('a page reply that is not a page is an error, and ERROR is "not supported"', async () => {
  const srv = await lineServer((line, sock) => sock.write(line.startsWith('polltt') ? 'ERROR\r\n' : 'OK $XYZ\r\n'));
  const c = new LecnetClient({ host: '127.0.0.1', port: srv.port });
  await c.connect();
  assert.equal(await c.page('polltt'), null);
  await assert.rejects(c.page('pollrx'), /unreadable page/);
  c.close();
  await srv.stop();
});

test('closing while the connection is still being made leaves no socket behind', async () => {
  const srv = await lineServer(() => {});
  const c = new LecnetClient({ host: '127.0.0.1', port: srv.port });
  const connecting = c.connect();
  c.close();
  await assert.rejects(connecting, /closed/);
  await delay(100);
  assert.equal(srv.sockets.size, 0, 'the unit has its one control connection back');
  await srv.stop();
});

// --- the device base -----------------------------------------------------------

test('a device closed in the middle of opening holds no connection', async () => {
  const fake = new FakeDsqd();
  const port = await fake.start();
  const d = new DsqdDevice({ host: '127.0.0.1', port });
  const opening = d.open();
  await delay(5);
  d.close();
  await assert.rejects(opening);
  await waitFor(() => fake.sockets.size === 0, 2000, 'the socket to close');
  await fake.stop();
});

test('an error while choosing or reading a poll does not stop polling', async () => {
  const fake = new FakeDsqd();
  const port = await fake.start();
  let calls = 0;
  const dialect = {
    model: 'DSQD',
    ids: ['DSQD'],
    identity: [],
    initialPolls: [],
    parsePage: () => ({ events: { seen: true } }),
    rotation: () => {
      calls += 1;
      if (calls % 2 === 1) throw new Error('rotation went wrong');
      return 'pollrx';
    },
  };
  const d = new LecnetDevice({ host: '127.0.0.1', port, dialect, pollGapMs: 2 });
  const errors = [];
  let pages = 0;
  d.on('pollError', (e, n) => errors.push(n));
  d.on('page', () => (pages += 1));
  await d.open();
  await waitFor(() => pages >= 3 && errors.length >= 3, 3000, 'polling to continue past errors');
  assert.ok(errors.every((n) => n === 1), 'each failure was followed by a good poll, so the run never grows');
  d.close();
  await fake.stop();
});

// --- the adapter -----------------------------------------------------------------

/** A DSQD whose pages can be cut short on demand. */
class BrokenDsqd extends FakeDsqd {
  answer(line) {
    const reply = super.answer(line);
    return this.broken && reply.startsWith('OK $') ? reply.slice(0, 40) : reply;
  }
}

async function openAdapter(device) {
  const adapter = createMonitoringAdapter(device, {});
  const state = new Map();
  const warnings = [];
  adapter.onState = (k, v) => state.set(k, v);
  adapter.onWarnings = (list) => warnings.push(list);
  const opened = await adapter.open();
  return { adapter, state, warnings, opened };
}

test('a unit whose pages stop making sense raises a warning, which clears when they return', async () => {
  const fake = new BrokenDsqd();
  const port = await fake.start();
  const { adapter, warnings } = await openAdapter({ id: `net:127.0.0.1:${port}`, product: PRODUCT_DSQD, config: { host: '127.0.0.1', port } });
  try {
    fake.broken = true;
    const raised = await waitFor(() => warnings.find((w) => w[0]?.id === 'not-updating'), 5000, 'the warning');
    assert.match(raised[0].message, /cannot be read/);
    assert.equal(raised[0].severity, 'critical');
    fake.broken = false;
    await waitFor(() => warnings.at(-1).length === 0, 3000, 'the warning to clear');
  } finally {
    await adapter.close();
    await fake.stop();
  }
});

test('an address with nothing there, and a unit of another model, fail to open with a clear message', async () => {
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  const dead = createMonitoringAdapter({ id: 'net:x', product: PRODUCT_DSQD, config: { host: '127.0.0.1', port: deadPort } }, {});
  await assert.rejects(dead.open(), /cannot reach 127\.0\.0\.1/);

  const fake = new FakeDsqd();
  fake.state.id = 'M2T';
  const port = await fake.start();
  const wrong = createMonitoringAdapter({ id: 'net:y', product: PRODUCT_DSQD, config: { host: '127.0.0.1', port } }, {});
  await assert.rejects(wrong.open(), /is an M2T, not a DSQD/);
  await waitFor(() => fake.sockets.size === 0, 2000, 'the refused connection to close');
  await fake.stop();
});

test('a unit that answers ERROR to everything fails to open and holds no connection', async () => {
  const srv = await lineServer((line, sock) => sock.write('ERROR\r\n'));
  const a = createMonitoringAdapter({ id: 'net:z', product: PRODUCT_DSQD, config: { host: '127.0.0.1', port: srv.port } }, {});
  await assert.rejects(a.open(), /refused "id \?"/);
  await waitFor(() => srv.sockets.size === 0, 2000, 'the connection to close');
  await srv.stop();
});

test('closing an adapter while it waits to reconnect stops it for good', async () => {
  const fake = new FakeDsqd();
  const port = await fake.start();
  const { adapter, state } = await openAdapter({ id: `net:127.0.0.1:${port}`, product: PRODUCT_DSQD, config: { host: '127.0.0.1', port } });
  fake.dropClients();
  await waitFor(() => state.get('connection')?.connected === false, 2000, 'offline');
  await adapter.close();
  const before = fake.log.length;
  await delay(1500); // longer than the first reconnect step
  assert.equal(fake.log.length, before, 'no reconnect after close');
  assert.equal(fake.sockets.size, 0);
  await fake.stop();
});

test('a setting sent while the unit is offline is a 503, not a crash', async () => {
  const fake = new FakeDsqd();
  const port = await fake.start();
  const { adapter, state } = await openAdapter({ id: `net:127.0.0.1:${port}`, product: PRODUCT_DSQD, config: { host: '127.0.0.1', port } });
  fake.dropClients();
  await fake.stop();
  await waitFor(() => state.get('connection')?.connected === false, 2000, 'offline');
  await assert.rejects(adapter.setProperty({ propertyId: 'mute', channelIndex: 1, value: true }), (e) => e.status === 503);
  await adapter.close();
});

test('the simulator starts once when discovery and a device ask for it together', async () => {
  process.env.SB_LECTRO_SIMULATE = '1';
  try {
    await shutdownDiscovery();
    const adapter = createMonitoringAdapter({ id: SIM_DEVICE_ID, product: PRODUCT_DSQD, config: {} }, {});
    adapter.onState = () => {};
    const [found] = await Promise.all([discoverDevices({}), adapter.open(), discoverDevices({})]);
    assert.ok(found.some((d) => d.id === SIM_DEVICE_ID));
    assert.equal(getSimulator().sockets.size, 1, 'one simulator, holding the one connection');
    await adapter.close();
  } finally {
    delete process.env.SB_LECTRO_SIMULATE;
    await shutdownDiscovery();
  }
});

// --- every model's profile -------------------------------------------------------

for (const profile of PROFILES) {
  test(`${profile.key}: reporting with nothing read yet does not throw`, () => {
    const emitted = [];
    profile.reportAll({ state: {}, features: {}, identity: { model: profile.model } }, (k, v) => emitted.push([k, v]));
    for (const [k, v] of emitted) assert.notEqual(v, undefined, `${k} is never reported as undefined`);
  });

  test(`${profile.key}: a bad property id, channel or value is a 400 before anything is sent`, async () => {
    const fake = profile.createSimulator();
    const port = await fake.start(0, '127.0.0.1');
    const d = profile.createDevice({ host: '127.0.0.1', port });
    try {
      await d.open();
      d.running = false;
      await delay(60);
      const sent = () => fake.log.filter((l) => l.includes('=')).length;
      const before = sent();
      const is400 = (e) => e.status === 400;
      await assert.rejects(profile.apply(d, { propertyId: 'no-such-property', channelIndex: 1, value: 1 }, () => {}), is400);
      await assert.rejects(profile.apply(d, { propertyId: 'channelName', channelIndex: 99, value: 'X' }, () => {}), is400);
      await assert.rejects(profile.apply(d, { propertyId: 'channelName', channelIndex: 0, value: 'X' }, () => {}), is400);
      await assert.rejects(profile.apply(d, { propertyId: 'channelName', channelIndex: 1, value: 42 }, () => {}), is400);
      await assert.rejects(profile.apply(d, { propertyId: 'frequency', channelIndex: 1, value: 'abc' }, () => {}), is400);
      await assert.rejects(profile.apply(d, { propertyId: 'frequency', channelIndex: 1, value: null }, () => {}), is400);
      assert.equal(sent(), before, 'nothing reached the unit');
    } finally {
      d.close();
      await fake.stop();
    }
  });

  test(`${profile.key}: every descriptor is well formed and its options and ranges are usable`, async () => {
    const fake = profile.createSimulator();
    const port = await fake.start(0, '127.0.0.1');
    const d = profile.createDevice({ host: '127.0.0.1', port });
    try {
      await d.open();
      const groups = new Set((profile.propertyGroups ?? []).map((g) => g.id));
      const ids = new Set();
      for (const p of profile.properties(d)) {
        assert.ok(!ids.has(`${p.id}/${p.channelIndex ?? ''}`), `${p.id} is described once`);
        ids.add(`${p.id}/${p.channelIndex ?? ''}`);
        assert.ok(['device', 'channel'].includes(p.scope), `${p.id} scope`);
        if (p.group) assert.ok(groups.has(p.group), `${p.id} names a declared group`);
        const v = p.value;
        if (v.type === 'enum') {
          assert.ok(v.options.length > 0, `${p.id} has options`);
          assert.equal(new Set(v.options).size, v.options.length, `${p.id} options are distinct`);
        }
        if (v.type === 'number' && v.min != null && v.max != null) {
          assert.ok(Number.isFinite(v.min) && Number.isFinite(v.max) && v.min <= v.max, `${p.id} range ${v.min}..${v.max}`);
        }
      }
    } finally {
      d.close();
      await fake.stop();
    }
  });
}
