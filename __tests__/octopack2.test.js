// The OctoPack2 dialect: page layouts pinned byte by byte, the device driver
// against the simulated unit, and the profile through a stub emit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '@soundbase/plugin-shell';
import * as op from '../driver/models/octopack2.js';
import { OctoPack2Device } from '../driver/models/octopack2-device.js';
import { FakeOctoPack2, defaultState, buildPage } from '../driver/fake/fake-octopack2.js';
import profile from '../driver/profiles/octopack2.js';

const hexOf = (bytes) => Buffer.from(bytes).toString('hex').toUpperCase();
const keyOf = (k) => (typeof k === 'string' ? k : k.key);

/** One channel's 10-byte fast record, written out at the documented offsets. */
function fastChannel({ flags = 0, rssi = 0, audio = 0, timer = 0, volts = 0, pct = 0 } = {}) {
  const b = Buffer.alloc(op.FAST_CH_BYTES);
  b.writeUInt16LE(flags, 0);
  b.writeInt16LE(rssi, 2);
  b.writeInt16LE(audio, 4);
  b.writeInt16LE(timer, 6);
  b[8] = volts;
  b[9] = pct;
  return b;
}

/** The 88-byte fast block: eight records, then four module counters. */
function fastBlock(records = [], counters = [0, 0, 0, 0]) {
  const chans = Array.from({ length: 8 }, (_, i) => records[i] ?? fastChannel());
  const c = Buffer.alloc(8);
  counters.forEach((v, m) => c.writeInt16LE(v, m * 2));
  return Buffer.concat([...chans, c]);
}

/** A string field: text, 0x00, 0xFF fill. */
function strField(text, width) {
  const b = Buffer.alloc(width, 0xff);
  Buffer.from(text, 'latin1').copy(b);
  if (text.length < width) b[text.length] = 0;
  return b;
}

test('the fast block: 10 bytes per channel, then four module counters', () => {
  // bits: diversity 2, PLL, link, pilot tone, phase, present, powered, scanning, warn=5, talkback
  const flags = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0040 | 0x0080 | 0x0100 | 0x0200 | (5 << 11) | 0x8000;
  const ch3 = fastChannel({ flags, rssi: 255, audio: 18_426, timer: 125, volts: 150, pct: 63 });
  const hex = hexOf(fastBlock([fastChannel(), fastChannel(), ch3], [3, -1, 0, 7]));
  assert.equal(hex.length / 2, op.FAST_BYTES);
  const { fast, groupCounters, body } = op.parsePage('pollrx', hex);
  assert.equal(body, null);
  assert.deepEqual(groupCounters, [3, -1, 0, 7]);
  const f = fast[2];
  assert.equal(f.diversity, 2);
  assert.equal(f.pllLock, true);
  assert.equal(f.link, true);
  assert.equal(f.pilotTone, true);
  assert.equal(f.pilotBypass, false, 'bit 5');
  assert.equal(f.phaseInverted, true, 'bit 6');
  assert.equal(f.present, true, 'bit 7');
  assert.equal(f.powered, true, 'bit 8');
  assert.equal(f.scanning, true, 'bit 9');
  assert.equal(f.detecting, false, 'bit 10');
  assert.equal(f.battLow, true, 'bit 11');
  assert.equal(f.battCritical, false, 'bit 12');
  assert.equal(f.battWorst, true, 'bit 13');
  assert.equal(f.talkbackActive, true, 'bit 15');
  assert.equal(f.rssiRaw, 255);
  assert.equal(f.rssiPercent, 100);
  assert.equal(f.rfDbm, op.RSSI_DBM.ceiling);
  assert.equal(f.audioDb, 0, 'the reference level is 0 dB');
  assert.equal(f.batteryTimerMin, 125);
  assert.equal(f.batteryVolts, 1.5, '150 x 10 mV');
  assert.equal(f.batteryPercent, 63);
  assert.equal(fast[0].present, false);
  assert.equal(fast[0].diversity, 1);
});

test('audio scaling: floor, log span, and the clip zone', () => {
  assert.equal(op.audioDb(0), -40);
  assert.equal(op.audioDb(-5), -40);
  assert.equal(op.audioDb(1843), -20);
  assert.equal(op.audioDb(20_000), 1);
  assert.equal(op.audioDb(30_000), 5);
});

test('pollrx: 48 bytes per channel after the fast block, frequency as a step index', () => {
  const rx = Buffer.alloc(op.RX_BYTES * 8, 0);
  const o = op.RX_BYTES * 2; // channel 3 (module 2, sub-channel 1)
  rx.writeInt16LE(240, o + 0);
  rx.writeInt8(-12, o + 2);
  rx[o + 3] = 1; // diversity ratio
  rx[o + 4] = 2; // SmartNR full
  rx[o + 5] = 5; // group U
  strField('LEAD VOX', 17).copy(rx, o + 6);
  strField('SRC-B1', 9).copy(rx, o + 23);
  strField('B1', 4).copy(rx, o + 32);
  rx[o + 36] = 9;
  rx[o + 37] = 0b1100_0101; // locked, backlight 2, talkback available, talkback enabled
  rx.writeInt16LE(100, o + 38); // 537.600 + 100 x 25 kHz
  rx.writeInt16LE(104, o + 40);
  rx.writeInt16LE(22, o + 42);
  rx.writeInt16LE(21, o + 44);
  rx[o + 46] = 3;
  rx[o + 47] = 6;
  // channel 4 (sub-channel 2): its diversity byte is not the module's
  const p = op.RX_BYTES * 3;
  rx[p + 3] = 1;
  rx[p + 37] = 0x80;
  strField('B1', 4).copy(rx, p + 32);
  rx.writeInt16LE(9999, p + 38); // past the band: clamped
  const page = hexOf(Buffer.concat([fastBlock(), rx]));
  assert.equal(page.length / 2, op.pageBytes('pollrx'));
  const { body } = op.parsePage('pollrx', page);
  assert.deepEqual(body[2], {
    batteryAlertMin: 240,
    audioLevel: -12,
    diversityMode: 1,
    smartNr: 2,
    groupTuning: 5,
    name: 'LEAD VOX',
    moduleId: 'SRC-B1',
    block: 'B1',
    compat: 9,
    panelLock: true,
    backlight: 2,
    talkbackAvailable: true,
    talkbackEnable: true,
    chanIndex: 100,
    chanStored: 104,
    frequencyKhz: 540_100,
    frequencyStoredKhz: 540_200,
    pilotBlock: 22,
    pilotBlockStored: 21,
    mixMode: 3,
    mixTrim: 6,
  });
  assert.equal(body[3].diversityMode, null);
  assert.equal(body[3].talkbackEnable, false, 'talkback enable is read on the first sub-channel only');
  assert.equal(body[3].frequencyKhz, 537_600 + (76_800 / 25 - 1) * 25);
  assert.equal(body[0].block, '');
  assert.equal(body[0].frequencyKhz, null, 'an empty slot has no frequency');
});

