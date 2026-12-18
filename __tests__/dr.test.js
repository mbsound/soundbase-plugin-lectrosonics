// The DR dialect: page layouts pinned byte by byte, the device driver against
// the simulated frame, and the profile through a stub emit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '@soundbase/plugin-shell';
import * as dr from '../driver/models/dr.js';
import { DrDevice } from '../driver/models/dr-device.js';
import { FakeDr, defaultState, buildPage } from '../driver/fake/fake-dr.js';
import profile from '../driver/profiles/dr.js';
import { X } from '../driver/profiles/common.js';

const hexOf = (buf) => Buffer.from(buf).toString('hex').toUpperCase();
const FAST_TOTAL = dr.FAST_BYTES * dr.CHANNELS;

/** One slot's fast record, written out by hand at the documented offsets. */
function fastSlot(o = {}) {
  const b = Buffer.alloc(44);
  b.writeInt32LE(o.rssi ?? 0, 0);
  b.writeInt32LE(0x7fffffff, 4); // ignored
  b.writeInt32LE(o.audio ?? 0, 8);
  b[12] = o.diversity ?? 0;
  b[15] = o.h ?? 0;
  b[16] = o.m ?? 0;
  b[17] = o.s ?? 0;
  b[18] = o.volts ?? 0;
  b[19] = o.pll ?? 0;
  b[20] = o.link ?? 0;
  b[21] = o.rxKey ?? 0;
  b[22] = o.txKey ?? 0;
  b[23] = o.txMute ?? 0;
  b[24] = 0xff; // ignored
  b[25] = o.keyStored ?? 0;
  b[26] = o.cookies ?? 0;
  b[27] = o.unsquelched ?? 0;
  b[28] = o.scan ?? 0;
  b[29] = o.warn ?? 0;
  b[30] = o.pct ?? 0;
  return b;
}
const emptyFast = () => Buffer.concat(Array.from({ length: 6 }, () => fastSlot()));

test('the fast block: 44 bytes per slot, six slots, at fixed offsets', () => {
  const slot2 = fastSlot({ rssi: 450, audio: 18426, diversity: 2, h: 3, m: 7, s: 41, volts: 14, pll: 1, link: 1, rxKey: 1, txKey: 1, txMute: 1, keyStored: 1, cookies: 1, unsquelched: 1, scan: 1, warn: 0b010, pct: 63 });
  const buf = Buffer.concat([fastSlot({ audio: 30000, warn: 1 }), slot2, fastSlot(), fastSlot(), fastSlot(), fastSlot({ rssi: 600 })]);
  assert.equal(buf.length, 264);
  const { fast, body } = dr.parsePage('pollrx1', hexOf(buf));
  assert.equal(body, null, 'no body when the page carries the fast block only');
  assert.equal(fast.length, 6);
  const f = fast[1];
  assert.equal(f.rssiRaw, 450);
  assert.equal(f.rfDbm, -62, 'tenths of a dB above -107 dBm');
  assert.equal(f.audioDb, 0, '18426 is 0 dB');
  assert.equal(f.diversity, 2);
  assert.equal(f.batteryTimerMin, 187);
  assert.equal(f.batteryTimerSec, 41);
  assert.equal(f.batteryVolts, 1.4);
  assert.equal(f.pllLock, true);
  assert.equal(f.link, true);
  assert.equal(f.txMute, true);
  assert.equal(f.cookiesMatch, true);
  assert.equal(f.keyValid, true);
  assert.equal(f.unsquelched, true);
  assert.equal(f.scanning, true);
  assert.equal(f.battLow, false);
  assert.equal(f.battCritical, true);
  assert.equal(f.batteryPercent, 63);
  assert.equal(fast[0].audioDb, 5, 'above 26634 is clip');
  assert.equal(fast[0].clip, true);
  assert.equal(fast[0].battLow, true);
  assert.equal(fast[0].rfDbm, -107);
  assert.equal(fast[5].rfDbm, -47, 'full scale');
  assert.equal(fast[2].audioDb, -40, 'silence is the floor');
});

