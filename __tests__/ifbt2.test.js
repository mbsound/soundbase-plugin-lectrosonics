// The IFBT2 dialect: page layouts pinned byte by byte, the device driver
// against the simulated unit, and the profile through a stub emit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '@soundbase/plugin-shell';
import * as ifbt2 from '../driver/models/ifbt2.js';
import { Ifbt2Device } from '../driver/models/ifbt2-device.js';
import { FakeIfbt2, defaultState, buildPage } from '../driver/fake/fake-ifbt2.js';
import profile, { reportMain } from '../driver/profiles/ifbt2.js';

const hexOf = (buf) => buf.toString('hex').toUpperCase();
const text = (buf, s, off, width) => {
  buf.fill(0xff, off, off + width);
  Buffer.from(`${s}\0`, 'latin1').subarray(0, width).copy(buf, off);
};

test('poll: 275 bytes at fixed offsets', () => {
  const b = Buffer.alloc(275, 0);
  text(b, 'IFB RACK', 0, 30);
  b.writeInt32LE(521_000, 40);
  b.writeInt32LE(944_200, 44);
  text(b, 'DIRECTOR', 48, 15);
  text(b, 'PRODUCER', 63, 15);
  b[138] = 0x01 | 0x02 | 0x10 | 0x20; // ch1 RF on, ch1 mute, ch2 second pilot block, ch1 clip; ch2 RF off
  b[139] = 0x10 | 0x40; // ch2 clip, front panel locked; ch2 not muted
  b[140] = 0x04 | 0x10; // ch2 phase inverted, ch1 PLL locked
  b[141] = 0; // ch1 compat raw 0 -> IFB
  b.writeInt8(-30, 142);
  b[143] = 3; // ch2 EU hybrid
  b.writeInt8(-120, 144);
  b[150] = 0;
  b[151] = 2;
  b.writeInt16LE(-3, 152);
  b.writeInt8(-12, 154);
  b[155] = 2;
  b.writeInt8(24, 156);
  b[157] = 6;
  b[158] = 4;
  b[159] = 0;
  b[160] = 2 | (6 << 3);
  b[161] = 0x02 | 0x04; // ch2 rx locked, ch1 rx uses tx name
  b.writeInt8(-100, 164);
  b.writeInt8(50, 165);
  b[170] = 0;
  b[171] = 1;
  b.writeInt8(3, 172);
  b.writeInt8(1, 173);
  b.writeInt8(4, 174);
  b.writeInt8(0, 175);
  b.writeInt8(-1, 176);
  b.writeInt8(6, 177);
  b[178] = 255;
  b[179] = 0;
  b[180] = 1;
  b[184] = 2;
  b[185] = 0;
  b[188] = 1;
  b[189] = 0;
  text(b, 'RX ONE', 190, 15);
  text(b, 'RX TWO', 205, 15);
  b[220] = 0;
  b[221] = 6;
  text(b, '470', 222, 4);
  text(b, '944', 226, 4);
  b.writeUInt16BE((250 << 1) | 1, 244); // 250 Hz, on
  b[246] = 81;
  b[247] = 2;
  Buffer.from([192, 0, 2, 1]).copy(b, 250);
  Buffer.from([255, 255, 255, 0]).copy(b, 254);
  Buffer.from([0x00, 0x00, 0x5e, 0x00, 0x53, 0x0a]).copy(b, 258);
  b.writeInt16LE(4080, 264);
  Buffer.from([192, 0, 2, 77]).copy(b, 270);

  const { channels: [c1, c2], frame } = ifbt2.parsePage('poll', hexOf(b));
  assert.equal(frame.description, 'IFB RACK');
  assert.equal(c1.frequencyKhz, 521_000);
  assert.equal(c2.frequencyKhz, 944_200);
  assert.equal(c1.name, 'DIRECTOR');
  assert.equal(c2.name, 'PRODUCER');
  assert.deepEqual([c1.rfOn, c1.mute, c1.clip, c1.secondPilotBlock], [true, true, true, false]);
  assert.deepEqual([c2.rfOn, c2.mute, c2.clip, c2.secondPilotBlock], [false, false, true, true]);
  assert.deepEqual([c1.phaseInverted, c2.phaseInverted, c1.pllLocked, c2.pllLocked], [false, true, true, false]);
  assert.equal(c1.compat, 1);
  assert.equal(c2.compat, 3);
  assert.equal(ifbt2.compatLabel(c2.compat), 'EU Digital Hybrid');
  assert.equal(c1.audioDb, -30, 'the meter byte is whole dB');
  assert.equal(c2.audioDb, -60, 'floored at the bottom of the meter');
  assert.deepEqual([c1.groupTuning, c2.groupTuning], [0, 2]);
  assert.equal(frame.groupCounter, -3);
  assert.deepEqual([c1.trimDb, c1.inputType, c2.trimDb, c2.inputType], [-12, 2, 24, 6]);
  assert.deepEqual([c1.power, c2.power], [4, 0]);
  assert.deepEqual([c1.rolloff, c2.rolloff], [2, 6]);
  assert.deepEqual([c1.rx.panelLock, c2.rx.panelLock, c1.rx.useTxName, c2.rx.useTxName], [false, true, true, false]);
  assert.deepEqual([c1.rx.balance, c2.rx.balance], [-100, 50]);
  assert.deepEqual([c1.rx.boostCorner, c2.rx.boostCorner, c1.rx.boostGain, c2.rx.boostGain], [0, 1, 3, 1]);
  assert.deepEqual([c1.rx.preGain, c2.rx.preGain, c1.rx.limiter, c2.rx.limiter], [4, 0, -1, 6]);
  assert.equal(frame.scanCounter, 255);
  assert.deepEqual([c1.rx.battery, c2.rx.battery, c1.rx.backlight, c2.rx.backlight, c1.rx.meterMode, c2.rx.meterMode], [0, 1, 2, 0, 1, 0]);
  assert.deepEqual([c1.rx.name, c2.rx.name], ['RX ONE', 'RX TWO']);
  assert.deepEqual([c1.rx.type, c2.rx.type, c1.rx.block, c2.rx.block], [0, 6, '470', '944']);
  assert.deepEqual(frame.tone, { on: true, frequencyHz: 250, level: 81, supported: true });
  assert.equal(frame.backlight, 2);
  assert.equal(frame.panelLock, true);
  assert.equal(frame.dhcp, false);
  assert.equal(frame.gateway, '192.0.2.1');
  assert.equal(frame.netmask, '255.255.255.0');
  assert.equal(frame.mac, '00:00:5E:00:53:0A');
  assert.equal(frame.tcpPort, 4080);
  assert.equal(frame.ip, '192.0.2.77');
});