test('polltx: 12 bytes per channel; pollfd: 75 bytes', () => {
  const tx = Buffer.alloc(op.TX_BYTES * 8, 0);
  tx[0] = 0x08;
  tx[2] = 5;
  strField('606', 4).copy(tx, 3);
  tx[op.TX_BYTES] = 0xf7;
  const txPage = hexOf(Buffer.concat([fastBlock(), tx]));
  assert.equal(txPage.length / 2, op.pageBytes('polltx'));
  const { body: t } = op.parsePage('polltx', txPage);
  assert.deepEqual(t[0], { stepKhz: 25, batteryType: 5, block: '606' });
  assert.equal(t[1].stepKhz, 100);

  const fd = Buffer.alloc(op.FD_BYTES, 0);
  fd[0] = 0x02;
  strField('RACK 2', 33).copy(fd, 2);
  Buffer.from([192, 0, 2, 61]).copy(fd, 36);
  Buffer.from([255, 255, 255, 0]).copy(fd, 40);
  Buffer.from([192, 0, 2, 1]).copy(fd, 44);
  fd.writeUInt16LE(4080, 48);
  Buffer.from([0x00, 0x00, 0x5e, 0x00, 0x53, 0x10]).copy(fd, 50);
  strField('1.4.0', 9).copy(fd, 56);
  strField('OP2-1', 9).copy(fd, 65);
  const fdPage = hexOf(Buffer.concat([fastBlock(), fd]));
  assert.equal(fdPage.length / 2, op.pageBytes('pollfd'));
  assert.deepEqual(op.parsePage('pollfd', fdPage).body, {
    dhcp: true,
    description: 'RACK 2',
    ip: '192.0.2.61',
    netmask: '255.255.255.0',
    gateway: '192.0.2.1',
    tcpPort: 4080,
    mac: '00:00:5E:00:53:10',
    firmware: '1.4.0',
    hardware: 'OP2-1',
  });
});

test('pollug(m): a count and little-endian indexes for U, then V', () => {
  const ug = Buffer.from([2, 0x10, 0x00, 0x23, 0x01, 1, 0x00, 0x04]);
  const page = hexOf(Buffer.concat([fastBlock(), ug]));
  assert.equal(page.length / 2, op.ugPageBytes(2, 1));
  assert.deepEqual(op.parsePage('pollug(3)', page).body, { U: [0x0010, 0x0123], V: [0x0400], module: 3 });
  // A1 counts its "470" block first, then continues from 486.400 MHz
  assert.equal(op.groupIndexToKhz(0x10, 'A1'), 470_500);
  assert.equal(op.groupIndexToKhz(1024, 'A1'), 486_400);
  assert.equal(op.groupIndexToKhz(4, '19'), 486_500);
});

test('bands, step indexes and pilot blocks', () => {
  assert.equal(op.moduleType('C1'), 'SRc');
  assert.equal(op.moduleType('470'), 'SRb');
  assert.equal(op.moduleType(''), '');
  assert.deepEqual(op.blockRange('21'), { startKhz: 537_600, widthKhz: 25_600, wide: false });
  assert.equal(op.khzToIndex(470_125, 'A1'), 1);
  assert.equal(op.khzToIndex(470_110, 'A1'), null);
  assert.equal(op.khzToIndex(700_000, 'A1'), null);
  assert.deepEqual(op.pilotBlocksFor(490_000), [470, 19]);
  assert.equal(op.pilotBlockFor(490_000, 19), 19, 'an ambiguous frequency keeps the current block');
  assert.equal(op.pilotBlockFor(490_000, 22), 470);
  assert.equal(op.pilotBlockFor(610_000, 0), 23);
  assert.equal(op.requiredPilotBlock({ block: 'B1', pilotBlock: 21 }, { block: '606' }, 610_000), 606);
  assert.equal(op.requiredPilotBlock({ block: '25', pilotBlock: 0 }, { block: '25' }, 640_000), 25);
  assert.equal(op.tuningStepKhz('19', 1, 100), 25);
  assert.equal(op.tuningStepKhz('19', 0, 25), 100);
  assert.equal(op.tuningStepKhz('A1', 0, 25), 25);
  assert.deepEqual(op.tuningWindow('A1', 100), { minKhz: 470_100, maxKhz: 537_500, stepKhz: 100 });
  // blocks off the numbered raster have their own start and width
  assert.deepEqual(op.blockRange('941'), { startKhz: 941_525, widthKhz: 18_325, wide: false });
  assert.deepEqual(op.blockRange('944'), { startKhz: 944_100, widthKhz: 7_825, wide: false });
  assert.deepEqual(op.blockRange('961'), { startKhz: 961_100, widthKhz: 53_800, wide: false });
  assert.deepEqual(op.blockRange('606'), { startKhz: 606_000, widthKhz: 25_600, wide: false });
  assert.equal(op.moduleType('941'), 'SRb');
  assert.equal(op.indexToKhz(4, '941'), 941_625);
  assert.equal(op.khzToIndex(959_825, '941'), 732);
  assert.equal(op.khzToIndex(959_850, '941'), null);
  assert.equal(op.requiredPilotBlock({ block: '941', pilotBlock: 0 }, { block: '941' }, 950_000), 941);
  assert.equal(op.requiredPilotBlock({ block: '470', pilotBlock: 0 }, { block: '470' }, 480_000), 470);
  assert.deepEqual(op.tuningWindow('941', 25), { minKhz: 941_525, maxKhz: 959_825, stepKhz: 25 });
  assert.deepEqual(op.tuningWindow('941', 100), { minKhz: 941_600, maxKhz: 959_800, stepKhz: 100 });
  // an SRc whose transmitter is on block 606 stays in the part of 606 its band covers
  assert.deepEqual(op.tuningWindow('B1', 100, '606'), { minKhz: 606_000, maxKhz: 614_300, stepKhz: 100 });
  assert.deepEqual(op.tuningWindow('C1', 25, '606'), { minKhz: 614_400, maxKhz: 631_575, stepKhz: 25 });
  assert.deepEqual(op.tuningWindow('B2', 25, '606'), { minKhz: 606_000, maxKhz: 631_575, stepKhz: 25 });
  assert.deepEqual(op.tuningWindow('B1', 25, 'B1'), { minKhz: 537_600, maxKhz: 614_375, stepKhz: 25 });
  assert.deepEqual(op.tuningWindow('B1', 25, ''), { minKhz: 537_600, maxKhz: 614_375, stepKhz: 25 });
  assert.deepEqual(op.tuningWindow('19', 25, '606'), { minKhz: 486_400, maxKhz: 511_975, stepKhz: 25 }, 'an SRb keeps its own block');
  assert.equal(op.compatCodeFor('Talkback', '19', 5), 8);
  assert.equal(op.compatCodeFor('Talkback', '19', 6), null, 'talkback is the first sub-channel only');
  assert.equal(op.compatCodeFor('European Hybrid', '19', 5), null);
  assert.equal(op.compatCodeFor('300 Series', 'A1', 2), 8);
});