test('pollrx2: three 64-byte records for slots 4-6 after the fast block', () => {
  const rx = Buffer.alloc(64 * 3, 0);
  const o = 64; // slot 5
  rx.writeInt32LE(21, o + 0);
  rx.writeInt32LE(412, o + 4);
  rx.writeInt32LE(400, o + 8);
  rx[o + 14] = 5;
  rx[o + 15] = 13;
  rx[o + 16] = 1;
  rx[o + 17] = 0;
  rx[o + 18] = 1;
  rx[o + 19] = 2;
  Buffer.from('BOOM\0', 'latin1').copy(rx, o + 20);
  Buffer.from('DRM\0', 'latin1').copy(rx, o + 37);
  Buffer.from('2.03\0', 'latin1').copy(rx, o + 54);
  rx.writeInt32LE(470, 128);
  rx.writeInt32LE(5000, 132); // beyond the block: clamped
  const page = dr.parsePage('pollrx2', hexOf(Buffer.concat([emptyFast(), rx])));
  assert.equal(page.first, 4);
  assert.equal(page.body.length, 3);
  assert.deepEqual(page.body[1], {
    block: 21,
    index: 412,
    storedIndex: 400,
    frequencyKhz: 547_900,
    storedFrequencyKhz: 547_600,
    attnA: 5,
    attnB: 13,
    mute: true,
    monitorMute: false,
    phaseInverted: true,
    smartNr: 2,
    name: 'BOOM',
    moduleId: 'DRM',
  });
  assert.equal(page.body[2].index, 1024);
  assert.equal(page.body[2].frequencyKhz, 470_100 + 1024 * 25);
  assert.equal(page.body[0].frequencyKhz, null, 'block 0 is not a block');
});

test('polltx1: three 68-byte records, the cookie big-endian', () => {
  const tx = Buffer.alloc(68 * 3, 0);
  tx.writeInt32LE(239, 0);
  tx[12] = 1;
  tx[13] = 37;
  tx[14] = 2;
  tx[15] = 5;
  tx[16] = 1;
  tx[17] = 2;
  tx[18] = 1;
  tx[19] = 0;
  tx.writeUInt32BE(0xdeadbeef, 20);
  Buffer.from('HOST\0', 'latin1').copy(tx, 24);
  Buffer.from('DPR\0', 'latin1').copy(tx, 41);
  Buffer.from('1.12\0', 'latin1').copy(tx, 58);
  tx.writeInt32LE(599, 68);
  const { body, first } = dr.parsePage('polltx1', hexOf(Buffer.concat([emptyFast(), tx])));
  assert.equal(first, 1);
  assert.deepEqual(body[0], {
    batteryAlarmMin: 240,
    batteryType: 1,
    gain: 37,
    buttonType: 2,
    rolloff: 5,
    phaseInverted: true,
    backlight: 2,
    autoOn: true,
    panelLock: false,
    cookie: 0xdeadbeef,
    name: 'HOST',
    model: 'DPR',
    version: '1.12',
  });
  assert.equal(body[1].batteryAlarmMin, null, '599 is no alarm');
});

test('pollmf: the 80-byte frame record', () => {
  const mf = Buffer.alloc(80, 0);
  mf[0] = 7;
  mf[1] = 1;
  mf[2] = 1;
  mf[3] = 3;
  mf[4] = 1;
  [1, 1, 1, 1, 0, 0].forEach((v, i) => (mf[5 + i] = v));
  [1, 0, 1, 1, 0, 0].forEach((v, i) => (mf[11 + i] = v));
  [0, 1, 2, 3, 4, 30].forEach((v, i) => (mf[17 + i] = v));
  [5, 6, 7, 8, 9, 30].forEach((v, i) => (mf[23 + i] = v));
  mf[29] = 2;
  mf[30] = 1;
  mf[31] = 1;
  mf[32] = 0;
  mf[33] = 1;
  mf[34] = 0;
  mf[35] = 0;
  mf[36] = 1;
  mf[37] = 1;
  mf[38] = 4;
  mf[39] = 1;
  mf.writeInt32LE(115200, 40);
  [192, 0, 2, 61].forEach((v, i) => (mf[44 + i] = v));
  [255, 255, 255, 0].forEach((v, i) => (mf[48 + i] = v));
  [192, 0, 2, 1].forEach((v, i) => (mf[52 + i] = v));
  mf.writeUInt16LE(4080, 56);
  mf.writeInt32LE(1, 60);
  [0x00, 0x00, 0x5e, 0x00, 0x53, 0x0a].forEach((v, i) => (mf[68 + i] = v));
  const { body } = dr.parsePage('pollmf', hexOf(Buffer.concat([emptyFast(), mf])));
  assert.deepEqual(body, {
    block: 7,
    panelLock: true,
    lockLevel: 'Password',
    backlight: 3,
    encryptLevel: true,
    present: [true, true, true, true, false, false],
    powered: [true, false, true, true, false, false],
    monitorAttn: [0, 1, 2, 3, 4, 30],
    mainAttn: [5, 6, 7, 8, 9, 30],
    antennaPower: 2,
    aesEnabled: true,
    sampleRate: 96_000,
    outputTypes: [0, 1, 0],
    localClock: false,
    clockTermination: true,
    externalClockPresent: true,
    monitorMode: 4,
    transmitterDocked: true,
    baud: 115200,
    ip: '192.0.2.61',
    netmask: '255.255.255.0',
    gateway: '192.0.2.1',
    tcpPort: 4080,
    dhcp: true,
    mac: '00:00:5E:00:53:0A',
  });
});