test('poll: compat raw 1 is IFB; a tone frequency of 0 means no test tone', () => {
  const b = Buffer.alloc(275, 0);
  b[141] = 1;
  b[143] = 2;
  b.writeUInt16BE((1000 << 1) | 0, 244);
  let page = ifbt2.parsePage('poll', hexOf(b));
  assert.equal(page.channels[0].compat, 1);
  assert.equal(ifbt2.compatLabel(page.channels[1].compat), 'NU Digital Hybrid');
  assert.deepEqual(page.frame.tone, { on: false, frequencyHz: 1000, level: 0, supported: true });
  b.writeUInt16BE(0, 244);
  page = ifbt2.parsePage('poll', hexOf(b));
  assert.equal(page.frame.tone.supported, false);
});

test('poll: the audio meter byte is dB below full scale, one per step', () => {
  const b = Buffer.alloc(275, 0);
  b.writeInt8(-1, 142);
  b.writeInt8(-59, 144);
  let page = ifbt2.parsePage('poll', hexOf(b));
  assert.deepEqual(page.channels.map((c) => c.audioDb), [-1, -59]);
  b.writeInt8(0, 142);
  b.writeInt8(-61, 144);
  page = ifbt2.parsePage('poll', hexOf(b));
  assert.deepEqual(page.channels.map((c) => c.audioDb), [0, -60]);
});