test('every simulated page has the length the layout says', () => {
  const s = defaultState();
  for (const poll of ['pollrx', 'polltx', 'pollfd']) assert.equal(buildPage(poll, s).length / 2, op.pageBytes(poll), poll);
  for (let m = 1; m <= 4; m++) {
    const g = s.modules[m - 1].groups;
    assert.equal(buildPage(`pollug(${m})`, s).length / 2, op.ugPageBytes(g.U.length, g.V.length), `pollug(${m})`);
  }
});

// --- the driver against the simulated unit ----------------------------------

async function withUnit(fn, state) {
  const fake = new FakeOctoPack2(state);
  const port = await fake.start();
  const d = new OctoPack2Device({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 } });
  try {
    await fn(d, fake);
  } finally {
    d.close();
    await fake.stop();
  }
}

test('open() identifies the unit and reads everything once', () =>
  withUnit(async (d, fake) => {
    const identity = await d.open();
    assert.deepEqual(identity, { model: 'OCTOPACK2', serial: '0000042', firmware: '1.4.0', hardware: 'OCTOPACK2-1' });
    assert.equal(d.state.rx.length, 8);
    assert.equal(d.state.rx[0].name, 'LEAD VOX');
    assert.equal(d.state.rx[0].frequencyKhz, 512_100);
    assert.equal(d.state.rx[4].block, '19');
    assert.equal(d.state.fast[6].present, false);
    assert.equal(d.state.fd.description, 'OCTOPACK RACK');
    assert.deepEqual(d.state.ug[0].U, [80, 1200]);
    assert.deepEqual(d.state.aux, ['1.12', '1.12', '2.03', '']);
    for (let m = 1; m <= 4; m++) assert.ok(fake.log.includes(`pollug(${m})? $`));
  }));

test('a unit that is not an OctoPack2 is refused by name', async () => {
  const s = defaultState();
  s.id = 'DSQD';
  await withUnit(async (d) => {
    await assert.rejects(d.open(), /is a DSQD, not an? OctoPack2/);
  }, s);
});

test('a frequency is written as (module,sub) with its step index, and read back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const rx = await d.setFrequency(4, 572_000);
    assert.ok(fake.log.includes(`rxchan(2,2)=${(572_000 - 537_600) / 25}`));
    assert.equal(rx[3].frequencyKhz, 572_000);
    assert.equal(fake.state.channels[3].rx.chanIndex, (572_000 - 537_600) / 25);
  }));

test('a frequency in another pilot block updates the pilot blocks first, with every channel', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = d.state.rx.map((r) => r.pilotBlock);
    await d.setFrequency(1, 480_000);
    const expected = [...before];
    expected[0] = 470;
    const line = `rxpilotblk(*)={${expected.join(',')}}`;
    const at = fake.log.indexOf(line);
    assert.ok(at >= 0, line);
    assert.ok(fake.log.indexOf(`rxchan(1,1)=${(480_000 - 470_100) / 25}`) > at, 'the pilot block goes first');
    assert.equal(d.state.rx[0].pilotBlock, 470);
  }));

test('a vector setting sends all eight channels, the others at their current values', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].rx.audioLevel = 3;
    await d.poll('pollrx');
    const rx = await d.setVector(5, 'audioLevel', -20);
    assert.ok(fake.log.includes('rxalevel(*,*)={3,-10,-10,-10,-20,-10,0,0}'));
    assert.deepEqual(rx.map((r) => r.audioLevel), [3, -10, -10, -10, -20, -10, 0, 0]);
    await d.setVector(2, 'phase', 1);
    assert.ok(fake.log.includes('rxphase(*,*)={0,1,0,0,0,0,0,0}'));
    assert.equal(d.state.fast[1].phaseInverted, true);
  }));

