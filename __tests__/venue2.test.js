// The Venue 2 dialect: page layouts pinned byte by byte, the device driver
// against the simulated unit, and the profile through a stub emit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '@soundbase/plugin-shell';
import * as v2 from '../driver/models/venue2.js';
import { Venue2Device, snapToRange } from '../driver/models/venue2-device.js';
import { FakeVenue2, defaultState, buildPage } from '../driver/fake/fake-venue2.js';
import profile from '../driver/profiles/venue2.js';

const hexOf = (buf) => buf.toString('hex').toUpperCase();
const FAST_TOTAL = 22 * 6;

/** A page of `bytes` zero bytes; tests write fields into it at absolute offsets. */
const blank = (bytes) => Buffer.alloc(bytes, 0);

// --- layouts ------------------------------------------------------------------

test('page lengths: 1008 / 1008 / 428 / 840 hex characters', () => {
  assert.deepEqual({ ...v2.PAGE_HEX }, { pollrx: 1008, polltx: 1008, pollfd: 428, pollug: 840 });
});

test('a page of the wrong length is rejected', () => {
  assert.throws(() => v2.parsePage('pollrx', hexOf(blank(503))), /1008/);
  assert.throws(() => v2.parsePage('pollfd', hexOf(blank(215))), /428/);
  assert.throws(() => v2.parsePage('pollsd', hexOf(blank(504))), /no layout/);
});

test('the fast block: 22 bytes per slot at fixed offsets', () => {
  const b = blank(504);
  const o = 22 * 2; // slot 3
  // diversity B, pll, link, unsquelched, pilot, sq bypass, present, powered, warn 2, in group, mute
  b.writeUInt16LE(0x0001 | 0x0002 | 0x0004 | 0x0008 | 0x0010 | 0x0020 | 0x0080 | 0x0100 | (2 << 11) | 0x4000 | 0x8000, o);
  b[o + 2] = 0x01;
  b.writeInt16LE(415, o + 3);
  b.writeInt16LE(18_426, o + 5);
  b.writeInt16LE(135, o + 7);
  b[o + 9] = 14;
  b[o + 10] = 72;
  b.fill(0xee, o + 11, o + 22); // the unused tail is ignored
  // slot 4: present, powered off, phase inverted, scanning, detecting
  b.writeUInt16LE(0x0040 | 0x0080 | 0x0200 | 0x0400, 22 * 3);
  const { fast } = v2.parsePage('pollrx', hexOf(b));
  const f = fast[2];
  assert.equal(f.diversity, 2);
  assert.equal(f.pllLock, true);
  assert.equal(f.link, true);
  assert.equal(f.unsquelched, true);
  assert.equal(f.pilotTone, true);
  assert.equal(f.squelchBypass, true);
  assert.equal(f.phaseInverted, false);
  assert.equal(f.present, true);
  assert.equal(f.powered, true);
  assert.equal(f.scanning, false);
  assert.equal(f.battWarn, 2);
  assert.equal(f.inGroup, true);
  assert.equal(f.mute, true);
  assert.equal(f.talkbackActive, true);
  assert.equal(f.rssiRaw, 415);
  assert.equal(f.rfDbm, 415 / 10 - 107);
  assert.equal(f.audioDb, 0, '18426 is 0 dB');
  assert.equal(f.batteryTimerMin, 135);
  assert.equal(f.batteryVolts, 1.4);
  assert.equal(f.batteryPercent, 72);
  const g = fast[3];
  assert.deepEqual([g.present, g.powered, g.phaseInverted, g.scanning, g.detecting, g.diversity], [true, false, true, true, true, 1]);
  assert.equal(fast[0].present, false, 'an all-zero record is an empty slot');
});