test('blocks, levels and attenuators', () => {
  assert.deepEqual(dr.blockRange(470), { minKhz: 470_100, maxKhz: 495_675, stepKhz: 25 });
  assert.deepEqual(dr.blockRange(19), { minKhz: 486_400, maxKhz: 511_975, stepKhz: 25 });
  assert.deepEqual(dr.blockRange(26), { minKhz: 665_600, maxKhz: 691_175, stepKhz: 25 });
  assert.deepEqual(dr.blockRange(606), { minKhz: 606_000, maxKhz: 631_575, stepKhz: 25 });
  assert.equal(dr.blockRange(27), null);
  assert.equal(dr.khzToIndex(21, 547_900), 412);
  assert.deepEqual(dr.levelToAttn(dr.MAIN_LEVEL, 8), { frame: 0, module: 0 });
  assert.deepEqual(dr.levelToAttn(dr.MAIN_LEVEL, -22), { frame: 30, module: 0 });
  assert.deepEqual(dr.levelToAttn(dr.MAIN_LEVEL, -35), { frame: 30, module: 13 });
  assert.deepEqual(dr.levelToAttn(dr.MONITOR_LEVEL, -43), { frame: 30, module: 13 });
  assert.deepEqual(dr.levelToAttn(dr.MONITOR_LEVEL, -12), { frame: 12, module: 0 });
  assert.equal(dr.attnToLevel(dr.MAIN_LEVEL, 30, 13), -35);
});

test('every simulated page has the length the layout says', () => {
  const s = defaultState();
  for (const poll of Object.keys(dr.BODY_BYTES)) assert.equal(buildPage(poll, s).length / 2, dr.pageBytes(poll), poll);
  assert.equal(dr.pageBytes('pollrx1'), 456);
  assert.equal(dr.pageBytes('polltx2'), 468);
  assert.equal(dr.pageBytes('pollmf'), 344);
});

// --- the driver against the simulated frame --------------------------------

async function withUnit(fn, state) {
  const fake = new FakeDr(state);
  const port = await fake.start();
  const d = new DrDevice({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 }, detectGapMs: 5 });
  try {
    await fn(d, fake);
  } finally {
    d.close();
    await fake.stop();
  }
}

test('open() waits for module detection, identifies the frame and reads every page once', () =>
  withUnit(async (d, fake) => {
    const identity = await d.open();
    assert.deepEqual(identity, { model: 'DR', serial: '0000002', firmware: '1.4.02', hardware: 'DR-1' });
    assert.ok(fake.log.filter((l) => l === 'detect ?').length >= 2, 'detect is asked until it answers 0');
    assert.ok(fake.log.indexOf('detect ?') < fake.log.indexOf('pollrx1? $'));
    assert.equal(d.state.rx.length, 6);
    assert.equal(d.state.rx[0].name, 'HOST');
    assert.equal(d.state.rx[3].name, 'BOOM');
    assert.equal(d.state.rx[0].frequencyKhz, 547_900);
    assert.equal(d.state.tx[0].model, 'DPR');
    assert.equal(d.state.txStaged.length, 6);
    assert.deepEqual(d.state.mf.present, [true, true, true, true, true, false]);
    assert.equal(d.state.description, 'CART RECEIVERS');
  }));

test('a unit that is not a DR is refused by name', async () => {
  const s = defaultState();
  s.id = 'DSQD';
  await withUnit(async (d) => {
    await assert.rejects(d.open(), /is a DSQD, not a DR/);
  }, s);
});