test('a short poll page throws', () => {
  assert.throws(() => ifbt2.parsePage('poll', hexOf(Buffer.alloc(274))), /too short/);
});

test('pollug: 304 bytes, big-endian entries in 25 kHz units, FFFF empty, sorted', () => {
  const b = Buffer.alloc(304, 0xff);
  b.writeUInt16BE(480_000 / 25, 0);
  b.writeUInt16BE(470_100 / 25, 2);
  b.writeUInt16BE(480_000 / 25, 4);
  b.writeUInt16BE(600_000 / 25, 64);
  text(b, 'MAIN', 256, 8);
  text(b, 'B', 264, 8);
  text(b, '', 272, 8);
  text(b, '', 280, 8);
  b.fill(0, 288, 304);
  const groups = ifbt2.parsePage('pollug', hexOf(b));
  assert.deepEqual(groups[0], { id: 'U', name: 'MAIN', frequencies: [470_100, 480_000] });
  assert.deepEqual(groups[1], { id: 'V', name: 'B', frequencies: [600_000] });
  assert.deepEqual(groups[3].frequencies, []);
});

test('every simulated page has the length the layout says', () => {
  const s = defaultState();
  for (const poll of ['poll', 'pollug']) assert.equal(buildPage(poll, s).length / 2, ifbt2.pageBytes(poll), poll);
});

test('tables: power by variant, tuning by receiver block and type', () => {
  assert.deepEqual(ifbt2.powerLevels('IFBT2.0').map((p) => p.code), [0, 1, 2, 3, 4]);
  assert.deepEqual(ifbt2.powerLevels('IFBT2.0/E01').map((p) => p.code), [0, 1, 2]);
  assert.deepEqual(ifbt2.powerLevels('IFBT2.0/E06').map((p) => p.code), [0, 1, 2]);
  assert.deepEqual(ifbt2.powerLevels('IFBT2.0/E07').map((p) => p.code), [0, 1, 2, 3]);
  assert.deepEqual(ifbt2.powerLevels('IFBT2.0/E02').map((p) => p.code), [0, 1, 2, 3, 4]);
  assert.equal(ifbt2.normalizeBand('B1'), 'B1');
  assert.equal(ifbt2.normalizeBand('A2B1'), 'A1');
  let t = ifbt2.tuning({ rxBlock: '20', rxType: 6, band: 'A1' });
  assert.deepEqual([t.minKhz, t.maxKhz, t.stepKhz], [512_000, 537_575, 25]);
  t = ifbt2.tuning({ rxBlock: '470', rxType: 0, band: 'A1' });
  assert.deepEqual([t.minKhz, t.maxKhz, t.stepKhz], [470_100, 495_600, 100]);
  assert.equal(ifbt2.snapFrequency(480_049, t), 480_000);
  assert.equal(ifbt2.snapFrequency(600_000, t), 495_600, 'clamped into the block');
  t = ifbt2.tuning({ rxBlock: 'VHF', rxType: 2, band: 'VHF' });
  assert.equal(t.stepKhz, 175);
  assert.equal(ifbt2.snapFrequency(174_400, t), 174_450, 'VHF steps count from the block start');
  t = ifbt2.tuning({ rxBlock: '??', rxType: 2, band: 'B1' });
  assert.deepEqual([t.block, t.minKhz, t.maxKhz], ['B1', 537_600, 614_375]);
});

// --- the driver against the simulated unit ----------------------------------

async function withUnit(fn, state) {
  const fake = new FakeIfbt2(state);
  const port = await fake.start();
  const d = new Ifbt2Device({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 } });
  try {
    await fn(d, fake);
  } finally {
    d.close();
    await fake.stop();
  }
}

test('open() identifies the unit, asks its band, and reads both pages', () =>
  withUnit(async (d, fake) => {
    const identity = await d.open();
    assert.deepEqual(identity, { model: 'IFBT2.0', serial: '0000002', firmware: '2.0.03', hardware: 'IFBT2-1' });
    assert.equal(d.band, 'A1');
    assert.equal(d.state.main.channels[0].name, 'DIRECTOR');
    assert.equal(d.state.main.frame.description, 'DIRECTOR IFB');
    assert.equal(d.state.ug[0].frequencies[0], 470_100);
    assert.ok(fake.log.includes('band ?'));
  }));

