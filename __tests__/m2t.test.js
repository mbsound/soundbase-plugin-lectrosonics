// The M2T dialect: the page layout pinned byte by byte, the device driver
// against the simulated unit, and the profile through a stub emit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '@soundbase/plugin-shell';
import * as m2t from '../driver/models/m2t.js';
import { M2tDevice } from '../driver/models/m2t-device.js';
import { FakeM2t, defaultState, buildPage } from '../driver/fake/fake-m2t.js';
import profile, { reportChannels } from '../driver/profiles/m2t.js';
import { X } from '../driver/profiles/common.js';

const hexOf = (buf) => Buffer.from(buf).toString('hex').toUpperCase();
const putStr = (buf, text, at, width) => {
  buf.fill(0xff, at, at + width);
  Buffer.from(`${text}\0`, 'latin1').copy(buf, at);
};

/** A full poll2 page (248 bytes), written by hand at the documented offsets. */
function handPage({ flagsE = true, masterVolume = true } = {}) {
  const len = 219 - (masterVolume ? 0 : 2) + (flagsE ? 1 : 0) + 28;
  const p = Buffer.alloc(len, 0);
  putStr(p, 'IEM RACK 2', 0, 30);
  p.writeInt32LE(512_125, 40);
  p.writeInt32LE(600_000, 44);
  putStr(p, 'MON A', 48, 15);
  putStr(p, 'MON B', 63, 15);
  putStr(p, 'A1', 78, 15);
  putStr(p, 'A2', 93, 15);
  putStr(p, 'B1', 108, 15);
  putStr(p, 'B2', 123, 15);
  p[138] = 0b0010_1011; // ch A RF on, A1 mute, A1 Dante, A1 clip
  p[139] = 0b1100_0010; // B2 mute, frame panel lock, DHCP
  p[140] = 0b0101_0110; // A2 and B1 phase, ch A locked, beltpack has key
  p[141] = 1; // key policy Standard
  // meters: half-dB steps, 40 at full scale
  p.writeInt8(20, 142); // A1 -10 dBFS
  p.writeInt8(-11, 143); // A2 -25.5 dBFS
  p.writeInt8(40, 144); // B1 0 dBFS
  p.writeInt8(-80, 145); // B2 -60 dBFS, the bottom of the meter
  p.writeInt8(28, 146); // A1 peak hold -6 dBFS
  p[150] = 1;
  p[153] = 1;
  p.writeInt8(-5, 154);
  p.writeInt8(3, 157);
  p[158] = 2;
  p[159] = 0;
  p[160] = 0b0100_0101; // beltpack A locked, A uses tx name, A mono
  p[161] = 80;
  p.writeInt8(-25, 164);
  p.writeInt8(4, 174); // B pre-gain +12 dB
  p.writeInt8(-1, 175); // A limiter off
  p.writeInt8(6, 176); // B limiter -18 dBFS
  p[177] = 255;
  p[178] = 0;
  p[179] = 1;
  p[180] = 0b1001_0000; // ch A compat 1, ch B compat 2
  let o = 181;
  if (masterVolume) {
    p[181] = 70;
    p[182] = 55;
    o = 183;
  }
  p[o + 2] = 4; // mix mode A Custom
  p[o + 3] = 5; // mix mode B Swap
  putStr(p, 'PACK A', o + 6, 15);
  putStr(p, 'PACK B', o + 21, 15);
  o += 36;
  if (flagsE) p[o++] = 0b0010_1001; // A battery alert, A and B LEDs always off
  p[o] = 3; // backlight
  Buffer.from([192, 0, 2, 1]).copy(p, o + 3);
  Buffer.from([255, 255, 255, 0]).copy(p, o + 7);
  Buffer.from([0x00, 0x00, 0x5e, 0x00, 0x53, 0x99]).copy(p, o + 11);
  p.writeUInt16LE(4080, o + 17);
  Buffer.from([192, 0, 2, 77]).copy(p, o + 23);
  assert.equal(o + 28, len);
  return p;
}