test('module power is written per module and both channels follow', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await d.setPowered(6, false);
    assert.ok(fake.log.includes('rxpwr(3)=0'));
    assert.equal(d.state.fast[4].powered, false);
    assert.equal(d.state.fast[5].powered, false);
    assert.equal(d.state.fast[3].powered, true);
  }));

test('a fitted module whose band is not reported can still be powered, but not tuned', () => {
  const s = defaultState();
  s.modules[2].block = '';
  s.modules[2].powered = false;
  return withUnit(async (d, fake) => {
    await d.open();
    await assert.rejects(d.setFrequency(5, 490_000), /no receiver module/);
    await d.setPowered(5, true);
    assert.ok(fake.log.includes('rxpwr(3)=1'));
    assert.equal(d.state.fast[4].powered, true);
    await assert.rejects(d.setPowered(7, true), /no receiver module/);
  }, s);
});

test('a refused write is an error, and the unit keeps its value', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await assert.rejects(d.setVector(1, 'audioLevel', 20), /refused "rxalevel\(\*,\*\)=/);
    assert.equal(fake.state.channels[0].rx.audioLevel, -10);
    await assert.rejects(d.setVector(1, 'compat', 42), /refused/);
  }));

test('an empty slot cannot be set', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setFrequency(7, 600_000), /no receiver module/);
    await assert.rejects(d.setName(8, 'X'), /no receiver module/);
    assert.equal(fake.log.filter((l, i) => i >= before && !/^poll/.test(l)).length, 0);
  }));

test('a name with a quote never reaches the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setName(1, 'SAY "HI"'), /cannot contain/);
    await assert.rejects(d.setDescription('A\\B'), /cannot contain/);
    assert.ok(fake.log.slice(before).every((l) => !l.startsWith('rxname') && !l.startsWith('desc')));
    const rx = await d.setName(1, 'NEW NAME');
    assert.ok(fake.log.includes('rxname(1)="NEW NAME"'));
    assert.equal(rx[0].name, 'NEW NAME');
  }));

test('polling keeps the picture current and announces a lost connection', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[2].rx.name = 'CHANGED';
    await new Promise((resolve) => d.on('rx', (rx) => rx[2].name === 'CHANGED' && resolve()));
    const lost = new Promise((resolve) => d.once('lost', resolve));
    fake.dropClients();
    assert.match((await lost).message, /closed the connection/);
  }));

test("a module's user-group change is fetched with pollug(m)", () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.modules[1].groups.V = [64];
    fake.state.modules[1].groupCounter += 1;
    await new Promise((resolve) => d.on('ug', (ug) => ug[1].V[0] === 64 && resolve()));
    assert.ok(fake.log.lastIndexOf('pollug(2)? $') > fake.log.lastIndexOf('pollug(4)? $'));
  }));

test('a refused pollug is given up on, and the other pages keep coming', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const answer = fake.answer.bind(fake);
    fake.answer = (line) => (/^pollug\(2\)/i.test(line) ? 'ERROR' : answer(line));
    const from = fake.log.length;
    fake.state.modules[1].groupCounter += 1;
    fake.state.channels[0].rx.name = 'STILL POLLED';
    await new Promise((resolve) => d.on('rx', (rx) => rx[0].name === 'STILL POLLED' && fake.log.slice(from).includes('pollug(2)? $') && resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(fake.log.slice(from).filter((l) => l === 'pollug(2)? $').length, 3);
    // a later change is asked for again
    fake.answer = answer;
    fake.state.modules[1].groups.U = [7];
    fake.state.modules[1].groupCounter += 1;
    await new Promise((resolve) => d.on('ug', (ug) => ug[1].U[0] === 7 && resolve()));
  }));

// --- the profile through a stub emit -----------------------------------------

function recorder() {
  const state = {};
  const emit = (key, value) => {
    state[key] = value;
  };
  return { state, emit };
}

test('the profile declares every key it binds and reports', () =>
  withUnit(async (d) => {
    const declared = new Set(profile.manifest.stateKeys.map(keyOf));
    for (const p of profile.properties(d)) assert.ok(declared.has(p.stateBinding.key), `${p.id} binds ${p.stateBinding.key}`);
    for (const n of [...profile.manifest.product.layout.channel, ...profile.manifest.product.layout.device]) {
      const root = n.bind.startsWith('x.') ? n.bind : n.bind.split('.')[0];
      assert.ok(declared.has(root), `${n.bind} is declared`);
    }
    const { state, emit } = recorder();
    profile.subscribe(d, emit);
    await d.open();
    profile.reportAll(d, emit);
    for (const key of Object.keys(state)) {
      if (key === 'deviceProperties' || key.endsWith('.firmware') || key.endsWith('.hardware') || key.endsWith('.serial')) continue;
      assert.ok(declared.has(key), `${key} is declared`);
    }
    assert.equal(state.frequency.channels[1], 512.1);
    assert.equal(state.frequency.channels[7], null, 'an empty slot has no frequency');
    assert.equal(state['x.lectrosonics.slotPresent'].channels[7], false);
    assert.deepEqual(state.meters.channels[8], {});
    assert.deepEqual(state.battery.channels[8], {});
    assert.equal(state['x.lectrosonics.moduleType'].channels[5], 'SRb');
    assert.equal(state['x.lectrosonics.mode'].channels[4], 'European Hybrid');
    assert.equal(state['x.lectrosonics.userGroupU'].channels[1], '472.100, 490.800');
    assert.equal(state['x.lectrosonics.moduleFirmware'].channels[6], '2.03');
    assert.equal(state.deviceName, 'OCTOPACK RACK');
    assert.equal(state['x.lectrosonics.ipAddress'], '192.0.2.60');
    assert.equal(profile.manifest.product.model.id, 'octopack2');
    assert.equal(profile.manifest.product.traits.channelCount, 8);
  }));