test('a unit that is not an IFBT2 is refused by name', async () => {
  const s = defaultState();
  s.id = 'DSQD';
  await withUnit(async (d) => {
    await assert.rejects(d.open(), /is a DSQD, not an IFBT2/);
  }, s);
});

test('a variant answers to its own id', async () => {
  const s = defaultState();
  s.id = 'IFBT2.0/E01';
  await withUnit(async (d) => {
    await d.open();
    assert.deepEqual(d.powerLevels.map((p) => p.label), ['10 mW', '25 mW', '50 mW']);
  }, s);
});

test('a per-channel write is read back from a fresh page', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const page = await d.setChannel(2, 'frequencyKhz', 520_025);
    assert.equal(page.channels[1].frequencyKhz, 520_025);
    assert.equal(fake.state.channels[1].frequencyKhz, 520_025);
    assert.ok(fake.log.includes('txrffreq(2)=520025'));
  }));

test('group tuning sends both channels, the other with its current value', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].groupTuning = 3;
    await d.poll('poll');
    const page = await d.setArray(2, 'groupTuning', 1);
    assert.ok(fake.log.includes('txgrptun(*)={3,1}'));
    assert.deepEqual(page.channels.map((c) => c.groupTuning), [3, 1]);
  }));

test('a refused write is an error, and the unit keeps its value', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await assert.rejects(d.setChannel(1, 'frequencyKhz', 700_000), /refused/);
    assert.equal(fake.state.channels[0].frequencyKhz, 521_000);
    await assert.rejects(d.setChannel(1, 'power', 9), /refused/);
  }));

test('a name with a quote never reaches the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setChannel(1, 'name', 'SAY "HI"'), /cannot contain/);
    await assert.rejects(d.setDescription('BACK\\SLASH'), /cannot contain/);
    assert.equal(fake.log.length, before);
  }));

test('test tone settings are unit-wide and read back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    let page = await d.setTone('tone', true);
    assert.ok(fake.log.includes('tone=1'));
    assert.equal(page.frame.tone.on, true);
    page = await d.setTone('toneFrequency', 250);
    assert.equal(page.frame.tone.frequencyHz, 250);
    page = await d.setTone('toneLevel', 143);
    assert.equal(page.frame.tone.level, 143);
  }));

test('polling keeps the picture current, fetches changed groups, and announces a lost connection', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].name = 'CHANGED';
    await new Promise((resolve) => d.on('main', (p) => p.channels[0].name === 'CHANGED' && resolve()));
    fake.state.groups[1].frequencies = [520_000];
    fake.state.frame.groupCounter += 1;
    await new Promise((resolve) => d.on('ug', (ug) => ug[1].frequencies[0] === 520_000 && resolve()));
    const lost = new Promise((resolve) => d.once('lost', resolve));
    fake.dropClients();
    assert.match((await lost).message, /closed the connection/);
  }));

test('a unit that refuses its groups page is still polled for the main page', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.refusedPages.add('pollug');
    fake.state.frame.groupCounter += 1;
    await new Promise((resolve) => d.on('main', () => d.groupsChanged && resolve()));
    fake.state.channels[0].name = 'STILL READ';
    await new Promise((resolve) => d.on('main', (p) => p.channels[0].name === 'STILL READ' && resolve()));
    assert.equal(d.groupsChanged, true);
    fake.refusedPages.clear();
    fake.state.groups[2].frequencies = [530_000];
    await new Promise((resolve) => d.on('ug', (ug) => ug[2].frequencies[0] === 530_000 && resolve()));
    assert.equal(d.groupsChanged, false);
  }));

test('group tuning without a page to take the other channel from is an error, not a crash', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.filter((l) => l.startsWith('txgrptun')).length;
    d.state = {};
    fake.refusedPages.add('poll');
    await assert.rejects(d.setArray(1, 'groupTuning', 2), (err) => err.name === 'LecnetError');
    assert.equal(fake.log.filter((l) => l.startsWith('txgrptun')).length, before);
  }));