test('pollrx: 62 bytes per slot after the fast block', () => {
  const b = blank(504);
  const o = FAST_TOTAL + 62 * 2; // slot 3
  b.writeInt16LE(239, o);
  b.writeInt8(-12, o + 2);
  b[o + 3] = 1; // diversity: ratio, pair 2
  b[o + 4] = 2;
  b[o + 5] = 3;
  Buffer.from('LEAD VOX\0', 'latin1').copy(b, o + 6);
  Buffer.from('ID-3\0', 'latin1').copy(b, o + 23);
  Buffer.from('C1\0\0', 'latin1').copy(b, o + 40);
  b[o + 44] = 9;
  b[o + 45] = 0x80 | 0x40 | 4; // talkback on, available, output slot 5 (0-based 4)
  b.writeUInt16LE(1000, o + 46);
  b.writeUInt16LE(1004, o + 48);
  b.writeUInt16LE(25, o + 50);
  b.writeUInt16LE(606, o + 52);
  b.fill(0xee, o + 54, o + 62);
  b[FAST_TOTAL + 62 * 3 + 3] = 0; // slot 4's own diversity byte is ignored
  const { body } = v2.parsePage('pollrx', hexOf(b));
  assert.deepEqual(body[2], {
    batteryAlert: 239,
    audioLevel: -12,
    diversityMode: 1,
    smartNr: 2,
    groupTuning: 3,
    name: 'LEAD VOX',
    rxId: 'ID-3',
    block: 'C1',
    compat: 9,
    talkback: true,
    talkbackAvailable: true,
    talkbackOutput: 5,
    channelIndex: 1000,
    channelIndexStored: 1004,
    frequencyKhz: 639_400,
    frequencyStoredKhz: 639_500,
    pilotBlock: '25',
    pilotBlockStored: '606',
  });
  assert.equal(body[3].diversityMode, 1, 'the second slot of a pair carries the first one’s mode');
});

test('pollrx: the channel index is clamped to the module block', () => {
  const b = blank(504);
  const o = FAST_TOTAL;
  Buffer.from('A1\0\0', 'latin1').copy(b, o + 40);
  b.writeUInt16LE(9999, o + 46);
  const { body } = v2.parsePage('pollrx', hexOf(b));
  assert.equal(body[0].channelIndex, 67_500 / 25 - 1);
  assert.equal(body[0].frequencyKhz, 537_575);
  // the index is a signed 16-bit value: below zero is the block's first step
  b.writeInt16LE(-1, o + 46);
  b.writeInt16LE(-2, o + 48);
  const low = v2.parsePage('pollrx', hexOf(b)).body[0];
  assert.deepEqual([low.channelIndex, low.frequencyKhz, low.channelIndexStored, low.frequencyStoredKhz], [0, 470_100, 0, 470_100]);
});

test('polltx: 62 bytes per slot after the fast block', () => {
  const b = blank(504);
  const o = FAST_TOTAL + 62 * 4; // slot 5
  b[o] = 0x01 | 0x04 | 0x08;
  b[o + 1] = 0xee;
  b[o + 2] = 22;
  b[o + 3] = 1;
  b[o + 4] = 2;
  b[o + 5] = 3;
  Buffer.from('UM400\0', 'latin1').copy(b, o + 6);
  b[o + 23] = 7;
  b[o + 24] = 3;
  Buffer.from('606\0', 'latin1').copy(b, o + 25);
  b.fill(0xee, o + 29, o + 62);
  const { body } = v2.parsePage('polltx', hexOf(b));
  assert.deepEqual(body[4], {
    phaseInverted: true,
    autoOn: false,
    panelLock: true,
    stepKhz: 25,
    gain: 22,
    buttonType: 1,
    lowCut: 2,
    backlight: 3,
    name: 'UM400',
    type: 7,
    batteryType: 3,
    block: '606',
  });
  assert.equal(body[0].stepKhz, 100, 'bit 3 clear is 100 kHz');
});