test('poll2: the full layout at fixed offsets', () => {
  const page = handPage();
  assert.equal(page.length, m2t.pageBytes(), '248 bytes');
  const { channels, beltpacks, frame } = m2t.parsePage('poll2', hexOf(page), { id: 'M2T', firmware: '4.1.00' });
  const [A, B] = channels;
  assert.equal(A.frequencyKhz, 512_125);
  assert.equal(B.frequencyKhz, 600_000);
  assert.equal(A.name, 'MON A');
  assert.equal(A.rfOn, true);
  assert.equal(B.rfOn, false);
  assert.equal(A.pllLock, true);
  assert.equal(B.pllLock, false);
  assert.equal(A.powerIndex, 2);
  assert.equal(A.compat, 1);
  assert.equal(B.compat, 2);
  assert.deepEqual(A.inputs[0], { name: 'A1', mute: true, type: 1, clip: true, phaseInverted: false, meterDb: -10, peakHoldDb: -6, level: 1, trim: -5 });
  assert.equal(A.inputs[1].meterDb, -25.5);
  assert.equal(A.inputs[1].phaseInverted, true);
  assert.equal(B.inputs[0].meterDb, 0);
  assert.equal(B.inputs[1].meterDb, m2t.METER_FLOOR_DB);
  assert.equal(m2t.METER_FLOOR_DB, -60);
  assert.equal(B.inputs[0].phaseInverted, true);
  assert.equal(B.inputs[1].mute, true);
  assert.equal(B.inputs[1].level, 1);
  assert.equal(B.inputs[1].trim, 3);
  assert.equal(beltpacks[0].panelLock, true);
  assert.equal(beltpacks[0].useTxName, true);
  assert.equal(beltpacks[0].earpieceMono, true);
  assert.equal(beltpacks[0].width, 80);
  assert.equal(beltpacks[1].balance, -25);
  assert.equal(m2t.preGainDb(beltpacks[1].preGain), 12);
  assert.equal(m2t.limiterLabel(beltpacks[0].limiter), 'Off');
  assert.equal(m2t.limiterLabel(beltpacks[1].limiter), '-18 dBFS');
  assert.equal(beltpacks[1].batteryType, 1);
  assert.equal(beltpacks[0].masterVolume, 70);
  assert.equal(beltpacks[1].masterVolume, 55);
  assert.equal(beltpacks[0].mixMode, 4);
  assert.equal(beltpacks[1].mixMode, 5);
  assert.equal(beltpacks[0].name, 'PACK A');
  assert.equal(beltpacks[1].name, 'PACK B');
  assert.equal(beltpacks[0].batteryAlert, true);
  assert.equal(beltpacks[0].ledMode, 2);
  assert.equal(beltpacks[1].ledMode, 2);
  assert.equal(frame.description, 'IEM RACK 2');
  assert.equal(frame.panelLock, true);
  assert.equal(frame.dhcp, true);
  assert.equal(frame.rxHasKey, true);
  assert.equal(frame.keyPolicy, 1);
  assert.equal(frame.backlight, 3);
  assert.equal(frame.gateway, '192.0.2.1');
  assert.equal(frame.netmask, '255.255.255.0');
  assert.equal(frame.mac, '00:00:5E:00:53:99');
  assert.equal(frame.tcpPort, 4080);
  assert.equal(frame.ip, '192.0.2.77');
  assert.deepEqual(frame.layout, { masterVolume: true, flagsE: true });
});

test('poll: no flags E byte, the network tail one byte earlier', () => {
  const page = handPage({ flagsE: false });
  assert.equal(page.length, 247);
  const { beltpacks, frame } = m2t.parsePage('poll', hexOf(page), { id: 'M2T', firmware: '4.1.00' });
  assert.equal(frame.ip, '192.0.2.77');
  assert.equal(frame.backlight, 3);
  assert.equal(beltpacks[0].batteryAlert, null);
  assert.equal(frame.layout.flagsE, false);
});

test('firmware before 2.0.01 has no master-volume bytes; before 4.0.00 no compat or key policy', () => {
  const page = handPage({ flagsE: false, masterVolume: false });
  assert.equal(page.length, 245);
  const { channels, beltpacks, frame } = m2t.parsePage('poll', hexOf(page), { id: 'M2T', firmware: '1.9.00' });
  assert.equal(beltpacks[0].masterVolume, null);
  assert.equal(beltpacks[0].mixMode, 4);
  assert.equal(beltpacks[1].name, 'PACK B');
  assert.equal(frame.ip, '192.0.2.77');
  assert.equal(channels[0].compat, 0, 'compat bits ignored before 4.0.00');
  assert.equal(frame.keyPolicy, null);
  assert.equal(frame.rxHasKey, null);
});

test('M2T-X: key policy always read; flags D, master volume and upper beltpack bits ignored', () => {
  const { channels, beltpacks, frame } = m2t.parsePage('poll2', hexOf(handPage()), { id: 'M2T-X/E01', firmware: '3.0.00' });
  assert.equal(channels[0].compat, null);
  assert.equal(beltpacks[0].volumeLock, null);
  assert.equal(beltpacks[0].masterVolume, null);
  assert.equal(beltpacks[0].earpieceMono, null);
  assert.equal(beltpacks[0].mixMode, 4, 'later bytes keep their offsets');
  assert.equal(frame.keyPolicy, 1);
  assert.equal(frame.ip, '192.0.2.77');
});

test('M2T-X before 2.0.01: two spare bytes where a current unit has three', () => {
  // 180 and 181 are spare; the LCD timeout starts at 182
  const page = Buffer.concat([handPage({ flagsE: false, masterVolume: false }).subarray(0, 181), Buffer.from([0]), handPage({ flagsE: false, masterVolume: false }).subarray(181)]);
  assert.equal(page.length, 246);
  assert.equal(m2t.pageBytes({ masterVolume: false, flagsE: false, x: true }), 246);
  const { beltpacks, frame } = m2t.parsePage('poll', hexOf(page), { id: 'M2T-X', firmware: '1.9.00' });
  assert.equal(beltpacks[0].mixMode, 4);
  assert.equal(beltpacks[1].mixMode, 5);
  assert.equal(beltpacks[0].name, 'PACK A');
  assert.equal(beltpacks[0].masterVolume, null);
  assert.equal(frame.keyPolicy, 1, 'key policy read whatever the firmware');
  assert.equal(frame.ip, '192.0.2.77');
  assert.throws(() => m2t.parsePage('poll', hexOf(page.subarray(0, 245)), { id: 'M2T-X', firmware: '1.9.00' }), /too short/);
});

test('a page shorter than its layout is refused', () => {
  assert.throws(() => m2t.parsePage('poll', hexOf(handPage().subarray(0, 240))), /too short/);
});