// --- the profile ------------------------------------------------------------

function stubEmit() {
  const state = new Map();
  const emit = (key, value) => state.set(key, value);
  return { state, emit };
}

test('every property binds a declared state key, and every layout bind is declared', () => {
  const declared = new Set(profile.manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
  for (const p of profile.properties()) assert.ok(declared.has(p.stateBinding.key), p.id);
  const { layout } = profile.manifest.product;
  for (const n of [...layout.channel, ...layout.device]) {
    if (!n.bind) continue;
    const root = n.bind.startsWith('x.') ? n.bind : n.bind.split('.')[0];
    assert.ok(declared.has(root), n.bind);
  }
  assert.equal(profile.manifest.product.model.id, 'ifbt2');
  assert.deepEqual(profile.manifest.product.traits, { isTransmitter: true, isIem: true, isRackDevice: true, channelCount: 2 });
});

const X = (k) => `x.lectrosonics.${k}`;
const SAMPLE = {
  deviceName: ['FOH IFB', (s) => s.get('deviceName') === 'FOH IFB'],
  channelName: ['TALENT', (s) => s.get('channelName').channels[1] === 'TALENT', 1],
  frequency: [525.0124, (s) => s.get('frequency').channels[1] === 525.0, 1],
  mute: [true, (s) => s.get('mute').channels[1] === true, 1],
  rfEnabled: [false, (s) => s.get(X('rfEnabled')).channels[1] === false, 1],
  rfPower: ['250 mW', (s) => s.get(X('rfPower')).channels[1] === '250 mW', 1],
  mode: ['NU Digital Hybrid', (s) => s.get(X('mode')).channels[2] === 'NU Digital Hybrid', 2],
  groupTuning: ['W', (s) => s.get(X('groupTuning')).channels[2] === 'W', 2],
  inputType: ['AES3', (s) => s.get(X('inputType')).channels[1] === 'AES3', 1],
  inputTrim: [40, (s) => s.get(X('inputTrim')).channels[1] === 24, 1],
  rolloff: ['150 Hz', (s) => s.get(X('rolloff')).channels[1] === '150 Hz', 1],
  phase: ['Inverted', (s) => s.get(X('phase')).channels[2] === 'Inverted', 2],
  testToneEnabled: [true, (s) => s.get(X('testToneEnabled')) === true],
  testToneFrequency: ['250 Hz', (s) => s.get(X('testToneFrequency')) === '250 Hz'],
  testToneLevel: ['-42 dB', (s) => s.get(X('testToneLevel')) === '-42 dB'],
  groupEntryU: ['03 · 488.350 MHz', (s) => s.get('frequency').channels[1] === 488.35 && s.get(X('groupEntry')).channels[1] === '', 1],
  groupEntryV: ['02 · 483.950 MHz', (s) => s.get('frequency').channels[1] === 483.95, 1],
  groupUName: ['MAIN', (s) => s.get(X('groupUName')) === 'MAIN'],
  groupUList: ['470.1, 480', (s) => s.get(X('groupUList')) === '470.100, 480.000'],
  groupVName: ['B', (s) => s.get(X('groupVName')) === 'B'],
  groupVList: ['600', (s) => s.get(X('groupVList')) === '600.000'],
  groupWName: ['WEST', (s) => s.get(X('groupWName')) === 'WEST'],
  groupWList: ['512.6; 530', (s) => s.get(X('groupWList')) === '512.600, 530.000'],
  groupXName: ['X', (s) => s.get(X('groupXName')) === 'X'],
  groupXList: ['', (s) => s.get(X('groupXList')) === ''],
  lcdBrightness: ['50%', (s) => s.get(X('lcdBrightness')) === '50%'],
  panelLock: [true, (s) => s.get(X('panelLock')) === true],
  receiverBlock: ['19', (s) => s.get(X('receiverBlock')).channels[2] === '19', 2],
  receiverType: ['IFBR1C', (s) => s.get(X('receiverType')).channels[2] === 'IFBR1C' && s.get(X('receiverBlock')).channels[2] === 'A1', 2],
  secondPilotBlock: [true, (s) => s.get(X('secondPilotBlock')).channels[2] === true, 2],
  receiverBacklight: ['5 minutes', (s) => s.get(X('receiverBacklight')).channels[1] === '5 minutes', 1],
  receiverBalance: [-150, (s) => s.get(X('receiverBalance')).channels[1] === -100, 1],
  receiverBattery: ['Alkaline', (s) => s.get(X('receiverBattery')).channels[1] === 'Alkaline', 1],
  receiverHfCorner: ['5 kHz', (s) => s.get(X('receiverHfCorner')).channels[1] === '5 kHz', 1],
  receiverHfGain: ['+9 dB', (s) => s.get(X('receiverHfGain')).channels[1] === '+9 dB', 1],
  receiverLimiter: ['Off', (s) => s.get(X('receiverLimiter')).channels[1] === 'Off', 1],
  receiverMeterMode: ['Post-mix', (s) => s.get(X('receiverMeterMode')).channels[1] === 'Post-mix', 1],
  receiverOwnName: ['TALENT 2', (s) => s.get(X('receiverOwnName')).channels[1] === 'TALENT 2', 1],
  receiverPanelLock: [true, (s) => s.get(X('receiverPanelLock')).channels[1] === true, 1],
  receiverPreGain: ['+12 dB', (s) => s.get(X('receiverPreGain')).channels[1] === '+12 dB', 1],
  receiverUseTxName: [false, (s) => s.get(X('receiverUseTxName')).channels[1] === false, 1],
};
const ACTIONS = new Set(['irSync']);
const writable = (props) => props.filter((p) => p.access !== 'readOnly' && !ACTIONS.has(p.id));

test('every property applies against the unit and reports the read-back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { state, emit } = stubEmit();
    profile.reportAll(d, emit);
    assert.equal(state.get(X('band')), 'A1');
    assert.equal(state.get('frequency').channels[1], 521);
    const ids = writable(profile.properties(d)).map((p) => p.id);
    assert.deepEqual(ids.sort(), Object.keys(SAMPLE).sort(), 'the test covers every property');
    for (const id of ids) {
      const [value, check, channelIndex] = SAMPLE[id];
      state.clear();
      await profile.apply(d, { propertyId: id, value, ...(channelIndex ? { channelIndex } : {}) }, emit);
      assert.ok(check(state), `${id} read back`);
    }
    assert.equal(fake.state.channels[0].trimDb, 24, 'clamped');
  }));

