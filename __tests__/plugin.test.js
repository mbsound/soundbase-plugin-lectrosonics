// Contract tests: the adapter driven through the real shell over real HTTP,
// against the simulated DSQD, which speaks the unit's protocol on loopback.

process.env.SB_LECTRO_SIMULATE = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import {
  PRODUCT_DSQD,
  SIM_DEVICE_ID,
  X,
  PROFILES,
  discoverDevices,
  getSimulator,
  parseAddress,
  productFor,
  resolveAddress,
  shutdownDiscovery,
} from '../adapter.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const DEVICE_PATH = `/devices/${encodeURIComponent(SIM_DEVICE_ID)}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {
      // aborted by the test
    }
  })();
  return { records, close: () => controller.abort() };
}

const patches = (records, key) =>
  records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === SIM_DEVICE_ID)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key);
const latest = (stream, key) => patches(stream.records, key).at(-1)?.value;

const waitFor = async (predicate, timeoutMs = 4000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = await predicate();
    if (hit) return hit;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const command = (propertyId, value, channelIndex) =>
  request('POST', `${DEVICE_PATH}/commands`, {
    requestId: `t-${propertyId}-${Math.random().toString(36).slice(2, 6)}`,
    propertyId,
    ...(channelIndex ? { channelIndex } : {}),
    value,
  });

test.after(async () => {
  await handle.close();
  await shutdownDiscovery();
});

test('the manifest is exactly what the model profiles build', async () => {
  const { buildManifest } = await import('../driver/profiles/manifest.js');
  assert.deepEqual(manifest, buildManifest({ version: manifest.version }), 'run node scripts/build-manifest.mjs');
});

test('every product the adapter can announce is declared in the manifest', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId);
  assert.ok(declared.includes(PRODUCT_DSQD));
  for (const profile of PROFILES) assert.ok(declared.includes(profile.product), `${profile.key} is declared`);
  assert.ok(PRODUCT_DSQD.startsWith(`plugin:${manifest.id}/`));
  assert.equal(productFor('DSQD'), PRODUCT_DSQD);
  assert.equal(productFor('dsqd/aes3'), PRODUCT_DSQD);
  assert.equal(productFor('M2T-X/E06'), 'plugin:lectrosonics/m2t');
  assert.equal(productFor('ZZZ'), null, 'models without a dialect are not offered');
});

test('the DSQD product is the genuine DSQD: four channels, the receiver tile', () => {
  const p = manifest.products.find((x) => x.deviceTypeId === PRODUCT_DSQD);
  assert.equal(p.model.id, 'dsqd');
  assert.equal(p.model.name, 'DSQD');
  assert.equal(p.manufacturer.id, 'lectrosonics');
  assert.equal(p.traits.channelCount, 4);
  assert.equal(p.channelName.maxLength, 15);
});