test('every simulated page has the length the layout says', () => {
  const s = defaultState();
  assert.equal(buildPage('poll2', s).length / 2, m2t.pageBytes({ flagsE: true }));
  assert.equal(buildPage('poll', s).length / 2, m2t.pageBytes({ flagsE: false }));
  s.version = '1.5.00';
  assert.equal(buildPage('poll', s).length / 2, m2t.pageBytes({ masterVolume: false, flagsE: false }));
  s.id = 'M2T-X';
  assert.equal(buildPage('poll', s).length / 2, m2t.pageBytes({ masterVolume: false, flagsE: false, x: true }));
  s.version = '4.1.02';
  assert.equal(buildPage('poll2', s).length / 2, m2t.pageBytes({ x: true }));
  assert.equal(m2t.pageBytes({ x: true }), m2t.pageBytes());
});

test('the simulated meter byte is half-dB steps with 40 at full scale', () => {
  const s = defaultState();
  s.channels[0].inputs[0].meterDb = -12.5;
  s.channels[1].inputs[1].meterDb = 0;
  const page = Buffer.from(buildPage('poll2', s), 'hex');
  assert.equal(page.readInt8(142), 15);
  assert.equal(page.readInt8(143), 0, '-20 dBFS');
  assert.equal(page.readInt8(145), 40);
  assert.equal(m2t.parsePage('poll2', buildPage('poll2', s)).channels[0].inputs[0].meterDb, -12.5);
});

test('variants: tuning limits, power tables, blocks', () => {
  assert.deepEqual({ ...m2t.tuningOf('M2T', 'A1B1') }, { block: 'A1B1', minKhz: 470_100, maxKhz: 607_975, stepKhz: 25 });
  assert.equal(m2t.tuningOf('M2T/E01', '').maxKhz, 614_375);
  assert.equal(m2t.tuningOf('M2T/E02', 'A1B1').minKhz, 470_150);
  assert.equal(m2t.tuningOf('M2T/E02', 'A1B1').maxKhz, 614_325);
  assert.deepEqual({ ...m2t.tuningOf('M2T-X/E06', 'B1C1') }, { block: 'A2B1', minKhz: 520_000, maxKhz: 614_375, stepKhz: 25 });
  assert.deepEqual({ ...m2t.tuningOf('M2T/E01', 'B1C1') }, { block: 'B1C1', minKhz: 537_600, maxKhz: 691_175, stepKhz: 25 });
  assert.deepEqual(m2t.powerLevelsOf('M2T/E06'), ['10 mW', '50 mW', '100 mW']);
  assert.deepEqual(m2t.powerLevelsOf('M2T-X'), ['10 mW', '25 mW', '50 mW']);
  assert.equal(m2t.compareVersions('2.2.10', '2.2.9'), 1);
  assert.equal(m2t.compareVersions('4.0.00', '4.0'), 0);
  assert.equal(m2t.featuresOf('M2T-X', '3.2.04').bandQuery, false);
  assert.equal(m2t.featuresOf('M2T', '2.2.10').bandQuery, true);
});

// --- the driver against the simulated unit ----------------------------------

async function withUnit(fn, state) {
  const fake = new FakeM2t(state);
  const port = await fake.start();
  const d = new M2tDevice({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 } });
  try {
    await fn(d, fake);
  } finally {
    d.close();
    await fake.stop();
  }
}

test('open() identifies the unit, asks its band and reads the page', () =>
  withUnit(async (d, fake) => {
    const identity = await d.open();
    assert.deepEqual(identity, { model: 'M2T', serial: '0000021', firmware: '4.1.02', hardware: 'M2T-2' });
    assert.ok(fake.log.includes('band ?'));
    assert.equal(d.features.band, 'A1B1');
    assert.equal(d.features.poll2, true);
    assert.equal(d.state.channels[0].name, 'DRUMS MIX');
    assert.equal(d.state.frame.description, 'IEM RACK 1');
    assert.equal(d.state.beltpacks[0].batteryAlert, true);
  }));

test('a unit that refuses poll2 is polled with poll from then on', () => {
  const s = defaultState();
  s.poll2 = false;
  return withUnit(async (d, fake) => {
    await d.open();
    assert.equal(d.features.poll2, false);
    assert.equal(d.state.frame.ip, '192.0.2.41');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(fake.log.filter((l) => l === 'poll2? $').length, 1, 'poll2 asked once');
    assert.ok(fake.log.filter((l) => l === 'poll? $').length > 1);
  }, s);
});

test('an M2T-X/E06 on old firmware: no band query, A2B1 tuning, its own power table', () => {
  const s = defaultState();
  s.id = 'M2T-X/E06';
  s.version = '3.1.00';
  s.channels.forEach((c) => (c.frequencyKhz = 560_000));
  return withUnit(async (d, fake) => {
    await d.open();
    assert.ok(!fake.log.includes('band ?'));
    assert.equal(d.tuning.minKhz, 520_000);
    assert.deepEqual([...d.powerLevels], ['10 mW', '50 mW', '100 mW']);
    assert.equal(d.state.channels[0].compat, null);
    await assert.rejects(d.setChannel(1, 'compat', 1), /does not report its compatibility mode/);
  }, s);
});

test('a unit that is not an M2T is refused by name', async () => {
  const s = defaultState();
  s.id = 'DSQD';
  await withUnit(async (d) => {
    await assert.rejects(d.open(), /is a DSQD, not an M2T/);
  }, s);
});