const SAMPLES = {
  deviceName: [undefined, 'FOH OCTO', (s) => s.deviceName === 'FOH OCTO'],
  channelName: [3, 'KEYS', (s) => s.channelName.channels[3] === 'KEYS'],
  frequency: [2, 520.0124, (s) => s.frequency.channels[2] === 520.0],
  powered: [5, false, (s) => s['x.lectrosonics.powered'].channels[5] === false && s['x.lectrosonics.powered'].channels[6] === false],
  mode: [5, 'Talkback', (s) => s['x.lectrosonics.mode'].channels[5] === 'Talkback'],
  pilotSquelchBypass: [1, true, (s) => s['x.lectrosonics.pilotSquelchBypass'].channels[1] === true],
  audioLevel: [4, 30, (s) => s['x.lectrosonics.audioLevel'].channels[4] === 5],
  smartNr: [2, 'Full', (s) => s['x.lectrosonics.smartNr'].channels[2] === 'Full'],
  phase: [6, 'Inverted', (s) => s['x.lectrosonics.phase'].channels[6] === 'Inverted'],
  groupTuning: [3, 'C', (s) => s['x.lectrosonics.groupTuning'].channels[3] === 'C'],
  diversityMode: [3, 'Ratio', (s) => s['x.lectrosonics.diversityMode'].channels[3] === 'Ratio' && s['x.lectrosonics.diversityMode'].channels[4] === 'Ratio'],
  talkbackEnable: [1, true, (s) => s['x.lectrosonics.talkbackEnable'].channels[1] === true && s['x.lectrosonics.talkbackEnable'].channels[2] === true],
  mixMode: [2, 'Mix Both', (s) => s['x.lectrosonics.mixMode'].channels[1] === 'Mix Both' && s['x.lectrosonics.mixMode'].channels[2] === 'Mix Both'],
  mixTrim: [4, -30, (s) => s['x.lectrosonics.mixTrim'].channels[4] === -20 && s['x.lectrosonics.mixTrim'].channels[3] === 0],
  batteryType: [2, 'AA Timer', (s) => s['x.lectrosonics.batteryType'].channels[2] === 'AA Timer'],
  batteryAlert: [2, 700, (s) => s['x.lectrosonics.batteryAlert'].channels[2] === 599],
  txStepSize: [3, '100 kHz', (s) => s['x.lectrosonics.txStepSize'].channels[3] === '100 kHz'],
  block606: [3, true, (s) => s['x.lectrosonics.block606'].channels[3] === true && s['x.lectrosonics.block606'].channels[4] === true && s.frequency.channels[3] === 606],
  irSync: [1, 'Send settings to transmitter', (s) => /^Send settings to transmitter: done \d\d:\d\d$/.test(s['x.lectrosonics.irSyncResult'].channels[1]) && s['x.lectrosonics.irSync'].channels[1] === '—'],
  userGroupU: [5, '490.0, 491.25 999', (s) => s['x.lectrosonics.userGroupU'].channels[5] === '490.000, 491.250, 511.975' && s['x.lectrosonics.userGroupU'].channels[6] === '490.000, 491.250, 511.975'],
  userGroupV: [1, '472.1, 500', (s) => s['x.lectrosonics.userGroupV'].channels[1] === '472.100, 500.000'],
  modulePanelLock: [6, true, (s) => s['x.lectrosonics.modulePanelLock'].channels[5] === true && s['x.lectrosonics.modulePanelLock'].channels[6] === true],
  backlight: [1, 'Off', (s) => s['x.lectrosonics.moduleBacklight'].channels[1] === 'Off' && s['x.lectrosonics.moduleBacklight'].channels[2] === 'Off'],
};

test('every property applies against the unit and reports what it read back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    // the per-group frequency lists have their own test
    // read-only fields are not set; Allow scanning is handled by the adapter
    const ids = [...new Set(profile.properties(d).filter((p) => p.access === 'readWrite').map((p) => p.id))].filter((id) => !id.startsWith('groupEntry') && id !== 'allowScan');
    assert.deepEqual([...ids].sort(), Object.keys(SAMPLES).sort());
    for (const id of ids) {
      const [channelIndex, value, check] = SAMPLES[id];
      const { state, emit } = recorder();
      await profile.apply(d, { propertyId: id, channelIndex, value }, emit);
      assert.ok(check(state), `${id} read back`);
    }
    assert.equal(fake.state.channels[1].rx.chanIndex, (520_000 - 470_100) / 25, 'snapped to 25 kHz on an SRc with a 25 kHz transmitter');
    assert.equal(fake.state.fd.description, 'FOH OCTO');
  }));

test('the frequency snaps to the channel step and its band', () =>
  withUnit(async (d) => {
    await d.open();
    const { state, emit } = recorder();
    // channel 5 is an SRb on block 19 in Normal group mode: 100 kHz steps, 486.400-511.975 MHz
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 5, value: 490.27 }, emit);
    assert.equal(state.frequency.channels[5], 490.3);
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 5, value: 600 }, emit);
    assert.equal(state.frequency.channels[5], 511.9);
  }));

test('with the transmitter on block 606 the frequency stays inside it, on pilot block 606', () => {
  const s = defaultState();
  s.channels[2].tx.block = '606';
  return withUnit(async (d, fake) => {
    await d.open();
    const { state, emit } = recorder();
    // channel 3 is an SRc on B1 with a 25 kHz transmitter: 606.000-614.375 MHz
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 3, value: 560 }, emit);
    assert.equal(state.frequency.channels[3], 606);
    assert.equal(fake.state.channels[2].rx.chanIndex, (606_000 - 537_600) / 25);
    assert.equal(fake.state.channels[2].rx.pilotBlock, 606);
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 3, value: 620 }, emit);
    assert.equal(state.frequency.channels[3], 614.375);
  }, s);
});