test('every state key the layout binds, and every property, is declared', () => {
  const declared = new Set(manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
  const p = manifest.products.find((x) => x.deviceTypeId === PRODUCT_DSQD);
  for (const n of [...p.layout.channel, ...p.layout.device]) {
    if (!n.bind) continue;
    const root = n.bind.startsWith('x.') ? n.bind : n.bind.split('.')[0];
    assert.ok(declared.has(root), `${n.bind} is declared`);
  }
  for (const profile of PROFILES) {
    for (const prop of profile.properties()) assert.ok(declared.has(prop.stateBinding.key), `${profile.key} ${prop.id} binds a declared key`);
  }
});

test('addresses: plain, with a port, and rubbish', () => {
  assert.deepEqual(parseAddress('192.0.2.7'), { host: '192.0.2.7', port: 4080 });
  assert.deepEqual(parseAddress(' 192.0.2.7:4081 '), { host: '192.0.2.7', port: 4081 });
  assert.equal(parseAddress('dsqd.local'), null);
  assert.equal(parseAddress('192.0.2.7:99999'), null);
  assert.deepEqual(resolveAddress({ id: 'net:192.0.2.9', config: {} }), { host: '192.0.2.9', port: 4080 });
  assert.deepEqual(resolveAddress({ id: 'x', config: { host: '192.0.2.9', port: '70000' } }), { host: '192.0.2.9', port: 4080 }, 'a bad port is clamped to the default');
  assert.throws(() => resolveAddress({ id: 'x', config: { host: 'not-an-ip' } }), /not an IPv4 address/);
});

test('discovery offers the simulated DSQD, and units at listed addresses', async () => {
  const devices = await discoverDevices({});
  const sim = devices.find((d) => d.id === SIM_DEVICE_ID);
  assert.equal(sim.product, PRODUCT_DSQD);
  // the simulator answers on loopback, so listing its address finds it as a network unit too
  const addr = `127.0.0.1:${getSimulator().port}`;
  await discoverDevices({ addresses: addr });
  const listed = await waitFor(async () => (await discoverDevices({ addresses: addr })).find((d) => d.id === `net:${addr}`), 4000, 'the probe');
  assert.equal(listed.product, PRODUCT_DSQD);
  assert.deepEqual(listed.config, { host: '127.0.0.1', port: getSimulator().port });
});

test('the simulated DSQD reports a full card, and settings change on the unit', async () => {
  const stream = await openEvents();
  try {
    const added = await request('POST', '/devices', { id: SIM_DEVICE_ID, product: PRODUCT_DSQD, config: {} });
    assert.ok(added.status < 300, JSON.stringify(added.body));
    await waitFor(() => latest(stream, 'connection')?.connected === true, 6000, 'the unit to come online');
    assert.deepEqual(latest(stream, 'frequency').channels, { 1: 512.125, 2: 518.55, 3: 527.3, 4: 541.975 });
    assert.equal(latest(stream, 'channelName').channels[1], 'LEAD VOX');
    assert.equal(latest(stream, 'deviceName'), 'STAGE LEFT RACK');
    assert.equal(latest(stream, X('mode')).channels[3], 'NA Hybrid');
    assert.equal(latest(stream, X('txBlock')).channels[3], '21', 'the transmitter block is shown for hybrid modes');
    assert.equal(latest(stream, X('txBlock')).channels[1], '');
    const meters = await waitFor(() => latest(stream, 'meters'), 4000, 'meters');
    assert.equal(typeof meters.channels[1].rf1, 'number');
    assert.ok(meters.channels[1].rf1 < -40 && meters.channels[1].rf1 > -107, 'RF in dBm');
    assert.equal(meters.channels[4].txOn, false, 'channel 4 has no transmitter');
    const battery = latest(stream, 'battery');
    assert.equal(battery.channels[1].percent, 80);
    assert.deepEqual(battery.channels[4], {}, 'no battery shown without a link');

    // frequency: snapped to the 25 kHz grid, then read back from the unit
    assert.equal((await command('frequency', 600.0124, 2)).status, 202);
    await waitFor(() => latest(stream, 'frequency')?.channels[2] === 600.0, 4000, 'the new frequency');
    assert.equal(getSimulator().state.channels[1].rx.frequencyKhz, 600_000);

    assert.equal((await command('mute', true, 1)).status, 202);
    await waitFor(() => latest(stream, 'mute')?.channels[1] === true, 4000, 'mute');

    assert.equal((await command('channelName', 'KEYS', 3)).status, 202);
    await waitFor(() => latest(stream, 'channelName')?.channels[3] === 'KEYS', 4000, 'the name');

    assert.equal((await command('audioLevel', 30, 4)).status, 202);
    await waitFor(() => latest(stream, X('audioLevel'))?.channels[4] === 8, 4000, 'the level, clamped to +8');

    assert.equal((await command('mode', 'EU Hybrid', 1)).status, 202);
    await waitFor(() => latest(stream, X('mode'))?.channels[1] === 'EU Hybrid', 4000, 'the mode');

    assert.equal((await command('deviceName', 'FOH RACK')).status, 202);
    await waitFor(() => latest(stream, 'deviceName') === 'FOH RACK', 4000, 'the description');

    assert.equal((await command('smartNr', 'Loud', 1)).status, 400, 'an option the unit does not have');
    assert.equal((await command('frequency', 600, 9)).status, 400, 'a channel the unit does not have');
    assert.equal((await command('nonsense', 1, 1)).status, 400);
  } finally {
    stream.close();
  }
});

test('a dropped connection shows offline and comes back by itself', async () => {
  const stream = await openEvents();
  try {
    getSimulator().dropClients();
    await waitFor(() => latest(stream, 'connection')?.connected === false, 4000, 'offline');
    await waitFor(() => latest(stream, 'connection')?.connected === true, 8000, 'reconnected');
    await waitFor(() => latest(stream, 'meters'), 4000, 'meters again');
  } finally {
    stream.close();
  }
});

test('removing the device closes its connection', async () => {
  const before = getSimulator().sockets.size;
  assert.ok(before >= 1);
  const removed = await request('DELETE', DEVICE_PATH);
  assert.ok(removed.status < 300);
  await waitFor(() => getSimulator().sockets.size < before, 4000, 'the socket to close');
});

test('every model: its simulator comes up through the shell, reports, takes a name, and goes away', async () => {
  for (const profile of PROFILES) {
    if (profile.key === 'dsqd') continue; // covered in full above
    const id = `sim:${profile.key}`;
    const path = `/devices/${encodeURIComponent(id)}`;
    const stream = await openEvents();
    const mine = (key) =>
      stream.records
        .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === id)
        .flatMap((r) => r.data.patches)
        .filter((p) => p.key === key)
        .at(-1)?.value;
    try {
      const added = await request('POST', '/devices', { id, product: profile.product, config: {} });
      assert.ok(added.status < 300, `${profile.key}: ${JSON.stringify(added.body)}`);
      await waitFor(() => mine('connection')?.connected === true, 8000, `${profile.key} online`);
      await waitFor(() => mine('meters'), 4000, `${profile.key} meters`);
      const freq = await waitFor(() => mine('frequency'), 4000, `${profile.key} frequency`);
      const ch = Number(Object.keys(freq.channels)[0]);
      assert.ok(freq.channels[ch] > 100, `${profile.key}: frequency in MHz`);
      const res = await request('POST', `${path}/commands`, { requestId: `n-${profile.key}`, propertyId: 'channelName', channelIndex: ch, value: 'NEW' });
      assert.equal(res.status, 202, `${profile.key}: ${JSON.stringify(res.body)}`);
      await waitFor(() => mine('channelName')?.channels?.[ch] === 'NEW', 4000, `${profile.key} name read back`);
      const removed = await request('DELETE', path);
      assert.ok(removed.status < 300);
    } finally {
      stream.close();
    }
  }
});