test('a per-channel write is read back from a fresh page', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const ev = await d.setChannel(2, 'frequencyKhz', 600_000);
    assert.equal(ev.channels[1].frequencyKhz, 600_000);
    assert.equal(fake.state.channels[1].frequencyKhz, 600_000);
    assert.ok(fake.log.includes('txrffreq(2)=600000'));
  }));

test('a per-input write uses (ch,in); input names take a space after the comma', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const ev = await d.setInput(2, 1, 'trim', -3);
    assert.ok(fake.log.includes('txaftrim(2,1)=-3'));
    assert.equal(ev.channels[1].inputs[0].trim, -3);
    const named = await d.setInput(1, 2, 'name', 'CLICK');
    assert.ok(fake.log.includes('txafname(1, 2)="CLICK"'));
    assert.equal(named.channels[0].inputs[1].name, 'CLICK');
  }));

test('the channel mute sends all four inputs, the other channel at its current values', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[1].inputs[1].mute = true;
    await d.poll('poll2');
    const ev = await d.setChannelMute(1, true);
    assert.ok(fake.log.includes('txafmute(*,*)={1,1,0,1}'));
    assert.deepEqual(ev.channels.flatMap((c) => c.inputs.map((i) => i.mute)), [true, true, false, true]);
  }));

test('a refused write is an error, and the unit keeps its value', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await assert.rejects(d.setChannel(1, 'frequencyKhz', 700_000), /refused/);
    assert.equal(fake.state.channels[0].frequencyKhz, 518_500);
    await assert.rejects(d.setChannel(1, 'powerIndex', 3), /refused/);
  }));

test('a name with a quote never reaches the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setChannel(1, 'name', 'SAY "HI"'), /cannot contain/);
    await assert.rejects(d.setInput(1, 1, 'name', 'BACK\\SLASH'), /cannot contain/);
    await assert.rejects(d.setDescription('A "RACK"'), /cannot contain/);
    assert.equal(fake.log.length, before);
  }));

test('polling keeps the picture current and announces a lost connection', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].inputs[0].clip = true;
    fake.state.channels[1].rfOn = false;
    await new Promise((resolve) => d.on('channels', (c) => c[0].inputs[0].clip && !c[1].rfOn && resolve()));
    const lost = new Promise((resolve) => d.once('lost', resolve));
    fake.dropClients();
    assert.match((await lost).message, /closed the connection/);
  }));

// --- the profile through a stub emit ------------------------------------------

function stubEmit() {
  const seen = new Map();
  const emit = (key, value) => seen.set(key, value);
  return { emit, seen };
}

const VALID = {
  deviceName: 'MON WORLD',
  channelName: 'SIDE FILL',
  frequency: 555.5074,
  mute: true,
  rfEnabled: false,
  rfPower: '10 mW',
  mode: 'DCHX',
  input1Name: 'PLAYBACK',
  input2Name: 'TALK',
  input1Mute: true,
  input2Mute: true,
  input1Type: 'Dante',
  input2Type: 'Dante',
  input1Level: '-10 dBV',
  input2Level: '-10 dBV',
  input1Trim: 9,
  input2Trim: -2,
  input1Phase: 'Inverted',
  input2Phase: 'Inverted',
  beltpackName: 'IEM PACK',
  beltpackUseTxName: false,
  beltpackMixMode: 'Custom',
  beltpackVolume1: 120,
  beltpackVolume2: 40,
  beltpackBalance: -150,
  beltpackWidth: 55,
  beltpackPreGain: '+18 dB',
  beltpackLimiter: 'Off',
  beltpackHfCorner: '5 kHz',
  beltpackHfGain: '+9 dB',
  beltpackMeterMode: 'Post-mix',
  beltpackMasterVolume: 33,
  beltpackVolumeLock: true,
  beltpackTaper: 'Linear',
  beltpackEarpiece: 'Mono',
  beltpackBatteryType: 'Rechargeable',
  beltpackBatteryAlert: false,
  beltpackLedMode: 'Always off',
  beltpackLcdTimeout: '5 seconds',
  beltpackLocked: true,
  panelLock: true,
  lcdBrightness: '50%',
  keyType: 'Shared',
  flexSlot: 1,
  flexName: 'LEAD VOX',
  flexFrequency: 518.51,
  flexCompat: 'D2',
  flexMixMode: 'Swap L/R',
  flexPreGain: '+6 dB',
  flexLimiter: '-12 dBFS',
  flexHfCorner: '7 kHz',
  flexHfGain: '+3 dB',
  flexBalance: 150,
  flexWidth: 80,
  flexMeterMode: 'Post-mix',
  flexTaper: 'Linear',
};

/** Properties that run an action rather than hold a value: tested on their own. */
const ACTIONS = new Set(['irSync', 'keyAction', 'flexAction']);