test('pollfd: the frame at absolute offsets 132..213', () => {
  const b = blank(214);
  b[132] = 0x03;
  Buffer.from('STAGE RIGHT\0', 'latin1').copy(b, 134);
  b[167] = 2;
  Buffer.from([192, 0, 2, 61]).copy(b, 168);
  Buffer.from([255, 255, 255, 0]).copy(b, 172);
  Buffer.from([192, 0, 2, 1]).copy(b, 176);
  b.writeUInt16LE(4081, 180);
  Buffer.from([0x00, 0x00, 0x5e, 0x00, 0x53, 0x0a]).copy(b, 182);
  b.writeInt32LE(115_200, 188);
  Buffer.from('1.1.11\0', 'latin1').copy(b, 192);
  Buffer.from('2.0\0', 'latin1').copy(b, 201);
  b[210] = 3;
  b.writeInt16LE(-1, 211);
  b[213] = 0xee;
  const { body } = v2.parsePage('pollfd', hexOf(b));
  assert.deepEqual(body, {
    panelLock: true,
    dhcp: true,
    description: 'STAGE RIGHT',
    antennaPower: 2,
    ip: '192.0.2.61',
    netmask: '255.255.255.0',
    gateway: '192.0.2.1',
    tcpPort: 4081,
    mac: '00:00:5E:00:53:0A',
    baud: 115_200,
    firmware: '1.1.11',
    hardware: '2.0',
    backlight: 3,
    groupCounter: -1,
  });
});

test('pollug: entries are big-endian 25 kHz units with FFFF empty, names at 388', () => {
  const b = blank(420);
  b.fill(0xff, 132, 388);
  b.writeUInt16BE(614_400 / 25, 132);
  b.writeUInt16BE(0x6001, 134);
  b.writeUInt16BE(470_100 / 25, 132 + (1 * 32 + 5) * 2);
  Buffer.from('MAIN\0', 'latin1').copy(b, 388);
  Buffer.from('SPARE\0', 'latin1').copy(b, 388 + 8 * 3);
  const { body } = v2.parsePage('pollug', hexOf(b));
  assert.deepEqual(body[0], { id: 'U', frequencies: [614_400, 614_425], name: 'MAIN' });
  assert.deepEqual(body[1].frequencies, [470_100]);
  assert.equal(body[3].name, 'SPARE');
  assert.deepEqual(body[2].frequencies, []);
});

test('blocks, pilot blocks and tuning ranges', () => {
  assert.equal(v2.indexToKhz(1000, 'C1'), 639_400);
  assert.equal(v2.khzToIndex(639_400, 'C1'), 1000);
  assert.equal(v2.narrowBlockStart('19'), 486_400);
  assert.equal(v2.narrowBlockStart('25'), 640_000);
  assert.equal(v2.narrowBlockStart('606'), 606_000);
  assert.deepEqual(v2.pilotBlocksForKhz(490_000), ['470', '19']);
  assert.deepEqual(v2.pilotBlocksForKhz(610_000), ['23', '606']);
  assert.equal(v2.pilotBlockForKhz(610_000, '606'), '606', 'the previous block is kept while it fits');
  assert.equal(v2.pilotBlockForKhz(610_000, '25'), '23');
  assert.deepEqual(v2.tuningRange('A1', 'A1', 100), { minKhz: 470_100, maxKhz: 537_500, stepKhz: 100, baseKhz: 470_100 });
  assert.deepEqual(v2.tuningRange('C1', '24', 25), { minKhz: 614_400, maxKhz: 639_975, stepKhz: 25, baseKhz: 614_400 });
  assert.deepEqual(v2.tuningRange('B1', '606', 25), { minKhz: 606_000, maxKhz: 614_375, stepKhz: 25, baseKhz: 537_600 });
  assert.deepEqual(v2.tuningRange('C1', '606', 25), { minKhz: 614_400, maxKhz: 631_575, stepKhz: 25, baseKhz: 614_400 });
  assert.equal(v2.tuningRange('941', '941', 25).maxKhz, 959_825);
  assert.equal(v2.tuningRange('', '', 25), null);
  assert.equal(snapToRange(700_000, v2.tuningRange('C1', 'C1', 100)), 691_100);
  assert.equal(snapToRange(639_437, v2.tuningRange('C1', 'C1', 25)), 639_425);
});

test('audio meter scale', () => {
  assert.equal(v2.audioDb(0), -40);
  assert.equal(v2.audioDb(18_426), 0);
  assert.equal(v2.audioDb(1843), -20);
  assert.equal(v2.audioDb(20_000), 1);
  assert.equal(v2.audioDb(30_000), 5);
});