test('bad values are a 400', () =>
  withUnit(async (d) => {
    await d.open();
    const noop = () => {};
    const bad = [
      { propertyId: 'frequency', channelIndex: 1, value: 'high' },
      { propertyId: 'frequency', channelIndex: 9, value: 500 },
      { propertyId: 'powered', channelIndex: 1, value: 'yes' },
      { propertyId: 'mode', channelIndex: 1, value: 'Loud' },
      { propertyId: 'mode', channelIndex: 1, value: 'Talkback' },
      { propertyId: 'mode', channelIndex: 6, value: 'Talkback' },
      { propertyId: 'smartNr', channelIndex: 1, value: 'Max' },
      { propertyId: 'phase', channelIndex: 1, value: true },
      { propertyId: 'audioLevel', channelIndex: 1, value: '' },
      { propertyId: 'channelName', channelIndex: 1, value: 42 },
      { propertyId: 'nonsense', channelIndex: 1, value: 1 },
    ];
    for (const command of bad) {
      await assert.rejects(profile.apply(d, command, noop), (err) => err instanceof HttpError && err.status === 400, JSON.stringify(command));
    }
  }));

test('factory groups A-D: eight channels per 25.6 MHz block at the table offsets', () => {
  assert.deepEqual(op.groupFrequencies('19', 'A'), [486_900, 487_500, 488_400, 489_000, 490_300, 491_200, 491_700, 492_500], 'an SRb on block 19');
  const a1 = op.groupFrequencies('A1', 'A');
  assert.equal(a1.length, 24, 'an SRc on A1 spans blocks 470, 19 and 20');
  assert.deepEqual(a1.slice(0, 2), [470_600, 471_200]);
  assert.deepEqual(a1.slice(8, 10), [486_900, 487_500], 'block 19 follows block 470');
  assert.equal(a1[16], 512_500, 'block 20');
  assert.deepEqual(op.groupFrequencies('E1', 'A'), [], 'blocks 30-35 have no factory groups');
  assert.deepEqual(op.groupFrequencies('19', 'U', { U: [100, 120], V: [] }), [488_900, 489_400], 'user groups come from the unit');
});

test('group tuning: the card shows the entry, the settings list each group, and picking one tunes', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const seen = new Map();
    profile.reportAll(d, (k, v) => seen.set(k, v));
    assert.equal(seen.get('x.lectrosonics.groupChannel').channels[6], 'A-06', 'the simulated SRb on channel 6 is on group A entry 6');
    assert.equal(seen.get('x.lectrosonics.groupChannel').channels[1], '', 'no group tuning, no cell');
    const props = profile.properties(d);
    const gt6 = props.find((p) => p.id === 'groupTuning' && p.channelIndex === 6);
    assert.deepEqual(gt6.value.options, ['Normal', 'Fine Tune', 'A', 'B', 'C', 'D', 'U', 'V'], 'an SRb offers Fine Tune');
    assert.ok(!props.find((p) => p.id === 'groupTuning' && p.channelIndex === 1).value.options.includes('Fine Tune'), 'an SRc does not');
    const entryA = props.find((p) => p.id === 'groupEntryA' && p.channelIndex === 6);
    assert.deepEqual(entryA.visibleWhen, { property: 'groupTuning', in: ['A'] });
    assert.equal(entryA.value.options[0], '01 · 486.900 MHz');
    const got = new Map();
    await profile.apply(d, { propertyId: 'groupEntryA', channelIndex: 6, value: '03 · 488.400 MHz' }, (k, v) => got.set(k, v));
    assert.equal(got.get('x.lectrosonics.groupChannel').channels[6], 'A-03');
    await profile.apply(d, { propertyId: 'groupTuning', channelIndex: 1, value: 'B' }, (k, v) => got.set(k, v));
    assert.ok(fake.log.some((l) => l.startsWith('rxgrptun(*,*)={')), 'group tuning goes out as the eight-channel vector');
    assert.equal(got.get('x.lectrosonics.groupTuning').channels[1], 'B');
    await assert.rejects(profile.apply(d, { propertyId: 'groupTuning', channelIndex: 1, value: 'Fine Tune' }, () => {}), (e) => e.status === 400);
  }));

// --- settings beyond tuning ---------------------------------------------------

test('every settings section starts collapsed, and every property names a declared section', () =>
  withUnit(async (d) => {
    await d.open();
    const ids = new Set(profile.propertyGroups.map((g) => g.id));
    for (const g of profile.propertyGroups) assert.equal(g.collapsed, true, `${g.label} starts collapsed`);
    for (const props of [profile.properties(), profile.properties(d)]) {
      for (const p of props) if (p.group != null) assert.ok(ids.has(p.group), `${p.id} is filed under ${p.group}`);
    }
  }));

test('the group preset sits right after the frequency, and shows only with a group', () =>
  withUnit(async (d) => {
    await d.open();
    const props = profile.properties(d);
    const at = props.findIndex((p) => p.id === 'groupPreset');
    assert.equal(props[at - 1].id, 'frequency');
    assert.equal(props[at].access, 'readOnly');
    assert.deepEqual(props[at].visibleWhen, { property: 'groupTuning', in: ['A', 'B', 'C', 'D', 'U', 'V'] });
  }));

test('module settings go out per module, or as the four-module vector, and read back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const noop = () => {};
    await profile.apply(d, { propertyId: 'mixMode', channelIndex: 4, value: 'Mix to 1' }, noop);
    await profile.apply(d, { propertyId: 'modulePanelLock', channelIndex: 1, value: true }, noop);
    await profile.apply(d, { propertyId: 'backlight', channelIndex: 5, value: '5 Min' }, noop);
    await profile.apply(d, { propertyId: 'diversityMode', channelIndex: 6, value: 'Ratio' }, noop);
    await profile.apply(d, { propertyId: 'talkbackEnable', channelIndex: 2, value: true }, noop);
    await profile.apply(d, { propertyId: 'block606', channelIndex: 4, value: true }, noop);
    for (const line of ['rxmixmode(2)=1', 'rxlocked(1)=1', 'rxbl(3)=2', 'rxdivmode(*)={0,0,1,0}', 'rxtben(*)={1,0,0,0}', 'txblock606(*)={0,1,0,0}']) {
      assert.ok(fake.log.includes(line), line);
    }
    assert.equal(fake.state.modules[1].mixMode, 1);
    assert.equal(fake.state.modules[2].diversityMode, 1);
    assert.equal(fake.state.channels[3].tx.block, '606');
    assert.equal(fake.state.channels[2].rx.pilotBlock, 606, 'the module follows its transmitters onto pilot block 606');
    assert.equal(d.state.rx[3].frequencyKhz, 606_000, 'and into the span block 606 leaves on B1');
    // off again: back on the band, the pilot block follows the frequency
    await profile.apply(d, { propertyId: 'block606', channelIndex: 3, value: false }, noop);
    assert.ok(fake.log.includes('txblock606(*)={0,0,0,0}'));
    assert.equal(fake.state.channels[2].tx.block, 'B1');
    assert.equal(fake.state.channels[2].rx.pilotBlock, 23);
  }));