test('bad values give 400; a hybrid mode for an IFB receiver is refused', () =>
  withUnit(async (d) => {
    await d.open();
    const { emit } = stubEmit();
    const bad = [
      { propertyId: 'rfPower', channelIndex: 1, value: '5 W' },
      { propertyId: 'mute', channelIndex: 1, value: 'yes' },
      { propertyId: 'frequency', channelIndex: 3, value: 520 },
      { propertyId: 'inputTrim', channelIndex: 1, value: 'loud' },
      { propertyId: 'testToneFrequency', value: '440 Hz' },
      { propertyId: 'nonsense', value: 1 },
    ];
    for (const c of bad) {
      await assert.rejects(profile.apply(d, c, emit), (err) => err instanceof HttpError && err.status === 400, c.propertyId);
    }
    await assert.rejects(profile.apply(d, { propertyId: 'mode', channelIndex: 1, value: 'EU Digital Hybrid' }, emit), (err) => err instanceof HttpError && err.status === 409);
  }));

test('power options follow the variant', async () => {
  const s = defaultState();
  s.id = 'IFBT2.0/E07';
  await withUnit(async (d) => {
    await d.open();
    const power = profile.properties(d).find((p) => p.id === 'rfPower');
    assert.deepEqual(power.value.options, ['10 mW', '25 mW', '50 mW', '100 mW']);
  }, s);
});