test('every simulated page has exactly the layout length', () => {
  const s = defaultState();
  for (const poll of ['pollrx', 'polltx', 'pollfd', 'pollug']) assert.equal(buildPage(poll, s).length, v2.PAGE_HEX[poll], poll);
});

// --- the driver against the simulated unit ----------------------------------

async function withUnit(fn, state) {
  const fake = new FakeVenue2(state);
  const port = await fake.start();
  const d = new Venue2Device({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 } });
  try {
    await fn(d, fake);
  } finally {
    d.close();
    await fake.stop();
  }
}

test('open() waits for module detection, identifies the unit and reads everything once', () =>
  withUnit(async (d, fake) => {
    const identity = await d.open();
    assert.deepEqual(identity, { model: 'VRM2WB', serial: '0002468', firmware: '1.2.0', hardware: '1.0' });
    const detects = fake.log.filter((l) => l === 'detect ?');
    assert.equal(detects.length, 3, 'asked until it answered 0');
    assert.ok(fake.log.indexOf('detect ?') < fake.log.indexOf('pollrx? $'), 'before the first page');
    assert.ok(fake.log.includes('pollug? $'), 'user groups read at connect');
    assert.equal(d.state.rx[0].name, 'LAV 1');
    assert.equal(d.state.rx[0].frequencyKhz, 639_400);
    assert.equal(d.state.fast[5].present, false);
    assert.equal(d.state.fd.description, 'VENUE 2 STAGE RIGHT');
    assert.equal(d.state.ug[0].frequencies[0], 614_400);
    assert.deepEqual(d.state.modules, ['VRT2-C1', 'VRT2-C1', 'VRT2-A1', 'VRT2-A1', 'VRT2-B1', '']);
  }));

test('a unit that is not a Venue 2 is refused by name', async () => {
  const s = defaultState();
  s.id = 'DSQD';
  await withUnit(async (d) => {
    await assert.rejects(d.open(), /is a DSQD, not a Venue 2/);
  }, s);
});

test('a per-slot write is read back from a fresh page', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const events = await d.setChannel(3, 'name', 'PODIUM');
    assert.ok(fake.log.includes('rxname(3)="PODIUM"'));
    assert.equal(events.rx[2].name, 'PODIUM');
    await d.setChannel(2, 'mute', true);
    assert.equal(d.state.fast[1].mute, true, 'mute comes back in the fast block');
  }));

test('a frequency is sent as the step index from the module block start', () =>
  withUnit(async (d, fake) => {
    await d.open();
    let events = await d.setFrequency(1, 650_012);
    assert.ok(fake.log.includes('rxchan(1)=1424'), '650000 kHz is 1424 steps above 614400');
    assert.ok(!fake.log.some((l) => l.startsWith('rxpilotblk')), 'the pilot block still fits');
    assert.equal(events.rx[0].frequencyKhz, 650_000);
    events = await d.setFrequency(1, 666_000);
    assert.ok(fake.log.includes('rxchan(1)=2064'));
    assert.ok(fake.log.includes('rxpilotblk(*)={26,25,470,20,606,0}'), 'the pilot block follows a wideband transmitter');
    assert.equal(events.rx[0].frequencyKhz, 666_000);
    assert.equal(events.rx[0].pilotBlock, '26');
    // a narrowband transmitter keeps the slot inside its block
    await d.setFrequency(5, 700_000);
    assert.ok(fake.log.includes(`rxchan(5)=${(614_375 - 537_600) / 25}`));
    assert.equal(d.state.rx[4].frequencyKhz, 614_375);
  }));

test('an all-slot setting sends the other slots their current values', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.slots[0].rx.audioLevel = 4;
    await d.poll('pollrx');
    const events = await d.setArray(3, 'audioLevel', -10);
    assert.ok(fake.log.includes('rxalevel(*)={4,0,-10,0,0,0}'));
    assert.deepEqual(events.rx.slice(0, 5).map((r) => r.audioLevel), [4, 0, -10, 0, 0]);
    await d.setArray(4, 'squelchBypass', true);
    assert.ok(fake.log.includes('rxsqbp(*)={0,0,0,1,0,0}'));
    await d.setDiversity(4, 1);
    assert.ok(fake.log.includes('rxdivmode(*)={1,1,0}'), 'one value per pair');
    assert.equal(d.state.rx[3].diversityMode, 1);
  }));