test('a per-slot write is read back from a fresh page', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const rx = await d.setFrequency(5, 570_000);
    assert.ok(fake.log.includes(`rxchan(5)=${(570_000 - 563_200) / 25}`));
    assert.equal(rx[4].frequencyKhz, 570_000);
    assert.equal(fake.state.channels[4].rx.index, 272);
    const named = await d.setName(2, 'GUEST ONE');
    assert.ok(fake.log.includes('rxname(2)="GUEST ONE"'));
    assert.equal(named[1].name, 'GUEST ONE');
  }));

test('the main level sets both attenuators of one slot', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { mf, rx } = await d.setMainLevel(2, -30);
    assert.ok(fake.log.includes('rxmnattn(2)=30'));
    assert.ok(fake.log.includes('rxatta(2)=8'));
    assert.equal(dr.attnToLevel(dr.MAIN_LEVEL, mf.mainAttn[1], rx[1].attnA), -30);
    await assert.rejects(d.setMainLevel(5, 0), /AES digital/, 'outputs 5/6 are AES in the simulator');
  }));

test('the monitor level is sent for all six slots, the others with their current values', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].monitorAttn = 4;
    fake.state.channels[3].rx.attnB = 2;
    const { mf, rx } = await d.setMonitorLevel(5, -40);
    assert.ok(fake.log.includes('rxmonattn(*)={4,10,10,10,30,10}'), fake.log.filter((l) => l.startsWith('rxmon')).join(' '));
    assert.ok(fake.log.includes('rxattb(*)={0,0,0,2,10,0}'));
    assert.ok(!fake.log.some((l) => /\(\*\)=.*-1/.test(l)), 'never a -1');
    assert.equal(dr.attnToLevel(dr.MONITOR_LEVEL, mf.monitorAttn[4], rx[4].attnB), -40);
    assert.equal(mf.monitorAttn[0], 4);
  }));

test('a refused write is an error, and the unit keeps its value', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await assert.rejects(d.send('rxchan(1)=1024'), /refused/);
    assert.equal(fake.state.channels[0].rx.index, 412);
    await assert.rejects(d.setFrequency(1, 700_000), /not a channel of block 21/);
    await assert.rejects(d.setMute(6, true), /no receiver module/);
  }));

test('a name with a quote never reaches the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setName(1, 'SAY "HI"'), /cannot contain/);
    await assert.rejects(d.setDescription('A\\B'), /cannot contain/);
    assert.equal(fake.log.length, before);
  }));

test('polling keeps the picture current and announces a lost connection', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[5 - 1].rx.name = 'CHANGED';
    await new Promise((resolve) => d.on('rx', (rx) => rx[4]?.name === 'CHANGED' && resolve()));
    fake.state.channels[1].powered = false;
    await new Promise((resolve) => d.on('mf', (mf) => mf.powered[1] === false && resolve()));
    const lost = new Promise((resolve) => d.once('lost', resolve));
    fake.dropClients();
    assert.match((await lost).message, /closed the connection/);
  }));

// --- the profile through a stub emit ---------------------------------------

function recorder() {
  const out = new Map();
  const emit = (key, value) => out.set(key, value);
  return { out, emit };
}