test('channel settings go out as the eight-channel vector; mix trim is a cut, shown below 0 dB', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const seen = new Map();
    const emit = (k, v) => seen.set(k, v);
    await profile.apply(d, { propertyId: 'mixTrim', channelIndex: 2, value: -6 }, emit);
    assert.ok(fake.log.includes('rxmixtrim(*,*)={0,6,0,0,0,0,0,0}'));
    assert.equal(seen.get('x.lectrosonics.mixTrim').channels[2], -6);
    await profile.apply(d, { propertyId: 'batteryType', channelIndex: 1, value: '9V Timer' }, emit);
    assert.ok(fake.log.includes('txbtype(*,*)={2,3,4,3,4,3,4,3}'));
    await profile.apply(d, { propertyId: 'batteryAlert', channelIndex: 1, value: 90 }, emit);
    assert.ok(fake.log.includes('txbtime(*,*)={90,120,120,120,120,120,120,120}'));
    await profile.apply(d, { propertyId: 'txStepSize', channelIndex: 2, value: '100 kHz' }, emit);
    assert.ok(fake.log.includes('txstepsize(*,*)={1,0,1,1,0,0,0,0}'));
    assert.equal(seen.get('x.lectrosonics.txStepSize').channels[2], '100 kHz');
    assert.equal(seen.get('x.lectrosonics.batteryAlert').channels[1], 90);
  }));

test('a coarser step moves an off-grid frequency down onto 100 kHz', () =>
  withUnit(async (d) => {
    await d.open();
    const seen = new Map();
    const emit = (k, v) => seen.set(k, v);
    // channel 1: SRc with a 25 kHz transmitter
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 1, value: 512.175 }, emit);
    assert.equal(seen.get('frequency').channels[1], 512.175);
    await profile.apply(d, { propertyId: 'txStepSize', channelIndex: 1, value: '100 kHz' }, emit);
    assert.equal(seen.get('frequency').channels[1], 512.1);
    // channel 5: SRb, Fine Tune gives 25 kHz steps; leaving it goes back to 100 kHz
    await profile.apply(d, { propertyId: 'groupTuning', channelIndex: 5, value: 'Fine Tune' }, emit);
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 5, value: 490.075 }, emit);
    assert.equal(seen.get('frequency').channels[5], 490.075);
    await profile.apply(d, { propertyId: 'groupTuning', channelIndex: 5, value: 'Normal' }, emit);
    assert.equal(seen.get('frequency').channels[5], 490);
  }));

test('what a module cannot do is a 409 with the reason', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const noop = () => {};
    const refused = async (command, pattern) =>
      assert.rejects(profile.apply(d, command, noop), (err) => err instanceof HttpError && err.status === 409 && pattern.test(err.message), JSON.stringify(command));
    await refused({ propertyId: 'txStepSize', channelIndex: 5, value: '25 kHz' }, /for an SRc module; slot 3 holds an SRb/);
    await refused({ propertyId: 'talkbackEnable', channelIndex: 5, value: true }, /SRc/);
    await refused({ propertyId: 'block606', channelIndex: 1, value: true }, /bands B1, C1, B2; slot 1 is on A1/);
    await refused({ propertyId: 'irSync', channelIndex: 6, value: 'Send settings to transmitter' }, /SRc/);
    await profile.apply(d, { propertyId: 'mode', channelIndex: 1, value: '100 Series' }, noop);
    await refused({ propertyId: 'talkbackEnable', channelIndex: 1, value: true }, /needs Digital Hybrid mode on channel 1; it is in 100 Series/);
    fake.state.modules[0].scanning = true;
    await d.poll('pollrx');
    await refused({ propertyId: 'diversityMode', channelIndex: 1, value: 'Ratio' }, /scanning/);
    fake.state.modules[1].powered = false;
    await d.poll('pollrx');
    await refused({ propertyId: 'irSync', channelIndex: 3, value: 'Send settings to transmitter' }, /powered off/);
    await assert.rejects(profile.apply(d, { propertyId: 'userGroupU', channelIndex: 1, value: Array(17).fill('480').join(',') }, noop), (e) => e.status === 400);
    await assert.rejects(profile.apply(d, { propertyId: 'userGroupU', channelIndex: 1, value: '480, loud' }, noop), (e) => e.status === 400);
    await assert.rejects(profile.apply(d, { propertyId: 'mixTrim', channelIndex: 1, value: 'x' }, noop), (e) => e.status === 400);
    await assert.rejects(profile.apply(d, { propertyId: 'backlight', channelIndex: 1, value: 'Dim' }, noop), (e) => e.status === 400);
  }));

test('sending settings to a transmitter is txsendset(m,s) with no value; a refusal reports failed', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const seen = new Map();
    await profile.apply(d, { propertyId: 'irSync', channelIndex: 4, value: 'Send settings to transmitter' }, (k, v) => seen.set(k, v));
    assert.ok(fake.log.includes('txsendset(2,2)'));
    assert.match(seen.get('x.lectrosonics.irSyncResult').channels[4], /done/);
    await profile.apply(d, { propertyId: 'irSync', channelIndex: 4, value: '—' }, () => {});
    assert.equal(fake.log.filter((l) => l.startsWith('txsendset')).length, 1, 'the ready option sends nothing');
    fake.action = () => false;
    await assert.rejects(
      profile.apply(d, { propertyId: 'irSync', channelIndex: 4, value: 'Send settings to transmitter' }, (k, v) => seen.set(k, v)),
      (e) => e.status === 409 && /IR port/.test(e.message),
    );
    assert.match(seen.get('x.lectrosonics.irSyncResult').channels[4], /failed/);
  }));