test('refused writes: out of range on the unit, ratio on a half-empty pair, an empty slot', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.state.slots[0].rx.channelIndex;
    await assert.rejects(d.set('rxchan', 1, 99_999, 'pollrx'), /refused "rxchan\(1\)=99999"/);
    assert.equal(fake.state.slots[0].rx.channelIndex, before);
    await assert.rejects(d.send('rxdivmode(*)={0,0,1}'), /refused/);
    await assert.rejects(d.setDiversity(5, 1), /same block/);
    await assert.rejects(d.setChannel(6, 'mute', true), /no module/);
    await assert.rejects(d.setArray(1, 'talkback', true).then(() => d.setArray(5, 'talkback', true)), /cannot use talkback/);
  }));

test('a write that needs a page the unit will not give is refused, not a crash', async () => {
  for (const missing of ['pollrx', 'polltx']) {
    class Deaf extends FakeVenue2 {
      answer(line) {
        return line.startsWith(missing) ? 'ERROR' : super.answer(line);
      }
    }
    const fake = new Deaf();
    const port = await fake.start();
    const d = new Venue2Device({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 } });
    try {
      await d.open();
      const refused = (err) => err.name === 'LecnetError' && new RegExp(`did not answer ${missing}`).test(err.message);
      await assert.rejects(d.setFrequency(1, 650_000), refused, `${missing}: frequency`);
      if (missing === 'pollrx') {
        await assert.rejects(d.setArray(1, 'audioLevel', 3), refused, 'all-slot setting');
        await assert.rejects(d.setDiversity(3, 1), refused, 'diversity');
        await assert.rejects(d.setChannel(1, 'mute', true), refused, 'per-slot setting');
      }
      assert.ok(!fake.log.some((l) => /^rx\w+\(/.test(l) && l.includes('=')), 'nothing was written');
    } finally {
      d.close();
      await fake.stop();
    }
  }
});

test('a name with a quote never reaches the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setChannel(1, 'name', 'SAY "HI"'), /cannot contain/);
    await assert.rejects(d.setDescription('A\\B'), /cannot contain/);
    assert.equal(fake.log.length, before);
  }));

test('polling picks up changes, fetches user groups when their counter moves, and announces a lost connection', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.slots[1].rx.name = 'CHANGED';
    await new Promise((resolve) => d.on('rx', (rx) => rx[1].name === 'CHANGED' && resolve()));
    fake.state.groups[2].frequencies = [520_000];
    fake.state.fd.groupCounter += 1;
    await new Promise((resolve) => d.on('ug', (ug) => ug[2].frequencies[0] === 520_000 && resolve()));
    const lost = new Promise((resolve) => d.once('lost', resolve));
    fake.dropClients();
    assert.match((await lost).message, /closed the connection/);
  }));

// --- the profile ------------------------------------------------------------------