test('the meter follows the audio whether or not RF is on, and sits at the floor when muted', () => {
  const page = ifbt2.parsePage('poll', buildPage('poll', defaultState()));
  const [c1, c2] = page.channels;
  Object.assign(c1, { rfOn: false, mute: false, audioDb: -12, clip: true });
  Object.assign(c2, { rfOn: true, mute: true, audioDb: -7, clip: true });
  const { state, emit } = stubEmit();
  reportMain(emit, page);
  const m = state.get('meters').channels;
  assert.deepEqual([m[1].af, m[1].afPeak, m[1].txOn], [-12, true, false]);
  assert.deepEqual([m[2].af, m[2].afPeak, m[2].txOn], [-60, false, true]);
  assert.deepEqual(state.get(X('audioClip')).channels, { 1: true, 2: false });
});

test('the simulated unit sends its audio level in dB, RF on or off', () => {
  const s = defaultState();
  s.channels[0].rfOn = false;
  s.channels[0].audioRaw = -20;
  assert.equal(Buffer.from(buildPage('poll', s), 'hex').readInt8(142), -20);
  assert.equal(ifbt2.parsePage('poll', buildPage('poll', s)).channels[0].audioDb, -20);
});

test('the frequency setting reaches as far as a receiver block that runs past the band', async () => {
  const s = defaultState();
  s.band = 'B1';
  s.channels[0].rx = { ...s.channels[0].rx, type: 1, block: '606' };
  s.channels[0].frequencyKhz = 608_000;
  s.channels[1].rx = { ...s.channels[1].rx, type: 2, block: 'B1' };
  s.channels[1].frequencyKhz = 541_600;
  await withUnit(async (d, fake) => {
    await d.open();
    const f = profile.properties(d).find((p) => p.id === 'frequency');
    assert.deepEqual([f.value.min, f.value.max], [537.6, 631.5]);
    const { state, emit } = stubEmit();
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 1, value: 631.5 }, emit);
    assert.equal(fake.state.channels[0].frequencyKhz, 631_500);
    assert.equal(state.get('frequency').channels[1], 631.5);
  }, s);
});

test('reporting before anything has been read emits no undefined value', () => {
  const { state, emit } = stubEmit();
  profile.reportAll({ state: {}, features: {} }, emit);
  for (const [key, value] of state) assert.notEqual(value, undefined, key);
  assert.equal(state.get(X('band')), '');
  assert.ok(profile.properties({ state: {}, features: {} }).length > 0);
});

test('every IFBT2 settings section starts collapsed, and every grouped setting has its section', () => {
  assert.deepEqual(profile.propertyGroups.filter((g) => g.collapsed !== true).map((g) => g.id), []);
  const groups = new Set(profile.propertyGroups.map((g) => g.id));
  for (const p of profile.properties()) if (p.group) assert.ok(groups.has(p.group), `${p.id} is in group ${p.group}`);
});

test('receiver settings are for an M2R or M2RA; an IFB receiver is refused with the reason', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit } = stubEmit();
    await profile.apply(d, { propertyId: 'receiverPreGain', channelIndex: 1, value: '+6 dB' }, emit);
    assert.ok(fake.log.includes('rxpregain(1)=2'));
    await profile.apply(d, { propertyId: 'receiverLimiter', channelIndex: 1, value: '-6 dBFS' }, emit);
    assert.ok(fake.log.includes('rxaflim(1)=2'));
    await assert.rejects(profile.apply(d, { propertyId: 'receiverPreGain', channelIndex: 2, value: '+6 dB' }, emit), (e) => e.status === 409 && /M2R or M2RA/.test(e.message));
    const preGain = profile.properties(d).find((p) => p.id === 'receiverPreGain');
    assert.deepEqual(preGain.visibleWhen, { property: 'receiverType', in: ['M2R', 'M2RA'] });
  }));

