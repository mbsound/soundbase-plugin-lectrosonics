// The DSQD's scan as a spectrum view: it works through the unit's one
// connection, needs permission because it takes the receivers off air, and
// serves any slice of the band the plot asks for.

process.env.SB_LECTRO_SIMULATE = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as dsqd from '../driver/models/dsqd.js';
import { createMonitoringAdapter, createSpectrumAnalyzerAdapter, shutdownDiscovery, getSimulator, PRODUCT_DSQD, SIM_DEVICE_ID, X } from '../adapter.js';

const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
const device = { id: SIM_DEVICE_ID, product: PRODUCT_DSQD, config: {} };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test.after(() => shutdownDiscovery());

async function openBoth() {
  const monitor = createMonitoringAdapter(device, {});
  const state = new Map();
  monitor.onState = (k, v) => state.set(k, v);
  monitor.onWarnings = () => {};
  await monitor.open();
  const spectrum = createSpectrumAnalyzerAdapter(device, {});
  const warnings = [];
  spectrum.onWarnings = (w) => warnings.push(w);
  return { monitor, spectrum, state, warnings };
}

test('the DSQD product offers a spectrum view; the plugin declares the module', () => {
  const p = manifest.products.find((x) => x.deviceTypeId === PRODUCT_DSQD);
  assert.equal(p.capabilities.spectrumAnalyzer, true);
  assert.equal(manifest.contract.modules.SpectrumAnalyzer, '1.2');
  assert.equal(dsqd.SCAN.points, 1463);
  assert.equal(dsqd.SCAN.startKhz, 469_100);
  assert.equal(dsqd.SCAN.startKhz + (dsqd.SCAN.points - 1) * dsqd.SCAN.stepKhz, 615_300);
});

test('the scan works through the card\'s connection, needs permission, and serves slices of the band', async () => {
  const { monitor, spectrum, state, warnings } = await openBoth();
  try {
    const sockets = getSimulator().sockets.size;
    const opened = await spectrum.open();
    assert.equal(opened.capabilities.minFrequencyHz, 469_100_000);
    assert.equal(opened.capabilities.maxFrequencyHz, 615_300_000);
    assert.equal(getSimulator().sockets.size, sockets, 'no second connection to the unit');

    const full = await spectrum.applyConfig({});
    assert.deepEqual([full.startHz, full.stopHz, full.pointCount], [469_100_000, 615_300_000, 1463]);
    const zoom = await spectrum.applyConfig({ startHz: 510_030_000, stopHz: 530_000_000, pointCount: 50 });
    assert.deepEqual([zoom.startHz, zoom.stopHz, zoom.pointCount], [510_000_000, 530_000_000, 201], 'snapped to the 100 kHz scan points; the resolution is the unit\'s');
    assert.equal(zoom.resolved.sweepTimeMs > 0, true);

    await assert.rejects(spectrum.startSweep(() => {}), (e) => e.status === 409 && /Allow scanning/.test(e.message));
    assert.equal(getSimulator().state.mf.scan, false, 'nothing started');

    await monitor.setProperty({ propertyId: 'allowScan', value: true });
    assert.equal(state.get(X('allowScan')), true);
    const traces = [];
    await spectrum.startSweep((t) => traces.push(t));
    assert.equal(getSimulator().state.mf.scan, true);
    assert.ok(getSimulator().log.includes('scaninit'), 'the stored scan is cleared first');
    await (async () => {
      for (let i = 0; i < 100 && traces.length < 2; i++) await delay(50);
    })();
    assert.ok(traces.length >= 2, 'traces arrive');
    const t = traces.at(-1);
    assert.equal(t.length, 201);
    assert.ok(t.every((v) => Number.isFinite(v) && v >= -107 && v <= 0), 'dBm');
    // channel 1 sits at 512.125 MHz: the slice starts at 510.0, so 512.1 is point 21
    assert.ok(t[21] > -80, `a carrier at the channel frequency (${t[21]} dBm)`);
    assert.ok(warnings.at(-1).some((w) => w.id === 'scanning'), 'warns that the receivers are off air');

    await monitor.setProperty({ propertyId: 'allowScan', value: false });
    assert.equal(getSimulator().state.mf.scan, false, 'withdrawing permission stops the scan');
    assert.deepEqual(warnings.at(-1), []);
  } finally {
    await spectrum.close();
    await monitor.close();
  }
});