const SAMPLES = {
  deviceName: [null, 'FOH RACK', (s) => s.deviceName === 'FOH RACK'],
  panelLock: [null, true, (s) => s[X('panelLock')] === true],
  antennaPower: [null, 'Antenna B', (s) => s[X('antennaPower')] === 'Antenna B'],
  channelName: [2, 'KEYS', (s) => s.channelName.channels[2] === 'KEYS'],
  frequency: [3, 500.0124, (s) => s.frequency.channels[3] === 500.0],
  mute: [1, true, (s) => s.mute.channels[1] === true],
  powered: [3, false, (s) => s[X('powered')].channels[3] === false],
  mode: [1, 'European Hybrid', (s) => s[X('mode')].channels[1] === 'European Hybrid'],
  diversityMode: [4, 'Ratio', (s) => s[X('diversityMode')].channels[3] === 'Ratio' && s[X('diversityMode')].channels[4] === 'Ratio'],
  squelchBypass: [2, true, (s) => s[X('squelchBypass')].channels[2] === true],
  groupTuning: [1, 'V', (s) => s[X('groupTuning')].channels[1] === 'V'],
  talkback: [1, true, (s) => s[X('talkback')].channels[1] === true],
  audioLevel: [5, 30, (s) => s[X('audioLevel')].channels[5] === 8],
  smartNr: [2, 'Full', (s) => s[X('smartNr')].channels[2] === 'Full'],
  phase: [3, 'Inverted', (s) => s[X('phase')].channels[3] === 'Inverted'],
  backlight: [null, '50%', (s) => s[X('backlight')] === '50%'],
  talkbackOutput: [1, 'Ch 3', (s) => s[X('talkbackOutput')].channels[1] === 'Ch 3'],
  stepSize: [2, '100 kHz', (s) => s[X('stepSize')].channels[2] === '100 kHz' && s.frequency.channels[2] === 641.2],
  txBlock: [3, '20', (s) => s[X('txBlockSetting')].channels[3] === '20' && s.frequency.channels[3] >= 512],
  scanModule: [null, 'Module 2', (s) => s[X('scanModule')] === 'Module 2'],
  groupUName: [null, 'MAIN', (s) => s[X('groupUName')] === 'MAIN'],
  groupUList: [null, '614.4, 615', (s) => s[X('groupUList')] === '614.400, 615.000'],
  groupVName: [null, 'B', (s) => s[X('groupVName')] === 'B'],
  groupVList: [null, '640.1; 652.6', (s) => s[X('groupVList')] === '640.100, 652.600'],
  groupWName: [null, 'WEST', (s) => s[X('groupWName')] === 'WEST'],
  groupWList: [null, '', (s) => s[X('groupWList')] === ''],
  groupXName: [null, 'X', (s) => s[X('groupXName')] === 'X'],
  groupXList: [null, '700', (s) => s[X('groupXList')] === '700.000'],
};
/** Properties that run an action, or that the adapter itself applies: tested on their own. */
const ACTIONS = new Set(['irSync', 'resetBatteryTimer', 'allowScan']);
const X = (k) => `x.lectrosonics.${k}`;

test('every property binds a declared state key; layout binds are declared', () => {
  const declared = new Set(profile.manifest.stateKeys.map((k) => (typeof k === 'string' ? k : k.key)));
  for (const p of profile.properties()) assert.ok(declared.has(p.stateBinding.key), `${p.id} -> ${p.stateBinding.key}`);
  const { layout } = profile.manifest.product;
  for (const n of [...layout.channel, ...layout.device]) {
    const root = n.bind.startsWith('x.') ? n.bind : n.bind.split('.')[0];
    assert.ok(declared.has(root), n.bind);
  }
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...new Set(profile.properties().filter((p) => p.access !== 'readOnly' && !ACTIONS.has(p.id)).map((p) => p.id))].sort(), 'every property is exercised below');
  assert.equal(profile.manifest.product.model.id, 'venue2');
  assert.equal(profile.manifest.product.traits.channelCount, 6);
});

test('every property applies against the unit and reports the read-back', () =>
  withUnit(async (d) => {
    await d.open();
    const state = {};
    const emit = (k, v) => (state[k] = v);
    profile.subscribe(d, emit);
    profile.reportAll(d, emit);
    assert.equal(state[X('slotPresent')].channels[6], false);
    assert.equal(state.frequency.channels[6], undefined, 'an empty slot has no frequency');
    assert.deepEqual(state.meters.channels[6], {});
    assert.equal(state.frequency.channels[1], 639.4);
    assert.equal(state[X('txBlock')].channels[5], '606');
    for (const [id, [ch, value, ok]] of Object.entries(SAMPLES)) {
      for (const k of Object.keys(state)) delete state[k];
      await profile.apply(d, { propertyId: id, value, ...(ch ? { channelIndex: ch } : {}) }, emit);
      assert.ok(ok(state), `${id} reported its read-back: ${JSON.stringify(state).slice(0, 300)}`);
    }
  }));