/** What each property reports after it is applied to channel 2. */
const EXPECT = {
  deviceName: ['deviceName', 'MON WORLD'],
  channelName: ['channelName', 'SIDE FILL'],
  frequency: ['frequency', 555.5],
  mute: ['mute', true],
  rfEnabled: [X('rfEnabled'), false],
  rfPower: [X('rfPower'), '10 mW'],
  mode: [X('mode'), 'DCHX'],
  input1Name: [X('input1Name'), 'PLAYBACK'],
  input2Name: [X('input2Name'), 'TALK'],
  input1Mute: [X('input1Mute'), true],
  input2Mute: [X('input2Mute'), true],
  input1Type: [X('input1Type'), 'Dante'],
  input2Type: [X('input2Type'), 'Dante'],
  input1Level: [X('input1Level'), '-10 dBV'],
  input2Level: [X('input2Level'), '-10 dBV'],
  input1Trim: [X('input1Trim'), 5],
  input2Trim: [X('input2Trim'), -2],
  input1Phase: [X('input1Phase'), 'Inverted'],
  input2Phase: [X('input2Phase'), 'Inverted'],
  beltpackName: [X('beltpackName'), 'IEM PACK'],
  beltpackUseTxName: [X('beltpackUseTxName'), false],
  beltpackMixMode: [X('beltpackMixMode'), 'Custom'],
  beltpackVolume1: [X('beltpackVolume1'), 100],
  beltpackVolume2: [X('beltpackVolume2'), 40],
  beltpackBalance: [X('beltpackBalance'), -100],
  beltpackWidth: [X('beltpackWidth'), 55],
  beltpackPreGain: [X('beltpackPreGain'), '+18 dB'],
  beltpackLimiter: [X('beltpackLimiter'), 'Off'],
  beltpackHfCorner: [X('beltpackHfCorner'), '5 kHz'],
  beltpackHfGain: [X('beltpackHfGain'), '+9 dB'],
  beltpackMeterMode: [X('beltpackMeterMode'), 'Post-mix'],
  beltpackMasterVolume: [X('beltpackMasterVolume'), 33],
  beltpackVolumeLock: [X('beltpackVolumeLock'), true],
  beltpackTaper: [X('beltpackTaper'), 'Linear'],
  beltpackEarpiece: [X('beltpackEarpiece'), 'Mono'],
  beltpackBatteryType: [X('beltpackBatteryType'), 'Rechargeable'],
  beltpackBatteryAlert: [X('beltpackBatteryAlert'), false],
  beltpackLedMode: [X('beltpackLedMode'), 'Always off'],
  beltpackLcdTimeout: [X('beltpackLcdTimeout'), '5 seconds'],
  beltpackLocked: [X('beltpackLocked'), true],
  panelLock: [X('panelLock'), true],
  lcdBrightness: [X('lcdBrightness'), '50%'],
  keyType: [X('keyPolicy'), 'Shared'],
  flexSlot: [X('flexSlot'), 1],
  flexName: [X('flexName'), 'LEAD VOX'],
  flexFrequency: [X('flexFrequency'), 518.5],
  flexCompat: [X('flexCompat'), 'D2'],
  flexMixMode: [X('flexMixMode'), 'Swap L/R'],
  flexPreGain: [X('flexPreGain'), '+6 dB'],
  flexLimiter: [X('flexLimiter'), '-12 dBFS'],
  flexHfCorner: [X('flexHfCorner'), '7 kHz'],
  flexHfGain: [X('flexHfGain'), '+3 dB'],
  flexBalance: [X('flexBalance'), 100],
  flexWidth: [X('flexWidth'), 80],
  flexMeterMode: [X('flexMeterMode'), 'Post-mix'],
  flexTaper: [X('flexTaper'), 'Linear'],
};

const writable = (props) => props.filter((p) => p.access !== 'readOnly' && !ACTIONS.has(p.id));

test('every property binds a declared state key, and the layout binds only declared keys', () => {
  const declared = new Set(profile.manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
  for (const p of profile.properties()) assert.ok(declared.has(p.stateBinding.key), `${p.id} -> ${p.stateBinding.key}`);
  const { layout } = profile.manifest.product;
  for (const n of [...layout.channel, ...layout.device]) {
    const root = n.bind.startsWith('x.') ? n.bind : n.bind.split('.')[0];
    if (root === 'connection') continue;
    assert.ok(declared.has(root), n.bind);
  }
  assert.deepEqual(Object.keys(VALID).sort(), [...new Set(writable(profile.properties()).map((p) => p.id))].sort(), 'every property is exercised');
});

test('the four inputs are named for the channel they feed: A1, A2 on channel 1, B1, B2 on channel 2', () => {
  const props = profile.properties();
  const label = (id, ch) => props.find((p) => p.id === id && p.channelIndex === ch)?.label;
  assert.equal(label('input1Name', 1), 'Input A1 name');
  assert.equal(label('input2Name', 1), 'Input A2 name');
  assert.equal(label('input1Name', 2), 'Input B1 name');
  assert.equal(label('input2Trim', 2), 'Input B2 trim');
  const emitted = new Map();
  reportChannels((k, v) => emitted.set(k, v), defaultState().channels.map(() => ({
    frequencyKhz: 512000, name: 'X', compat: 0, rfOn: true, pllLock: true, powerIndex: 0,
    inputs: [{ meterDb: -20, clip: false, mute: false }, { meterDb: -20, clip: true, mute: false }],
  })));
  assert.deepEqual(emitted.get('x.lectrosonics.input1Label').channels, { 1: 'A1', 2: 'B1' });
  assert.deepEqual(emitted.get('x.lectrosonics.input2Label').channels, { 1: 'A2', 2: 'B2' });
  assert.deepEqual(emitted.get('x.lectrosonics.audioClip').channels, { 1: true, 2: true }, 'one clip light for either input');
  const meters = profile.manifest.product.layout.channel.filter((n) => n.type === 'meter');
  assert.deepEqual(meters.map((n) => n.labelFrom.bind), ['x.lectrosonics.input1Label', 'x.lectrosonics.input2Label']);
});

test('the input level is offered only while the input is analog; trim stays for Dante', () => {
  for (const p of profile.properties().filter((x) => /^input[12](Level|Trim)$/.test(x.id))) {
    const n = p.id[5];
    if (p.id.endsWith('Level')) assert.deepEqual(p.visibleWhen, { property: `input${n}Type`, in: ['Analog'] });
    else assert.equal(p.visibleWhen, undefined);
  }
});

test('every property applies against the unit and reports the read-back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const props = profile.properties(d);
    assert.equal(props.find((p) => p.id === 'frequency').value.max, 607.975);
    for (const p of writable(props)) {
      const { emit, seen } = stubEmit();
      const command = { propertyId: p.id, value: VALID[p.id], ...(p.scope === 'channel' ? { channelIndex: 2 } : {}) };
      await profile.apply(d, command, emit);
      const [key, want] = EXPECT[p.id];
      const got = seen.get(key);
      assert.deepEqual(p.scope === 'channel' ? got?.channels?.[2] : got, want, p.id);
    }
    assert.equal(fake.state.channels[1].frequencyKhz, 555_500);
    assert.equal(fake.state.channels[1].inputs[0].trim, 5, 'trim clamped to +5');
  }));