test('stopping the sweep stops the unit\'s scan; closing the card ends a sweep too', async () => {
  const { monitor, spectrum } = await openBoth();
  try {
    await spectrum.open();
    await monitor.setProperty({ propertyId: 'allowScan', value: true });
    await spectrum.startSweep(() => {});
    await spectrum.stopSweep();
    assert.equal(getSimulator().state.mf.scan, false);
    await spectrum.stopSweep(); // safe when not sweeping
    await spectrum.startSweep(() => {});
    await monitor.close();
    assert.equal(getSimulator().state.mf.scan, false, 'removing the device does not leave the unit scanning');
  } finally {
    await spectrum.close();
    await monitor.close();
  }
});

test('the scan view opens at once, but sweeps only through the card\'s connection', async () => {
  const lone = createSpectrumAnalyzerAdapter({ id: 'net:192.0.2.1', product: PRODUCT_DSQD, config: { host: '192.0.2.1' } }, {});
  // the host opens this adapter before the card's, so open() must not wait for the unit
  const opened = await Promise.race([lone.open(), delay(1000).then(() => null)]);
  assert.ok(opened, 'open() returns straight away');
  assert.equal(opened.capabilities.maxFrequencyHz, 615_300_000);
  const started = Date.now();
  // waits a while for the card's connection, then gives up with a message that says so
  await assert.rejects(lone.startSweep(() => {}), (e) => e.status === 503 && /not connected/.test(e.message));
  assert.ok(Date.now() - started >= 14_000);
});

test('the M2T shows the scan a receiver sent it: no permission needed, nothing started on the unit', async () => {
  const { profileForModel, simId } = await import('../adapter.js');
  const m2tProfile = profileForModel('M2T');
  const dev = { id: simId(m2tProfile), product: m2tProfile.product, config: {} };
  const monitor = createMonitoringAdapter(dev, {});
  monitor.onState = () => {};
  monitor.onWarnings = () => {};
  await monitor.open();
  const spectrum = createSpectrumAnalyzerAdapter(dev, {});
  const warnings = [];
  spectrum.onWarnings = (w) => warnings.push(w);
  try {
    const opened = await spectrum.open();
    assert.equal(opened.capabilities.minFrequencyHz, 469_100_000);
    const traces = [];
    await spectrum.startSweep((t) => traces.push(t));
    for (let i = 0; i < 100 && traces.length < 1; i++) await delay(50);
    assert.equal(traces[0].length, 1463);
    assert.ok(!getSimulator('m2t').log.some((l) => /^scan=|^scaninit/.test(l)), 'nothing started on the unit');
    // with no scan held, the view says so instead of drawing one
    getSimulator('m2t').state.frame.scanCounter = 255;
    for (let i = 0; i < 100 && !warnings.at(-1)?.some((w) => w.id === 'no-scan'); i++) await delay(50);
    assert.match(warnings.at(-1).find((w) => w.id === 'no-scan').message, /Sync Scan/);
    await spectrum.stopSweep();
  } finally {
    await spectrum.close();
    await monitor.close();
  }
});

test('Venue 2: a module scan needs permission, scans the chosen module, and stops with the sweep', async () => {
  const { profileForModel, simId } = await import('../adapter.js');
  const v2Profile = profileForModel('VRM2WB');
  assert.ok(v2Profile, 'the Venue 2 profile');
  const dev = { id: simId(v2Profile), product: v2Profile.product, config: {} };
  const monitor = createMonitoringAdapter(dev, {});
  monitor.onState = () => {};
  monitor.onWarnings = () => {};
  await monitor.open();
  const spectrum = createSpectrumAnalyzerAdapter(dev, {});
  spectrum.onWarnings = () => {};
  try {
    const opened = await spectrum.open();
    // module 1 is on block C1: 613.4 to 692.1 MHz
    assert.equal(opened.capabilities.minFrequencyHz, 613_400_000);
    await assert.rejects(spectrum.startSweep(() => {}), (e) => e.status === 409);
    await monitor.setProperty({ propertyId: 'allowScan', value: true });
    const traces = [];
    await spectrum.startSweep((t) => traces.push(t));
    for (let i = 0; i < 100 && traces.length < 2; i++) await delay(50);
    assert.equal(traces[0].length, 788);
    const sim = getSimulator('venue2');
    assert.equal(sim.state.slots[0].fast.scanning, true);
    await spectrum.stopSweep();
    assert.equal(sim.state.slots[0].fast.scanning, false);
  } finally {
    await spectrum.close();
    await monitor.close();
  }
});