test('bad values are a 400', () =>
  withUnit(async (d) => {
    await d.open();
    const emit = () => {};
    const bad = [
      { propertyId: 'smartNr', channelIndex: 1, value: 'Loud' },
      { propertyId: 'frequency', channelIndex: 7, value: 600 },
      { propertyId: 'frequency', channelIndex: 1, value: 'high' },
      { propertyId: 'mute', channelIndex: 1, value: 'yes' },
      { propertyId: 'channelName', channelIndex: 1, value: 42 },
      { propertyId: 'nonsense', channelIndex: 1, value: 1 },
    ];
    for (const c of bad) {
      await assert.rejects(profile.apply(d, c, emit), (err) => err instanceof HttpError && err.status === 400, JSON.stringify(c));
    }
  }));

test('modes 3, 6 and 7 name the systems they work with; the card cell keeps the short name', async () => {
  const { shortMode } = await import('../driver/profiles/common.js');
  assert.equal(v2.compatLabel(3), 'Mode 3 (Sennheiser HiDyn Plus)');
  assert.equal(v2.compatLabel(6), 'Mode 6 (Shure UHF-R)');
  assert.equal(v2.compatLabel(7), 'Mode 7 (Audio Ltd 2020/2040 & Q5X)');
  assert.equal(v2.compatCode('Mode 6 (Shure UHF-R)'), 6);
  assert.deepEqual([3, 6, 7].map((c) => shortMode(v2.compatLabel(c))), ['Mode 3', 'Mode 6', 'Mode 7']);
});

test('group tuning: the entry a channel is on shows as U-02, and picking one tunes the channel', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const state = {};
    const emit = (k, v) => (state[k] = v);
    await profile.apply(d, { propertyId: 'groupTuning', channelIndex: 1, value: 'U' }, emit);
    const list = profile.properties(d).find((p) => p.id === 'groupEntryU');
    assert.deepEqual(list.value.options, ['01 · 614.400 MHz', '02 · 615.000 MHz']);
    assert.ok(!profile.properties(d).some((p) => p.id === 'groupEntryV'), 'an empty group offers no list');
    await profile.apply(d, { propertyId: 'groupEntryU', channelIndex: 1, value: '02 · 615.000 MHz' }, emit);
    assert.equal(state.frequency.channels[1], 615);
    assert.equal(state[X('groupChannel')].channels[1], 'U-02');
    assert.equal(state[X('groupEntry')].channels[1], '02 · 615.000 MHz');
  }));

test('every Venue 2 settings section starts collapsed, and every grouped setting has its section', () => {
  assert.deepEqual(profile.propertyGroups.filter((g) => g.collapsed !== true).map((g) => g.id), []);
  const groups = new Set(profile.propertyGroups.map((g) => g.id));
  for (const p of profile.properties()) if (p.group) assert.ok(groups.has(p.group), `${p.id} is in group ${p.group}`);
});

test('talkback leaves on another channel: its own output is not offered, and the wire counts from 0', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const outs = profile.properties(d).filter((p) => p.id === 'talkbackOutput');
    assert.deepEqual(outs.find((p) => p.channelIndex === 2).value.options, ['Ch 1', 'Ch 3', 'Ch 4', 'Ch 5', 'Ch 6']);
    assert.ok(!outs.some((p) => p.channelIndex === 6), 'an empty slot has none');
    const emit = () => {};
    await profile.apply(d, { propertyId: 'talkbackOutput', channelIndex: 2, value: 'Ch 5' }, emit);
    assert.ok(fake.log.some((l) => /^rxtboutch\(\*\)=\{[\d,]+\}$/.test(l) && l.split('{')[1].split(',')[1] === '4'));
    await assert.rejects(profile.apply(d, { propertyId: 'talkbackOutput', channelIndex: 2, value: 'Ch 2' }, emit), (e) => e.status === 400);
  }));