test('reportAll gives the whole card', () =>
  withUnit(async (d) => {
    await d.open();
    const { emit, seen } = stubEmit();
    profile.reportAll(d, emit);
    assert.equal(seen.get(X('rfBand')), 'A1B1');
    assert.equal(seen.get('deviceName'), 'IEM RACK 1');
    assert.equal(seen.get(X('ipAddress')), '192.0.2.41');
    assert.equal(seen.get(X('keyPolicy')), 'Universal');
    assert.deepEqual(seen.get('frequency').channels, { 1: 518.5, 2: 530.25 });
    const m = seen.get('meters').channels[1];
    assert.equal(m.af, -20);
    assert.equal(m.afR, -20);
    assert.equal(m.txOn, true);
    assert.equal(seen.get(X('beltpackLimiter')).channels[1], '-9 dBFS');
  }));

test('a muted input reports the bottom of the meter', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].inputs[1].mute = true;
    fake.state.channels[1].inputs[0].meterDb = -6;
    await d.poll('poll2');
    const { emit, seen } = stubEmit();
    profile.reportAll(d, emit);
    const m = seen.get('meters').channels;
    assert.equal(m[1].af, -20);
    assert.equal(m[1].afR, -60);
    assert.equal(m[2].af, -6);
  }));

test('bad values are a 400', () =>
  withUnit(async (d) => {
    await d.open();
    const bad = [
      { propertyId: 'rfPower', channelIndex: 1, value: '1 W' },
      { propertyId: 'mute', channelIndex: 1, value: 'yes' },
      { propertyId: 'frequency', channelIndex: 3, value: 520 },
      { propertyId: 'frequency', channelIndex: 1, value: 'high' },
      { propertyId: 'input1Trim', channelIndex: 1, value: null },
      { propertyId: 'input2Level', channelIndex: 1, value: '+20 dBu' },
      { propertyId: 'channelName', channelIndex: 1, value: 42 },
      { propertyId: 'nonsense', channelIndex: 1, value: 1 },
    ];
    for (const command of bad) {
      await assert.rejects(profile.apply(d, command, () => {}), (err) => err instanceof HttpError && err.status === 400, JSON.stringify(command));
    }
  }));

test('every M2T settings section starts collapsed', () => {
  assert.ok(profile.propertyGroups.length > 0);
  assert.deepEqual(profile.propertyGroups.filter((g) => g.collapsed !== true).map((g) => g.id), []);
  const groups = new Set(profile.propertyGroups.map((g) => g.id));
  for (const p of profile.properties()) if (p.group) assert.ok(groups.has(p.group), `${p.id} is in group ${p.group}`);
});

test('beltpack settings are written per channel; the mix volumes per side', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await d.setBeltpack(1, 'mixMode', 3);
    assert.ok(fake.log.includes('rxmixmode(1)=3'));
    await d.setMixVolume(2, 1, 64);
    assert.ok(fake.log.includes('rxaudvol(2,1)=64'));
    assert.deepEqual(fake.state.channels[1].beltpack.mixVolume, [64, 100]);
    await d.setBeltpack(1, 'preGain', m2t.preGainFromLabel('-6 dB'));
    assert.equal(fake.state.channels[0].beltpack.preGain, -2);
    await d.setBeltpack(2, 'limiter', m2t.limiterFromLabel('-12 dBFS'));
    assert.equal(fake.state.channels[1].beltpack.limiter, 4);
    await assert.rejects(d.setBeltpack(1, 'name', 'A "QUOTE"'), /quotes/);
  }));