test('a receiver type that cannot use the block moves it, and the frequency follows into range', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit, state } = stubEmit();
    // channel 2: an Other receiver on block 20 (512.000-537.575 MHz)
    await profile.apply(d, { propertyId: 'receiverType', channelIndex: 2, value: 'IFBR1A' }, emit);
    assert.equal(fake.state.channels[1].rx.type, 0);
    assert.equal(fake.state.channels[1].rx.block, '20', 'block 20 is one an IFBR1A uses on A1');
    await profile.apply(d, { propertyId: 'receiverBlock', channelIndex: 2, value: '470' }, emit);
    const t = ifbt2.tuning({ rxBlock: '470', rxType: 0, band: 'A1' });
    assert.ok(ifbt2.onGrid(fake.state.channels[1].frequencyKhz, t), 'the frequency was brought into block 470 on its 100 kHz grid');
    assert.equal(state.get('frequency').channels[2], fake.state.channels[1].frequencyKhz / 1000);
    await assert.rejects(profile.apply(d, { propertyId: 'receiverBlock', channelIndex: 2, value: '606' }, emit), (e) => e.status === 409 && /uses block/.test(e.message));
    const types = profile.properties(d).find((p) => p.id === 'receiverType').value.options;
    assert.deepEqual(types, ['IFBR1A', 'IFBR1A/E01', 'IFBR1B', 'IFBR1C', 'M2R', 'M2RA', 'Other']);
  }));

test('IR sync follows the receiver type: all four for an M2R, frequencies for an Other, none for an IFBR1B', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit, state } = stubEmit();
    await profile.apply(d, { propertyId: 'irSync', channelIndex: 1, value: 'Get all' }, emit);
    assert.ok(fake.log.includes('rxir(1)=3'));
    assert.equal(state.get(X('receiverOwnName')).channels[1], 'FROM RX');
    assert.match(state.get(X('irSyncResult')).channels[1], /^Get all: done \d\d:\d\d$/);
    await assert.rejects(profile.apply(d, { propertyId: 'irSync', channelIndex: 2, value: 'Send all' }, emit), (e) => e.status === 409 && /Send frequency and Get frequency/.test(e.message));
    await profile.apply(d, { propertyId: 'irSync', channelIndex: 2, value: 'Send frequency' }, emit);
    assert.ok(fake.log.includes('rxir(2)=0'));
    fake.irFails = true;
    await assert.rejects(profile.apply(d, { propertyId: 'irSync', channelIndex: 1, value: 'Send all' }, emit), (e) => e.status === 409 && /hold the receiver/.test(e.message));
    fake.state.channels[1].rx.type = 2;
    await d.poll('poll');
    await assert.rejects(profile.apply(d, { propertyId: 'irSync', channelIndex: 2, value: 'Send frequency' }, emit), (e) => e.status === 409);
  }));

test('the group entry a channel is on shows as U-03; editing a group rewrites it on the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit, state } = stubEmit();
    await profile.apply(d, { propertyId: 'groupTuning', channelIndex: 1, value: 'U' }, emit);
    await profile.apply(d, { propertyId: 'groupEntryU', channelIndex: 1, value: '04 · 496.725 MHz' }, emit);
    assert.equal(state.get(X('groupChannel')).channels[1], 'U-04');
    await profile.apply(d, { propertyId: 'groupUList', value: '470.100, 488.350' }, emit);
    assert.deepEqual(fake.state.groups[0].frequencies, [470_100, 488_350]);
    assert.equal(state.get(X('groupChannel')).channels[1], 'U --', 'off the list now');
    await assert.rejects(profile.apply(d, { propertyId: 'groupUList', value: 'abc' }, emit), (e) => e.status === 400);
  }));

test('a scan a receiver sent by IR is read in pages of 499 over A1B1, once per new scan', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const first = await d.readIrScan();
    assert.equal(first.levels.length, 1463);
    assert.deepEqual(fake.log.filter((l) => l.startsWith('scandata')), ['scandata(0,499)? $', 'scandata(499,499)? $', 'scandata(998,465)? $']);
    const n = fake.log.length;
    await d.readIrScan();
    assert.equal(fake.log.slice(n).filter((l) => l.startsWith('scandata')).length, 0);
    fake.state.frame.scanCounter = 255;
    await d.poll('poll');
    assert.equal(await d.readIrScan(), null);
    assert.equal(profile.scan.passive, true);
  }));