test('IR send: waits while the unit is busy, then sends frequency, mode and step with a checksum', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.irBusy = 2;
    const state = {};
    const emit = (k, v) => (state[k] = v);
    await profile.apply(d, { propertyId: 'irSync', channelIndex: 3, value: 'Send to the transmitter' }, emit);
    assert.equal(fake.log.filter((l) => /^txsendset\s*\?$/.test(l)).length, 3, 'asked until free');
    // slot 3: 482.350 MHz, wideband A1, pilot block 470 (starts 470.100), Digital Hybrid (4), 25 kHz steps
    assert.deepEqual(fake.irSent, { slot: 3, text: v2.irSendText({ pilotBlock: '470', frequencyKhz: 482_350, compat: 4, stepKhz: 25 }) });
    assert.match(fake.irSent.text, /^irblk=470;channel=490;compat=4;tuning=1;#[0-9A-F]{1,2}$/);
    assert.match(state[X('irSyncResult')].channels[3], /^Sent: done \d\d:\d\d$/);
    assert.equal(v2.irCompatCode(15), 13, 'NU Digital Hybrid goes by IR as 13');
  }));

test('a module scan: one module at a time, read as a wrapping run of points over its block', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await d.startScan(1);
    assert.ok(fake.log.includes('rxscaninit(1)=1'));
    assert.ok(fake.log.includes('rxscan(*)={1,0,0,0,0,0}'));
    const geo = v2.scanGeometry('C1');
    assert.deepEqual(geo, { startKhz: 613_400, stepKhz: 100, points: 788 });
    let levels;
    for (let i = 0; i < 8; i++) levels = await d.readScan(1);
    assert.equal(levels.length, 788);
    assert.ok(levels.every((b) => b > 0), 'every point filled after a full lap, wrapping at the end');
    // channel 1 sits at 639.4 MHz: point (639400 - 613400) / 100
    assert.ok(v2.scanLevelDbm(levels[260]) > -75);
    await d.stopScan();
    assert.ok(fake.log.includes('rxscan(*)={0,0,0,0,0,0}'));
    assert.equal(profile.scan.passive, undefined, 'a scan takes the module off air: it needs permission');
  }));

test('battery timer reset and step size; a narrowband block keeps the frequency inside it', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const emit = () => {};
    await profile.apply(d, { propertyId: 'resetBatteryTimer', channelIndex: 2, value: true }, emit);
    assert.ok(fake.log.includes('txbtime(2)=0'));
    await assert.rejects(profile.apply(d, { propertyId: 'txBlock', channelIndex: 3, value: '25' }, emit), (e) => e.status === 400);
    await profile.apply(d, { propertyId: 'txBlock', channelIndex: 3, value: 'Wideband' }, emit);
    assert.ok(fake.log.includes('txblock(3)="A1"'));
  }));

test('in Ratio diversity both cards of a slot pair show both slot levels; Switched shows one', async () => {
  const { reportFast: rf } = await import('../driver/profiles/venue2.js');
  const slot = (rfDbm, extra = {}) => ({ present: true, powered: true, link: true, rfDbm, audioDb: -20, audioRaw: 0, diversity: 1, pllLock: true, batteryVolts: 1.5, batteryTimerMin: 0, batteryPercent: 80, battWarn: 0, ...extra });
  const fast = [slot(-60), slot(-70), slot(-55), slot(-65), { present: false }, { present: false }];
  const rx = [{ diversityMode: 1 }, { diversityMode: 1 }, { diversityMode: 0 }, { diversityMode: 0 }, {}, {}];
  const seen = new Map();
  rf((k, v) => seen.set(k, v), fast, rx);
  const m = seen.get('meters').channels;
  assert.deepEqual([m[1].rf1, m[1].rf2, m[2].rf1, m[2].rf2], [-60, -70, -60, -70]);
  assert.equal(m[3].rf1, -55);
  assert.equal(m[3].rf2, undefined);
  const X = (k) => seen.get(`x.lectrosonics.${k}`).channels;
  assert.deepEqual([X('diversityPaired')[1], X('diversityPaired')[2], X('diversityPaired')[3]], [true, true, false]);
  assert.deepEqual([X('rfLabel')[1], X('rf2Label')[1], X('rfLabel')[3]], ['Slot 1', 'Slot 2', 'RF']);
  assert.equal(X('antenna')[2], 'Ratio');
});