test('an M2T-X offers no master volume, volume lock, taper or earpiece; old firmware no Off limiter or +15/+18 pre-gain', () =>
  withUnit(
    async (d) => {
      await d.open();
      const ids = new Set(profile.properties(d).map((p) => p.id));
      for (const id of ['beltpackMasterVolume', 'beltpackVolumeLock', 'beltpackTaper', 'beltpackEarpiece']) assert.ok(!ids.has(id), id);
      await assert.rejects(d.setBeltpack(1, 'volumeLock', true), /no beltpack volumeLock/);
      const limiter = profile.properties(d).find((p) => p.id === 'beltpackLimiter').value.options;
      assert.ok(!limiter.includes('Off'));
      const preGain = profile.properties(d).find((p) => p.id === 'beltpackPreGain').value.options;
      assert.equal(preGain.at(-1), '+12 dB');
    },
    { ...defaultState(), id: 'M2T-X', version: '1.9.00' },
  ));

test('IR sync: each action is rxir(ch)=n, waits out the busy reply, and a failure is a 409 with the reason', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit, seen } = stubEmit();
    const options = profile.properties(d).find((p) => p.id === 'irSync').value.options;
    assert.deepEqual(options, ['—', 'Send frequency', 'Send all', 'Get frequency', 'Get all', 'Send key']);
    await profile.apply(d, { propertyId: 'irSync', channelIndex: 2, value: 'Get all' }, emit);
    assert.ok(fake.log.includes('rxir(2)=3'));
    assert.ok(fake.log.filter((l) => l === 'irok?').length >= 2, 'asked until the transfer finished');
    assert.equal(seen.get(X('beltpackName')).channels[2], 'FROM PACK', 'the beltpack settings come back');
    assert.match(seen.get(X('irSyncResult')).channels[2], /^Get all: done \d\d:\d\d$/);
    assert.equal(seen.get(X('irSync')).channels[2], '—');

    fake.irFails = true;
    await assert.rejects(profile.apply(d, { propertyId: 'irSync', channelIndex: 1, value: 'Send all' }, emit), (e) => e instanceof HttpError && e.status === 409);
    assert.match(seen.get(X('irSyncResult')).channels[1], /^Send all: failed/);

    await profile.apply(d, { propertyId: 'irSync', channelIndex: 1, value: 'Send key' }, emit);
    assert.ok(fake.log.includes('irsendkey'));
  }));

test('encryption: key type, create and wipe; Universal has no key to act on', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit, seen } = stubEmit();
    await assert.rejects(profile.apply(d, { propertyId: 'keyAction', value: 'Create key' }, emit), (e) => e.status === 409 && /Universal/.test(e.message));
    await profile.apply(d, { propertyId: 'keyType', value: 'Standard' }, emit);
    assert.equal(fake.state.frame.keyPolicy, 1);
    assert.equal(seen.get(X('keyStatus')), 'No key: create one');
    await profile.apply(d, { propertyId: 'keyAction', value: 'Create key' }, emit);
    assert.equal(seen.get(X('keyStatus')), 'Key stored');
    assert.match(seen.get(X('keyResult')), /^Create key: done/);
    await profile.apply(d, { propertyId: 'keyAction', value: 'Wipe key' }, emit);
    assert.equal(fake.state.frame.rxHasKey, false);
    assert.ok(fake.log.filter((l) => l === 'kpolicy=1').length === 2, 'wiping resends the key type');
    await profile.apply(d, { propertyId: 'keyType', value: 'Volatile' }, emit);
    await profile.apply(d, { propertyId: 'keyAction', value: 'Create key' }, emit);
    assert.equal(seen.get(X('keyStatus')), 'Key held until power-off');
  }));

test('a scan a receiver sent by IR is read in pages of 500 over the block, once per new scan', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const geo = d.irScan;
    assert.deepEqual(geo, { command: 'scandata2', startKhz: 469_100, stepKhz: 100, points: 1463 });
    const first = await d.readIrScan();
    assert.equal(first.levels.length, 1463);
    assert.deepEqual(fake.log.filter((l) => l.startsWith('scandata2')), ['scandata2(0,500)? $', 'scandata2(500,500)? $', 'scandata2(1000,463)? $']);
    // channel 1 sits at 518.5 MHz: point (518500 - 469100) / 100
    assert.ok(m2t.scanLevelDbm(first.levels[494]) > -70, 'a carrier at the channel frequency');
    const reads = fake.log.length;
    await d.readIrScan();
    assert.equal(fake.log.filter((l, i) => i >= reads && l.startsWith('scandata2')).length, 0, 'the same scan is not read twice');
    fake.state.frame.scanCounter = 255;
    await d.readBack();
    assert.equal(await d.readIrScan(), null, 'no scan held');
    const { emit, seen } = stubEmit();
    profile.reportAll(d, emit);
    assert.equal(seen.get(X('irScanStatus')), 'No scan received');
  }));

test('before firmware 2.2.13 a received scan is read with scandata over A1B1', () => {
  assert.deepEqual(m2t.irScanOf('B1C1', '2.2.10'), { command: 'scandata', startKhz: 469_100, stepKhz: 100, points: 1463 });
  assert.deepEqual(m2t.irScanOf('B1C1', '2.2.13'), { command: 'scandata2', startKhz: 536_600, stepKhz: 100, points: 1556 });
});

const flexApply = (d, propertyId, value, emit) => profile.apply(d, { propertyId, value }, emit);