test('every property binds a declared state key, and every reported key is declared', () =>
  withUnit(async (d) => {
    const declared = new Set(profile.manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
    for (const p of profile.properties()) assert.ok(declared.has(p.stateBinding.key), p.id);
    for (const n of [...profile.manifest.product.layout.channel, ...profile.manifest.product.layout.device]) {
      const root = n.bind.startsWith('x.') ? n.bind : n.bind.split('.')[0];
      assert.ok(declared.has(root), n.bind);
    }
    await d.open();
    const { out, emit } = recorder();
    profile.reportAll(d, emit);
    for (const key of out.keys()) assert.ok(declared.has(key), `${key} is declared`);
    assert.equal(out.get('deviceName'), 'CART RECEIVERS');
    assert.equal(out.get('frequency').channels[1], 547.9);
    assert.equal(out.get('frequency').channels[6], undefined, 'an empty slot has no frequency');
    assert.equal(out.get(X('audioLevel')).channels[1], 0);
    assert.equal(out.get(X('monitorLevel')).channels[1], -10);
    assert.equal(out.get(X('outputType')).channels[5], 'AES');
    assert.equal(out.get(X('modulePresent')).channels[6], false);
    assert.equal(out.get(X('powered')).channels[5], false);
    assert.equal(out.get(X('txModel')).channels[1], 'DPR');
    assert.equal(out.get(X('txName')).channels[4], '', 'no transmitter shown without a link');
    assert.equal(out.get(X('ipAddress')), '192.0.2.60');
    assert.equal(out.get(X('macAddress')), '00:00:5E:00:53:02');
    assert.equal(out.get(X('panelLock')), false);
    const meters = out.get('meters').channels;
    assert.ok(meters[1].rf1 > -107 && meters[1].rf1 < -47);
    assert.equal(meters[1].txOn, true);
    assert.equal(meters[4].txOn, false);
    assert.equal(out.get('battery').channels[1].percent, 90);
    assert.deepEqual(out.get('battery').channels[4], {});
    const freq = profile.properties(d).find((p) => p.id === 'frequency');
    assert.equal(freq.value.min, 537.6, 'the fitted modules set the offered range');
    assert.equal(freq.value.max, 588.775);
  }));

test('every property applies against the simulated frame and reports the read-back', () =>
  withUnit(async (d, fake) => {
    fake.state.mf.transmitterDocked = true;
    await d.open();
    const { out, emit } = recorder();
    const run = (propertyId, value, channelIndex) => profile.apply(d, { propertyId, value, channelIndex }, emit);
    const ch = (key, n) => out.get(X(key))?.channels?.[n];
    const values = {
      deviceName: ['FOH CART', undefined, () => out.get('deviceName') === 'FOH CART'],
      channelName: ['LAV 3', 3, () => out.get('channelName').channels[3] === 'LAV 3'],
      frequency: [540.0124, 1, () => out.get('frequency').channels[1] === 540.0],
      mute: [true, 2, () => out.get('mute').channels[2] === true],
      powered: [false, 4, () => ch('powered', 4) === false],
      smartNr: ['Full', 1, () => ch('smartNr', 1) === 'Full'],
      phase: ['Inverted', 2, () => ch('phase', 2) === 'Inverted'],
      audioLevel: [99, 3, () => ch('audioLevel', 3) === 8],
      monitorLevel: [-99, 1, () => ch('monitorLevel', 1) === -43],
      monitorMute: [true, 3, () => ch('monitorMute', 3) === true],
      txSetName: ['LAV ONE', 1, () => ch('txSetName', 1) === 'LAV ONE'],
      txSetGain: [99, 2, () => ch('txSetGain', 2) === 55],
      txSetSwitch: ['Power', 3, () => ch('txSetSwitch', 3) === 'Power'],
      txSetRolloff: ['150 Hz', 1, () => ch('txSetRolloff', 1) === '150 Hz'],
      txSetPhase: ['Inverted', 1, () => ch('txSetPhase', 1) === 'Inverted'],
      txSetBattery: ['Alkaline', 2, () => ch('txSetBattery', 2) === 'Alkaline'],
      txSetBatteryAlarm: [90.4, 1, () => ch('txSetBatteryAlarm', 1) === 90],
      txSetBacklight: ['5 min', 1, () => ch('txSetBacklight', 1) === '5 min'],
      txSetAutoOn: [true, 1, () => ch('txSetAutoOn', 1) === true],
      txSetPanelLock: [true, 2, () => ch('txSetPanelLock', 2) === true],
      txTransfer: ['Send settings', 1, () => ch('txTransfer', 1) === '—' && /^Send settings: done \d\d:\d\d$/.test(ch('txTransferResult', 1))],
      output12: ['AES', undefined, () => out.get(X('output12')) === 'AES'],
      output34: ['AES', undefined, () => out.get(X('output34')) === 'AES'],
      output56: ['Analog', undefined, () => out.get(X('output56')) === 'Analog'],
      sampleRate: ['96 kHz', undefined, () => out.get(X('sampleRate')) === '96 kHz' && out.get(X('aesSampleRate')) === 96_000],
      aesClock: ['External', undefined, () => out.get(X('aesClock')) === 'External'],
      clockTermination: [true, undefined, () => out.get(X('clockTermination')) === true],
      panelLock: [true, undefined, () => out.get(X('panelLock')) === true],
      lockLevel: ['Password', undefined, () => out.get(X('lockLevel')) === 'Password'],
      lcdBacklight: ['50%', undefined, () => out.get(X('lcdBacklight')) === '50%'],
      antennaPower: ['Antenna B', undefined, () => out.get(X('antennaPower')) === 'Antenna B'],
      baud: ['115200', undefined, () => out.get(X('baud')) === '115200'],
    };
    // the adapter answers allowScan itself
    for (const p of profile.properties().filter((x) => x.access !== 'readOnly' && x.id !== 'allowScan')) {
      const [value, n, check] = values[p.id] ?? assert.fail(`no test value for ${p.id}`);
      await run(p.id, value, n);
      assert.ok(check(), `${p.id} reported its read-back`);
    }
    const s = fake.state;
    assert.equal(s.description, 'FOH CART');
    assert.equal(s.channels[0].rx.index, (540_000 - 537_600) / 25);
    assert.equal(s.channels[2].mainAttn, 0);
    assert.equal(s.channels[0].monitorAttn, 30);
    assert.equal(s.channels[0].rx.attnB, 13);
    assert.equal(s.channels[0].rx.smartNr, 2);
    assert.equal(s.channels[1].tx[1].gain, 55);
    assert.equal(s.channels[0].tx[1].batteryAlarmMin, 90);
    assert.equal(s.channels[0].tx[0].name, 'LAV ONE', 'Send settings carried the staged settings to the transmitter');
    assert.deepEqual(s.mf.outputTypes, [1, 1, 0]);
    assert.equal(s.mf.backlight, 2);
    assert.equal(s.mf.antennaPower, 2);
    assert.equal(s.mf.baud, 115200);
    assert.equal(s.mf.localClock, false);
    // out of the block: clamped to its edge
    await run('frequency', 900, 2);
    assert.equal(out.get('frequency').channels[2], 563.175);
    // no alarm is 0 minutes on the way in and 599 on the wire
    await run('txSetBatteryAlarm', 0, 1);
    assert.equal(ch('txSetBatteryAlarm', 1), 0);
    assert.ok(fake.log.some((l) => /^txbalert\(\*\)=\{599,/.test(l)));
  }));

test('every DR settings section starts collapsed', () => {
  assert.ok(profile.propertyGroups.length > 0);
  assert.deepEqual(profile.propertyGroups.filter((g) => g.collapsed !== true).map((g) => g.id), []);
  const groups = new Set(profile.propertyGroups.map((g) => g.id));
  for (const p of profile.properties()) if (p.group) assert.ok(groups.has(p.group), `${p.id} is in group ${p.group}`);
});

test('staged transmitter settings go out for all six slots, the others as the frame holds them', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[3].tx[1].gain = 30;
    const staged = await d.setTxStaged(2, 'gain', 40);
    assert.ok(fake.log.includes('txgain(*)={22,40,22,30,22,22}'), fake.log.filter((l) => l.startsWith('txgain')).join(' '));
    assert.equal(staged[1].gain, 40);
    await d.setTxStaged(1, 'batteryAlarmMin', 120);
    assert.ok(fake.log.includes('txbalert(*)={119,238,238,238,238,238}'));
    await d.setTxStaged(5, 'autoOn', true);
    assert.ok(fake.log.includes('txautoon(*)={0,0,0,0,1,0}'));
    await d.setTxName(4, 'BOOM TX');
    assert.ok(fake.log.includes('txname(4)="BOOM TX"'));
    assert.equal(d.state.txStaged[3].name, 'BOOM TX');
    await assert.rejects(d.setTxStaged(6, 'gain', 10), /no receiver module/);
    fake.pageFilter = (poll, hex) => (poll === 'polltxset2' ? null : hex);
    await assert.rejects(d.setTxStaged(1, 'gain', 10), /did not answer polltxset2; nothing was changed/);
    assert.ok(!fake.log.includes('txgain(*)={10,40,22,30,22,22}'));
  }));