test('a user group goes out as usrgrpfreq(m,g)=$ with a count and little-endian indexes', () =>
  withUnit(async (d, fake) => {
    await d.open();
    assert.equal(op.groupWire([16, 0x123]), '0210002301');
    assert.equal(op.groupKhzToIndex(472_100, 'A1'), 80);
    assert.equal(op.groupKhzToIndex(500_000, 'A1'), 1024 + (500_000 - 486_400) / 25, 'above block 470, A1 counts in the numbered blocks');
    assert.equal(op.groupIndexToKhz(op.groupKhzToIndex(500_000, 'A1'), 'A1'), 500_000);
    assert.equal(op.groupKhzToIndex(560_000, 'A1'), null);
    const seen = new Map();
    await profile.apply(d, { propertyId: 'userGroupV', channelIndex: 6, value: '488.4, 490.025' }, (k, v) => seen.set(k, v));
    const idx = [(488_400 - 486_400) / 25, (490_025 - 486_400) / 25];
    assert.ok(fake.log.includes(`usrgrpfreq(3,2)=$${op.groupWire(idx)}`));
    assert.deepEqual(fake.state.modules[2].groups.V, idx);
    assert.equal(seen.get('x.lectrosonics.userGroupV').channels[5], '488.400, 490.025');
    // the read-back group drives the card's entry too
    await profile.apply(d, { propertyId: 'groupTuning', channelIndex: 5, value: 'V' }, (k, v) => seen.set(k, v));
    await profile.apply(d, { propertyId: 'frequency', channelIndex: 5, value: 488.4 }, (k, v) => seen.set(k, v));
    assert.equal(seen.get('x.lectrosonics.groupChannel').channels[5], 'V-01');
  }));

test('the network is shown read-only', () =>
  withUnit(async (d) => {
    await d.open();
    const seen = new Map();
    profile.reportAll(d, (k, v) => seen.set(k, v));
    const net = profile.properties(d).filter((p) => p.group === 'network');
    assert.deepEqual(net.map((p) => p.id), ['dhcp', 'ipAddress', 'netmask', 'gateway', 'tcpPort', 'macAddress']);
    assert.ok(net.every((p) => p.access === 'readOnly' && p.scope === 'device'));
    assert.equal(seen.get('x.lectrosonics.dhcp'), false);
    assert.equal(seen.get('x.lectrosonics.netmask'), '255.255.255.0');
    assert.equal(seen.get('x.lectrosonics.gateway'), '192.0.2.1');
    assert.equal(seen.get('x.lectrosonics.tcpPort'), 4080);
  }));

// --- the scan -------------------------------------------------------------------

test('pollsd(n): a big-endian start index, then one level byte per 100 kHz', () => {
  const body = Buffer.from([0x01, 0x02, 10, 20, 30]);
  const { body: sd } = op.parsePage('pollsd(3)', hexOf(Buffer.concat([fastBlock(), body])));
  assert.deepEqual(sd, { start: 0x0102, levels: [10, 20, 30], channel: 3 });
  assert.deepEqual(op.moduleScan('A1'), { startKhz: 469_100, stepKhz: 100, points: 695 });
  assert.deepEqual(op.moduleScan('19'), { startKhz: 485_400, stepKhz: 100, points: 276 });
  assert.deepEqual(op.scanUnion([op.moduleScan('A1'), op.moduleScan('B1')]), { startKhz: 469_100, stepKhz: 100, points: (615_300 - 469_100) / 100 + 1 });
});

test('the scan: every powered module sweeps its band, shown on one grid, then the modules go back', () =>
  withUnit(async (d, fake) => {
    await d.open();
    assert.equal(profile.manifest.product.capabilities.spectrumAnalyzer, true);
    const geo = profile.scan.geometry(d);
    // A1, B1 and block 19 are fitted and powered: 469.1 .. 615.3 MHz
    assert.deepEqual(geo, { startKhz: 469_100, stepKhz: 100, points: 1463 });
    await profile.scan.start(d);
    for (const line of ['rxscaninit(1)=1', 'rxscaninit(2)=1', 'rxscaninit(3)=1', 'rxscan(*)={1,1,1,0}']) assert.ok(fake.log.includes(line), line);
    let levels;
    for (let k = 0; k < 15; k++) levels = await profile.scan.read(d);
    assert.equal(levels.length, geo.points);
    assert.ok(fake.log.includes('pollsd(1)? $') && fake.log.includes('pollsd(3)? $') && fake.log.includes('pollsd(5)? $'));
    // a carrier at channel 1's 512.100 MHz stands above the floor
    const at = (khz) => levels[(khz - geo.startKhz) / geo.stepKhz];
    assert.ok(at(512_100) > at(530_000) + 20, `${at(512_100)} over ${at(530_000)}`);
    assert.ok(at(512_100) <= op.RSSI_DBM.ceiling && at(530_000) >= op.RSSI_DBM.floor);
    await profile.scan.stop(d);
    assert.ok(fake.log.includes('rxscan(*)={0,0,0,0}'));
    assert.ok(fake.state.modules.every((m) => !m.scanning));
  }));

test('the scan needs a powered module', () => {
  const s = defaultState();
  for (const m of s.modules) m.powered = false;
  return withUnit(async (d) => {
    await d.open();
    assert.deepEqual(profile.scan.geometry(d), op.SCAN_DEFAULT);
    await assert.rejects(profile.scan.start(d), /no powered receiver module/);
  }, s);
});