test('FlexList: entries are edited one at a time; the next number past the end adds one', () =>
  withUnit(async (d) => {
    await d.open();
    const { emit, seen } = stubEmit();
    await flexApply(d, 'flexAction', 'Clear the list', emit);
    assert.equal(seen.get(X('flexSummary')), '0 of 24: Empty');
    assert.match(seen.get(X('flexEntryStatus')), /^New entry 1/);
    await flexApply(d, 'flexName', 'DRUMMER', emit);
    assert.equal(seen.get(X('flexEntryStatus')), 'Entry 1 of 1: needs a name and a frequency');
    await flexApply(d, 'flexFrequency', 512.6, emit);
    assert.equal(seen.get(X('flexEntryStatus')), 'Entry 1 of 1');
    await flexApply(d, 'flexSlot', 9, emit);
    assert.equal(seen.get(X('flexSlot')), 2, 'clamped to the next new entry');
    await flexApply(d, 'flexName', 'BASS', emit);
    await flexApply(d, 'flexFrequency', 530, emit);
    await assert.rejects(flexApply(d, 'flexName', 'DRUMMER', emit), (e) => e.status === 409 && /already in the list/.test(e.message));
    await assert.rejects(flexApply(d, 'flexName', 'BA"SS', emit), (e) => e.status === 400);
    assert.equal(seen.get(X('flexSummary')), '2 of 24: 1 DRUMMER 512.600 · 2 BASS 530.000');
    await flexApply(d, 'flexSlot', 1, emit);
    assert.equal(seen.get(X('flexName')), 'DRUMMER', 'choosing an entry shows its fields');
    await flexApply(d, 'flexAction', 'Remove this entry', emit);
    assert.equal(seen.get(X('flexSummary')), '1 of 24: 1 BASS 530.000');
    assert.match(seen.get(X('flexResult')), /^Removed entry 1:/);
    await flexApply(d, 'flexAction', "Add this M2T's channels", emit);
    assert.equal(seen.get(X('flexSummary')), '3 of 24: 1 BASS 530.000 · 2 DRUMS MIX 518.500 · 3 VOX MIX 530.250');
  }));

test('FlexList: sent through the IR tunnel entry by entry, and the tunnel is always closed', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const { emit, seen } = stubEmit();
    await flexApply(d, 'flexAction', 'Clear the list', emit);
    await assert.rejects(flexApply(d, 'flexAction', 'Send to the beltpack at the IR port', emit), (e) => e.status === 409 && /empty/.test(e.message));
    await flexApply(d, 'flexAction', "Add this M2T's channels", emit);
    await flexApply(d, 'flexSlot', 2, emit);
    await flexApply(d, 'flexCompat', 'HDM', emit);
    await flexApply(d, 'flexLimiter', 'Off', emit);
    await flexApply(d, 'flexTaper', 'Linear', emit);
    await flexApply(d, 'flexAction', 'Send to the beltpack at the IR port', emit);
    assert.match(seen.get(X('flexResult')), /^Sent 2 entries: done/);
    const log = fake.log;
    assert.equal(log[log.indexOf('tunnel=3') + 1], 'flexclear');
    assert.equal(log.at(-1), 'tunnel=0');
    assert.deepEqual(fake.flexReceived.map((e) => [e.index, e.name, e.mhz, e.linkmode]), [[1, 'DRUMS MIX', 518.5, 'DUET'], [2, 'VOX MIX', 530.25, 'HDM']]);
    assert.equal(fake.flexReceived[1].thresh, -1);
    assert.equal(fake.flexReceived[1].taper, 1);
    assert.ok(log.slice(log.indexOf('flexbegin=-2')).slice(0, 14).join('|') === 'flexbegin=-2|name="VOX MIX"|mhz=530.25|mixmode=0|width=100|pregain=0|balance=0|hfcorner=1|hfboost=1|thresh=-1|metmod=0|taper=1|linkmode="HDM"|flexcommit');

    // a refused entry fails the send, and the tunnel still closes
    fake.flexFailsAt = 2;
    await assert.rejects(flexApply(d, 'flexAction', 'Send to the beltpack at the IR port', emit), (e) => e.status === 409 && /Sync Flex/.test(e.message));
    assert.equal(fake.tunnel, false);
    assert.match(seen.get(X('flexResult')), /failed/);
    // firmware with no tunnel says so
    fake.flexFailsAt = null;
    fake.noTunnel = true;
    await assert.rejects(flexApply(d, 'flexAction', 'Send to the beltpack at the IR port', emit), /4\.0\.03/);
    // polling carries on afterwards
    const before = fake.log.length;
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(fake.log.slice(before).some((l) => l.startsWith('poll')), 'polling resumed');
  }));

test('FlexList: kept on disk per unit in the plugin data directory', async () => {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const store = await import('../driver/flexlist-store.js');
  const dir = mkdtempSync(join(tmpdir(), 'flex-'));
  const was = process.env.SB_PLUGIN_DATA_DIR;
  process.env.SB_PLUGIN_DATA_DIR = dir;
  store.resetCache();
  try {
    store.setList('serial:1', [{ name: 'ONE', frequencyKhz: 512_610 }]);
    store.resetCache();
    const back = store.getList('serial:1');
    assert.equal(back[0].name, 'ONE');
    assert.equal(back[0].frequencyKhz, 512_600, 'snapped to 25 kHz');
    assert.deepEqual(store.getList('serial:2'), []);
    assert.ok(JSON.parse(readFileSync(join(dir, 'flexlists.json'), 'utf8'))['serial:1']);
  } finally {
    if (was == null) delete process.env.SB_PLUGIN_DATA_DIR;
    else process.env.SB_PLUGIN_DATA_DIR = was;
    store.resetCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