test('receiver settings are written per slot and read back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const rx = await d.setRx(4, 'phaseInverted', true);
    assert.ok(fake.log.includes('rxphase(4)=1'));
    assert.equal(rx[3].phaseInverted, true);
    await d.setRx(1, 'monitorMute', true);
    assert.ok(fake.log.includes('rxmonmute(1)=1'));
    await d.setRx(2, 'smartNr', 0);
    assert.ok(fake.log.includes('rxsmartnr(2)=0'));
    const mf = await d.setFrame('outputType', 1, 2);
    assert.ok(fake.log.includes('rxaudtype(2)=1'));
    assert.deepEqual(mf.outputTypes, [0, 1, 1]);
    await d.setFrame('sampleRate', 96_000);
    assert.ok(fake.log.includes('samplerate=96000'));
    await d.setFrame('backlight', 1);
    assert.ok(fake.log.includes('lcdbl=1'));
    await assert.rejects(d.setFrame('baud', 1234), /refused "baud=1234"/);
  }));

test('transfers: sending needs a transmitter on the key cable, getting needs the link', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { out, emit } = recorder();
    const run = (value, channelIndex) => profile.apply(d, { propertyId: 'txTransfer', value, channelIndex }, emit).then(() => null, (e) => e);
    let err = await run('Send settings', 1);
    assert.equal(err?.status, 409);
    assert.match(err.message, /key cable: connect it to the KEY port/);
    assert.ok(!fake.log.some((l) => l.startsWith('txsendset')), 'nothing was sent');
    fake.state.mf.transmitterDocked = true;
    assert.equal(await run('Send key', 2), null);
    assert.ok(fake.log.includes('txsendkey(2)'));
    assert.match(out.get(X('txTransferResult')).channels[2], /^Send key: done/);
    assert.equal(await run('Send frequency', 2), null);
    assert.ok(fake.log.includes('txsendfreq(2)'));
    err = await run('Get settings from transmitter', 4);
    assert.match(err?.message ?? '', /no transmitter is linked to slot 4/);
    fake.state.channels[0].tx[0].gain = 33;
    assert.equal(await run('Get settings from transmitter', 1), null);
    assert.ok(fake.log.includes('txsynch(1)'));
    assert.equal(out.get(X('txSetGain')).channels[1], 33, 'the staged settings were read again');
    err = await run('Send settings', 5);
    assert.match(err?.message ?? '', /powered off/);
    fake.transferFails = true;
    err = await run('Send settings', 3);
    assert.equal(err?.status, 409);
    assert.match(err.message, /Send settings on slot 3 failed: check the key cable/);
    assert.match(out.get(X('txTransferResult')).channels[3], /^Send settings: failed/);
    assert.equal(out.get(X('txTransfer')).channels[3], '—');
    assert.equal(await run('—', 3), null, 'the resting option does nothing');
  }));

