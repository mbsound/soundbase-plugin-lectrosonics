// Finding units: the address syntax, the background sweep, and what discovery
// hands SoundBase for simulated and real units.

import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeDsqd } from '../driver/fake/fake-dsqd.js';
import { FakeM2t } from '../driver/fake/fake-m2t.js';
import { parseTargets, discoverDevices, sweepDone, shutdownDiscovery, createMonitoringAdapter, PRODUCT_DSQD } from '../adapter.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test.after(() => shutdownDiscovery());

test('addresses: single, with a port, ranges both ways, and subnets', () => {
  const hosts = (text) => parseTargets(text).targets.map((t) => (t.port === 4080 ? t.host : `${t.host}:${t.port}`));
  assert.deepEqual(hosts('192.0.2.40'), ['192.0.2.40']);
  assert.deepEqual(hosts('192.0.2.40:4081, 192.0.2.41'), ['192.0.2.40:4081', '192.0.2.41']);
  assert.deepEqual(hosts('192.0.2.10-12'), ['192.0.2.10', '192.0.2.11', '192.0.2.12']);
  assert.deepEqual(hosts('192.0.2.254-192.0.3.1'), ['192.0.2.254', '192.0.2.255', '192.0.3.0', '192.0.3.1']);
  assert.deepEqual(hosts('192.0.2.0/30'), ['192.0.2.1', '192.0.2.2'], 'network and broadcast addresses are left out');
  assert.deepEqual(hosts('192.0.2.7/32'), ['192.0.2.7']);
  assert.equal(parseTargets('192.0.2.0/24').targets.length, 254);
  assert.deepEqual(hosts('192.0.2.1\n192.0.2.2;192.0.2.1'), ['192.0.2.1', '192.0.2.2'], 'new lines and semicolons separate; repeats are dropped');
});

test('addresses: rubbish is reported, not guessed at, and the total is capped', () => {
  const r = parseTargets('dsqd.local 192.0.2.300 192.0.2.20-10 192.0.2.0/8 192.0.2.5:70000 192.0.2.9');
  assert.deepEqual(r.invalid, ['dsqd.local', '192.0.2.300', '192.0.2.20-10', '192.0.2.0/8', '192.0.2.5:70000']);
  assert.deepEqual(r.targets, [{ host: '192.0.2.9', port: 4080 }]);
  const big = parseTargets('10.0.0.0/16');
  assert.equal(big.targets.length, 1024);
  assert.equal(big.truncated, true);
});

test('listed units are found in the background, by model and serial; empty addresses are not offered', async () => {
  const dsqd = new FakeDsqd();
  const m2t = new FakeM2t();
  const [p1, p2] = [await dsqd.start(), await m2t.start()];
  try {
    const closedPort = p2 + 1000;
    const config = { addresses: `127.0.0.1:${p1}, 127.0.0.1:${p2}, 127.0.0.1:${closedPort}` };
    const first = await discoverDevices(config);
    assert.ok(Array.isArray(first), 'returns at once, before the probes finish');
    await sweepDone();
    const found = await discoverDevices(config);
    const byId = Object.fromEntries(found.map((d) => [d.id, d]));
    assert.equal(byId[`net:127.0.0.1:${p1}`].product, PRODUCT_DSQD);
    assert.match(byId[`net:127.0.0.1:${p1}`].name, /^DSQD 127\.0\.0\.1 \(S\/N 0000001\)$/);
    assert.equal(byId[`net:127.0.0.1:${p2}`].product, 'plugin:lectrosonics/m2t');
    assert.equal(byId[`net:127.0.0.1:${closedPort}`], undefined);
    assert.deepEqual(byId[`net:127.0.0.1:${p1}`].transport, { kind: 'tcp', host: '127.0.0.1', port: p1 });
  } finally {
    await shutdownDiscovery();
    await dsqd.stop();
    await m2t.stop();
  }
});

test('a unit this plugin is connected to is not probed, and is still offered', async () => {
  const dsqd = new FakeDsqd();
  const port = await dsqd.start();
  const device = { id: `net:127.0.0.1:${port}`, product: PRODUCT_DSQD, config: { host: '127.0.0.1', port } };
  const adapter = createMonitoringAdapter(device, {});
  adapter.onState = () => {};
  try {
    const config = { addresses: `127.0.0.1:${port}` };
    await discoverDevices(config);
    await sweepDone();
    await adapter.open();
    const connections = () => dsqd.log.filter((l) => l === 'id ?').length;
    const before = connections();
    // long enough for the found address to be due again
    await delay(50);
    await shutdownDiscovery().catch(() => {});
    await discoverDevices(config);
    await sweepDone();
    assert.equal(connections(), before, 'no probe while the device holds the connection');
  } finally {
    await adapter.close();
    await shutdownDiscovery();
    await dsqd.stop();
  }
});

test('simulated units carry no host, so SoundBase does not see them as one address', async () => {
  process.env.SB_LECTRO_SIMULATE = '1';
  try {
    const devices = (await discoverDevices({})).filter((d) => d.id.startsWith('sim:'));
    assert.equal(devices.length, 5);
    for (const d of devices) {
      assert.equal(d.transport.host, undefined, d.id);
      assert.equal(d.config, undefined, `${d.id} brings no address config`);
    }
  } finally {
    delete process.env.SB_LECTRO_SIMULATE;
    await shutdownDiscovery();
  }
});