test('a scan page: the fast block, a big-endian start index, then level bytes', () => {
  const body = Buffer.from([0x01, 0x0e, 10, 20, 30]);
  const page = dr.parseScanPage(hexOf(Buffer.concat([emptyFast(), body])));
  assert.equal(page.start, 270);
  assert.deepEqual(page.levels, [10, 20, 30]);
  assert.equal(page.fast.length, 6);
  assert.deepEqual(dr.scanRange(21), { startKhz: 536_600, stepKhz: 100, points: 276 });
  assert.equal(dr.scanLevelDbm(0), -107);
  assert.equal(dr.scanLevelDbm(200), -57);
  assert.deepEqual(dr.scanSpan([21, 22]), { startKhz: 536_600, stepKhz: 100, points: 532 });
});

test('the scan runs on every powered module, fills one range, and stops', () =>
  withUnit(async (d, fake) => {
    await d.open();
    assert.deepEqual(profile.scan.geometry(d), { startKhz: 536_600, stepKhz: 100, points: 532 });
    assert.equal(profile.scan.geometry(null).startKhz, 469_100, 'before a unit is known: every block');
    await profile.scan.start(d);
    assert.ok(fake.log.includes('rxscaninit(1)=1'));
    assert.ok(!fake.log.includes('rxscaninit(5)=1'), 'the powered-off module is left alone');
    assert.ok(fake.log.includes('rxscan(*)={1,1,1,1,0,0}'));
    assert.equal(fake.state.channels[0].fast.scanning, true);
    let levels;
    for (let i = 0; i < 3; i++) levels = await profile.scan.read(d);
    assert.equal(levels.length, 532);
    const at = (khz) => levels[(khz - 536_600) / 100];
    assert.ok(at(547_900) > -70, `the HOST carrier stands out: ${at(547_900)}`);
    assert.ok(at(545_000) < -90, 'the floor elsewhere');
    await profile.scan.stop(d);
    assert.ok(fake.log.includes('rxscan(*)={0,0,0,0,0,0}'));
    assert.equal(fake.state.channels[0].fast.scanning, false);
    for (const c of fake.state.channels) c.powered = false;
    await d.poll('pollmf');
    await assert.rejects(profile.scan.start(d), (e) => e.status === 409 && /fit and power/.test(e.message));
  }));

test('bad values are a 400', () =>
  withUnit(async (d) => {
    await d.open();
    const { emit } = recorder();
    const bad = async (propertyId, value, channelIndex) => {
      const err = await profile.apply(d, { propertyId, value, channelIndex }, emit).then(() => null, (e) => e);
      assert.ok(err instanceof HttpError && err.status === 400, `${propertyId}=${JSON.stringify(value)} on ${channelIndex}: ${err?.message}`);
    };
    await bad('mute', 'yes', 1);
    await bad('frequency', 'high', 1);
    await bad('frequency', 540, 7);
    await bad('channelName', 12, 1);
    await bad('audioLevel', null, 1);
    await bad('deviceName', 5);
    await bad('nonsense', 1, 1);
    await bad('txSetSwitch', 'Turbo', 1);
    await bad('txTransfer', 'Explode', 1);
    await bad('lcdBacklight', '10%');
    await bad('txSetGain', 'loud', 1);
    await bad('output12', 'Optical');
  }));

// --- a frame that misbehaves -------------------------------------------------

test('a page the frame will not give stops an all-slot write instead of sending guesses', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[3].rx.attnB = 7;
    fake.pageFilter = (poll, hex) => (poll === 'pollrx2' ? null : hex);
    await assert.rejects(d.setMonitorLevel(1, -5), /did not answer pollrx2; nothing was changed/);
    fake.pageFilter = (poll, hex) => (poll === 'pollmf' ? null : hex);
    await assert.rejects(d.setMonitorLevel(1, -5), /did not answer pollmf; nothing was changed/);
    assert.ok(!fake.log.some((l) => /^rx(monattn|attb)\(/.test(l)), 'neither attenuator command was sent');
    assert.equal(fake.state.channels[3].rx.attnB, 7);
    fake.pageFilter = null;
    await d.setMonitorLevel(1, -5);
    assert.ok(fake.log.includes('rxattb(*)={0,0,0,7,0,0}'));
  }));

test('a frame that never gives its frame page still opens, reports, and refuses writes by name', () =>
  withUnit(async (d, fake) => {
    fake.pageFilter = (poll, hex) => (poll === 'pollmf' ? null : hex);
    await d.open();
    assert.equal(d.state.mf, undefined);
    const { out, emit } = recorder();
    profile.reportAll(d, emit);
    assert.equal(out.get('channelName').channels[1], 'HOST');
    const err = await d.setMute(1, true).then(() => null, (e) => e);
    assert.equal(err?.name, 'LecnetError');
    assert.match(err.message, /did not answer pollmf/);
    assert.ok(!fake.log.some((l) => l.startsWith('rxmute')));
  }));

test('a short page is a poll error, and polling carries on', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const failed = new Promise((resolve) => d.once('pollError', resolve));
    fake.pageFilter = (poll, hex) => (poll === 'pollmf' ? hex.slice(0, 2 * (dr.pageBytes('pollmf') - 20)) : hex);
    assert.match((await failed).message, /pollmf page of 324 bytes; expected 344/);
    fake.state.channels[0].rx.name = 'STILL HERE';
    await new Promise((resolve) => d.on('rx', (rx) => rx[0]?.name === 'STILL HERE' && resolve()));
    fake.pageFilter = null;
    fake.state.channels[0].powered = false;
    await new Promise((resolve) => d.on('mf', (mf) => mf.powered[0] === false && resolve()));
  }));

test('a linked transmitter with no battery reading shows no battery level or warning', () => {
  const { out, emit } = recorder();
  const page = dr.parsePage('pollrx1', hexOf(Buffer.concat([
    fastSlot({ link: 1, volts: 0, pct: 0, warn: 1, h: 1, m: 5 }),
    fastSlot({ link: 1, volts: 14, pct: 63, warn: 1 }),
    fastSlot(), fastSlot(), fastSlot(), fastSlot(),
  ])));
  profile.subscribe({ on: (name, fn) => name === 'fast' && fn(page.fast), state: {} }, emit);
  assert.deepEqual(out.get('battery').channels[1], {});
  assert.equal(out.get(X('batteryVolts')).channels[1], '');
  assert.equal(out.get(X('batteryWarning')).channels[1], '');
  assert.equal(out.get(X('batteryTimer')).channels[1], '1:05', 'the timer is still shown');
  assert.equal(out.get(X('link')).channels[1], true);
  assert.deepEqual(out.get('battery').channels[2], { percent: 63, low: true });
  assert.equal(out.get(X('batteryVolts')).channels[2], '1.4');
  assert.equal(out.get(X('batteryWarning')).channels[2], 'Low');
});
