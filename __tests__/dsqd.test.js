// The DSQD dialect: page layouts pinned byte by byte, and the device driver
// against the simulated unit.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as dsqd from '../driver/models/dsqd.js';
import { DsqdDevice } from '../driver/models/dsqd-device.js';
import { FakeDsqd, defaultState, buildPage } from '../driver/fake/fake-dsqd.js';

const hexOf = (bytes) => Buffer.from(bytes).toString('hex').toUpperCase();

/** One channel's fast block, written out by hand at the documented offsets. */
function fastChannel({ s1 = 0, s2 = 0, rssi = 0, peak = 0, avg = 0, pct = 0, tenths = 0, timer = 0, mv = 0, evm = 0 } = {}) {
  const b = Buffer.alloc(dsqd.FAST_BYTES);
  b[0] = s1;
  b[1] = s2;
  b.writeUInt16LE(rssi, 3);
  b.writeInt8(peak, 5);
  b.writeInt8(avg, 6);
  b[7] = pct;
  b[8] = tenths;
  b.writeUInt16LE(timer, 9);
  b[11] = mv;
  b[12] = evm;
  return b;
}

test('the fast block: 31 bytes per channel at fixed offsets', () => {
  const ch1 = fastChannel({ s1: 0b1011_1011, s2: 0b101, rssi: 200, peak: -20, avg: -41, pct: 63, tenths: 14, timer: 125, mv: 37, evm: 1 });
  const rest = Buffer.concat([fastChannel(), fastChannel(), fastChannel()]);
  const { fast, body } = dsqd.parsePage('pollrx', hexOf(Buffer.concat([ch1, rest])));
  assert.equal(body, null, 'no body when the page carries the fast block only');
  const f = fast[0];
  assert.equal(f.pllLock, true);
  assert.equal(f.link, true);
  assert.equal(f.keysMatch, false);
  assert.equal(f.unsquelched, true);
  assert.equal(f.antennaA, true);
  assert.equal(f.battLow, true, 'bit 5');
  assert.equal(f.battCritical, false, 'bit 6');
  assert.equal(f.battTimerExpired, true, 'bit 7');
  assert.equal(f.talkbackActive, true);
  assert.equal(f.txMute, false);
  assert.equal(f.scanning, true);
  assert.equal(f.rfDbm, 200 / 4 - 107);
  assert.equal(f.audioPeakDb, -10);
  assert.equal(f.audioDb, -20.5);
  assert.equal(f.batteryPercent, 63);
  assert.equal(f.batteryVolts, 1.437, '14 tenths of a volt plus 37 mV');
  assert.equal(f.batteryTimerMin, 125);
  assert.equal(f.evm, true);
  assert.equal(fast[1].link, false);
});

test('pollrx: 38 bytes per channel after the fast block', () => {
  const rx = Buffer.alloc(dsqd.RX_BYTES * 4, 0);
  const o = dsqd.RX_BYTES * 2; // channel 3
  rx[o] = 0b0010_0111; // powered, phase inverted, mute, talkback output 3
  rx[o + 1] = 2;
  Buffer.from('LEAD VOX\0', 'latin1').copy(rx, o + 2);
  rx[o + 17] = 3;
  rx.writeInt32LE(614125, o + 18);
  rx.writeInt32LE(614100, o + 22);
  rx.writeInt8(-12, o + 26);
  rx[o + 27] = 2;
  rx.writeUInt16LE(470, o + 28);
  rx[o + 32] = 1;
  const fast = Buffer.alloc(dsqd.FAST_BYTES * 4);
  const { body } = dsqd.parsePage('pollrx', hexOf(Buffer.concat([fast, rx])));
  assert.deepEqual(body[2], {
    powered: true,
    phaseInverted: true,
    mute: true,
    talkback: false,
    talkbackOutput: 3,
    groupTuning: 2,
    name: 'LEAD VOX',
    compat: 3,
    frequencyKhz: 614125,
    frequencyRtKhz: 614100,
    audioLevel: -12,
    smartNr: 2,
    pilotBlock: 470,
    pilotBlockRt: 0,
    diversity: 1,
  });
});

test('pollug: group entries are big-endian, in 25 kHz units, with FFFF empty', () => {
  const ug = Buffer.alloc(dsqd.BODY_BYTES.pollug, 0xff);
  ug.writeUInt16BE(470_100 / 25, 0);
  ug.writeUInt16BE(614_375 / 25, 2);
  Buffer.from('MAIN\0', 'latin1').copy(ug, 4 * 32 * 2);
  const { body } = dsqd.parsePage('pollug', hexOf(Buffer.concat([Buffer.alloc(dsqd.FAST_BYTES * 4), ug])));
  assert.deepEqual(body[0], { id: 'U', frequencies: [470_100, 614_375], name: 'MAIN' });
  assert.deepEqual(body[1].frequencies, []);
});

test('every simulated page has the length the layout says', () => {
  const s = defaultState();
  for (const poll of ['pollrx', 'polltx', 'pollmf', 'pollug', 'polltt']) {
    assert.equal(buildPage(poll, s).length / 2, dsqd.pageBytes(poll), poll);
  }
});

test('compatibility modes round-trip between codes and labels', () => {
  for (const m of dsqd.COMPAT_MODES) assert.equal(dsqd.compatCode(dsqd.compatLabel(m.code)), m.code);
  assert.equal(dsqd.compatLabel(42), 'Mode 42');
  assert.equal(dsqd.isHybrid(3), true);
  assert.equal(dsqd.isHybrid(0), false);
});

// --- the driver against the simulated unit ----------------------------------

async function withUnit(fn, state) {
  const fake = new FakeDsqd(state);
  const port = await fake.start();
  const d = new DsqdDevice({ host: '127.0.0.1', port, pollGapMs: 5, client: { timeoutMs: 10_000 } });
  try {
    await fn(d, fake);
  } finally {
    d.close();
    await fake.stop();
  }
}

test('open() identifies the unit and reads everything once', () =>
  withUnit(async (d) => {
    const identity = await d.open();
    assert.deepEqual(identity, { model: 'DSQD', serial: '0000001', firmware: '2.1.04', hardware: 'DSQD-1' });
    assert.equal(d.state.rx.length, 4);
    assert.equal(d.state.rx[0].name, 'LEAD VOX');
    assert.equal(d.state.mf.description, 'STAGE LEFT RACK');
    assert.equal(d.state.ug[0].frequencies[0], 470_100);
    assert.equal(d.features.testTones, true);
  }));

test('a unit that is not a DSQD is refused by name', async () => {
  const s = defaultState();
  s.id = 'M2T';
  await withUnit(async (d) => {
    await assert.rejects(d.open(), /is an M2T, not a DSQD/);
  }, s);
});

test('a per-channel write is read back from a fresh page', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const rx = await d.setChannel(2, 'frequencyKhz', 600_000);
    assert.equal(rx[1].frequencyKhz, 600_000);
    assert.equal(fake.state.channels[1].rx.frequencyKhz, 600_000);
    assert.ok(fake.log.includes('rxfreq(2)=600000'));
  }));

test('an all-channel setting sends the other channels their current values', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].rx.audioLevel = 4;
    await d.poll('pollrx');
    const rx = await d.setArray(3, 'audioLevel', -10);
    assert.ok(fake.log.includes('rxalevel(*)={4,0,-10,0}'));
    assert.deepEqual(rx.map((r) => r.audioLevel), [4, 0, -10, 0]);
  }));

test('a refused write is an error, and the unit keeps its value', () =>
  withUnit(async (d, fake) => {
    await d.open();
    await assert.rejects(d.setChannel(1, 'frequencyKhz', 700_000), /refused/);
    assert.equal(fake.state.channels[0].rx.frequencyKhz, 512_125);
  }));

test('a name with a quote never reaches the unit', () =>
  withUnit(async (d, fake) => {
    await d.open();
    const before = fake.log.length;
    await assert.rejects(d.setChannel(1, 'name', 'SAY "HI"'), /cannot contain/);
    assert.equal(fake.log.length, before);
  }));

test('polling keeps the picture current and announces a lost connection', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[0].rx.name = 'CHANGED';
    await new Promise((resolve) => d.on('rx', (rx) => rx[0].name === 'CHANGED' && resolve()));
    const lost = new Promise((resolve) => d.once('lost', resolve));
    fake.dropClients();
    assert.match((await lost).message, /closed the connection/);
  }));

test('a change of user groups on the unit is fetched', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.groups[1].frequencies = [520_000];
    fake.state.mf.groupCounter += 1;
    await new Promise((resolve) => d.on('ug', (ug) => ug[1].frequencies[0] === 520_000 && resolve()));
  }));

test('diversity is set per pair of channels, and the other pair keeps its mode', () =>
  withUnit(async (d, fake) => {
    await d.open();
    fake.state.channels[2].rx.diversity = 2;
    fake.state.channels[3].rx.diversity = 2;
    await d.poll('pollrx');
    const rx = await d.setDiversity(2, 1);
    assert.ok(fake.log.includes('rxdivmode(*)={1,2}'), 'one value per pair; pair 2 keeps frequency diversity');
    assert.deepEqual(rx.map((r) => r.diversity), [1, 1, 2, 2]);
    await assert.rejects(d.setDiversity(1, 7), /does not exist/);
  }));

test('diversity labels follow the hardware: vector on current units, ratio on the first generation', () => {
  assert.deepEqual([...dsqd.diversityModes('DSQD-1')], ['Switched', 'Vector', 'Frequency']);
  assert.deepEqual([...dsqd.diversityModes('DSQD-0')], ['Switched', 'Ratio', 'Frequency']);
  assert.deepEqual([1, 2, 3, 4].map(dsqd.pairLeader), [1, 1, 3, 3]);
});

test('a pair in vector diversity shows antenna A and B levels on both its cards; switched and frequency show one', async () => {
  const { reportFast } = await import('../driver/profiles/dsqd.js');
  const fast = [100, 140, 60, 80].map((rssiRaw) => ({
    link: true, pllLock: true, antennaA: true, rssiRaw, rfDbm: rssiRaw / 4 - 107, audioDb: -20, audioPeakDb: -10,
    batteryPercent: rssiRaw, batteryVolts: 1.4, batteryTimerMin: 60, txMute: false, keysMatch: true, talkbackActive: false, scanning: false,
  }));
  const rx = [1, 1, 2, 2].map((diversity) => ({ diversity, powered: true }));
  const seen = new Map();
  reportFast((k, v) => seen.set(k, v), fast, rx);
  const m = seen.get('meters').channels;
  assert.deepEqual([m[1].rf1, m[1].rf2], [-82, -72], 'pair 1 in vector: channel 1 is antenna A, channel 2 antenna B');
  assert.deepEqual([m[2].rf1, m[2].rf2], [-82, -72], 'the second card of the pair shows the same receiver');
  assert.equal(m[2].af, -20);
  assert.equal(m[3].rf2, undefined, 'frequency diversity keeps one level per channel');
  assert.deepEqual(seen.get('x.lectrosonics.rfLabel').channels, { 1: 'Ant A', 2: 'Ant A', 3: 'RF', 4: 'RF' });
  assert.deepEqual(seen.get('x.lectrosonics.diversityPaired').channels, { 1: true, 2: true, 3: false, 4: false });
  assert.deepEqual(seen.get('battery').channels[2], { percent: 100 }, 'the pair reads its transmitter battery on its first channel');
  assert.equal(seen.get('x.lectrosonics.antenna').channels[1], 'A+B');
});

test('group tuning: the card shows the entry the channel is on, or that it is off the list', async () => {
  const { reportGroups } = await import('../driver/profiles/dsqd.js');
  const ug = [{ id: 'U', name: 'MAIN', frequencies: [470_100, 512_125, 527_300] }, { id: 'V', name: 'V', frequencies: [] }];
  const rx = [
    { groupTuning: 1, frequencyKhz: 527_300 },
    { groupTuning: 1, frequencyKhz: 530_000 },
    { groupTuning: 0, frequencyKhz: 512_125 },
    { groupTuning: 2, frequencyKhz: 512_125 },
  ];
  const seen = new Map();
  reportGroups((k, v) => seen.set(k, v), rx, ug);
  assert.deepEqual(seen.get('x.lectrosonics.groupChannel').channels, { 1: 'U-03', 2: 'U --', 3: '', 4: 'V --' });
  assert.deepEqual(seen.get('x.lectrosonics.groupEntry').channels, { 1: '03 · 527.300 MHz', 2: '', 3: '', 4: '' });
});

test('group tuning: each group with entries offers them, and picking one tunes the channel', async () => {
  const { default: profile } = await import('../driver/profiles/dsqd.js');
  const state = defaultState();
  state.groups[1].frequencies = [];
  await withUnit(async (d, fake) => {
    await d.open();
    const props = profile.properties(d);
    const u = props.find((p) => p.id === 'groupEntryU');
    assert.equal(u.label, 'Group U (MAIN) frequency');
    assert.deepEqual(u.visibleWhen, { property: 'groupTuning', in: ['U'] });
    assert.equal(u.value.options[3], '04 · 527.300 MHz');
    assert.equal(props.find((p) => p.id === 'groupEntryV'), undefined, 'an empty group offers no list');
    const seen = new Map();
    await profile.apply(d, { propertyId: 'groupEntryU', channelIndex: 1, value: '06 · 600.000 MHz' }, (k, v) => seen.set(k, v));
    assert.equal(fake.state.channels[0].rx.frequencyKhz, 600_000);
    assert.ok(fake.log.includes('rxfreq(1)=600000'));
    assert.equal(seen.get('x.lectrosonics.groupChannel').channels[1], 'U-06');
    await assert.rejects(profile.apply(d, { propertyId: 'groupEntryU', channelIndex: 1, value: '99 · 1.000 MHz' }, () => {}), (e) => e.status === 400);
  }, state);
});

test('the settings pair Group tuning with its list, and show the preset under Frequency', async () => {
  const { default: profile } = await import('../driver/profiles/dsqd.js');
  await withUnit(async (d) => {
    await d.open();
    const ids = profile.properties(d).map((p) => p.id);
    assert.deepEqual(ids.slice(1, 5), ['channelName', 'frequency', 'mute', 'groupPreset'], 'the preset is the fourth field: under Frequency');
    const at = ids.indexOf('groupTuning');
    assert.deepEqual(ids.slice(at, at + 5), ['groupTuning', 'groupEntryU', 'groupEntryV', 'groupEntryW', 'groupEntryX'], 'the lists follow Group tuning; one shows at a time');
    const preset = profile.properties(d).find((p) => p.id === 'groupPreset');
    assert.equal(preset.access, 'readOnly');
    assert.deepEqual(preset.visibleWhen, { property: 'groupTuning', in: ['U', 'V', 'W', 'X'] });
    assert.deepEqual(d.state.ug.map((g) => g.frequencies.length), [32, 24, 16, 12], 'the simulated unit has four populated groups');
    for (const g of d.state.ug) for (const khz of g.frequencies) assert.ok(khz % 25 === 0 && khz >= 470_100 && khz <= 614_375, `${khz} kHz is tunable`);
  });
});

test('battery type: set on the receiver in a hybrid mode, shown from the transmitter in digital, refused there', async () => {
  const { default: profile } = await import('../driver/profiles/dsqd.js');
  await withUnit(async (d, fake) => {
    await d.open();
    const seen = new Map();
    const emit = (k, v) => seen.set(k, v);
    profile.reportAll(d, emit);
    // channel 1 is digital (its transmitter reports AA Lithium), channel 3 is NA Hybrid
    assert.equal(seen.get('x.lectrosonics.batteryType').channels[1], 'AA Lithium');
    const prop = profile.properties(d).find((p) => p.id === 'batteryType');
    assert.deepEqual(prop.value.options, ['AA Alkaline', 'AA Lithium', '9V Alkaline', '9V Lithium', 'LB-50 Lithium']);
    assert.deepEqual(prop.visibleWhen, { property: 'mode', in: ['NA Hybrid', 'EU Hybrid', 'NU Hybrid', 'JA Hybrid'] });
    await profile.apply(d, { propertyId: 'batteryType', channelIndex: 3, value: '9V Lithium' }, emit);
    assert.ok(fake.log.includes('txbatt(3)=3'));
    assert.equal(fake.state.channels[2].tx[1].batteryType, 3);
    assert.equal(seen.get('x.lectrosonics.batteryType').channels[3], '9V Lithium');
    const before = fake.log.length;
    await assert.rejects(profile.apply(d, { propertyId: 'batteryType', channelIndex: 1, value: 'AA Alkaline' }, emit), (e) => e.status === 409 && /set on the transmitter itself/.test(e.message));
    assert.equal(fake.log.filter((l) => l.startsWith('txbatt')).length, fake.log.slice(0, before).filter((l) => l.startsWith('txbatt')).length, 'nothing sent');
    await assert.rejects(profile.apply(d, { propertyId: 'batteryType', channelIndex: 3, value: 'NiCad' }, emit), (e) => e.status === 400);
  });
});

test('talkback: enable and output channel, in the modes that carry it', async () => {
  const { default: profile } = await import('../driver/profiles/dsqd.js');
  const state = defaultState();
  state.channels[1].rx.compat = 1; // channel 2 in Duet: no talkback
  await withUnit(async (d, fake) => {
    await d.open();
    const props = profile.properties(d);
    const out1 = props.find((p) => p.id === 'talkbackOutput' && p.channelIndex === 1);
    assert.deepEqual(out1.value.options, ['Ch 2', 'Ch 3', 'Ch 4'], 'any channel but its own');
    assert.deepEqual(out1.visibleWhen, { property: 'talkback', in: [true] });
    assert.ok(!props.find((p) => p.id === 'talkback').visibleWhen.in.some((m) => /Duet/.test(m)), 'not offered in Duet');
    const seen = new Map();
    const emit = (k, v) => seen.set(k, v);
    await profile.apply(d, { propertyId: 'talkback', channelIndex: 1, value: true }, emit);
    assert.ok(fake.log.includes('rxtben(*)={1,0,0,0}'), 'all four channels at once');
    await profile.apply(d, { propertyId: 'talkbackOutput', channelIndex: 1, value: 'Ch 4' }, emit);
    assert.ok(fake.log.includes('rxtboutch(*)={4,3,4,1}'), 'the others keep their outputs');
    assert.equal(seen.get('x.lectrosonics.talkbackOutput').channels[1], 'Ch 4');
    await assert.rejects(profile.apply(d, { propertyId: 'talkback', channelIndex: 2, value: true }, emit), (e) => e.status === 409 && /carries no talkback/.test(e.message));
    await assert.rejects(profile.apply(d, { propertyId: 'talkbackOutput', channelIndex: 1, value: 'Ch 1' }, emit), (e) => e.status === 400);
  }, state);
});

test('talkback: in frequency diversity a channel carrying its partner\'s talkback cannot take its own', async () => {
  const { default: profile } = await import('../driver/profiles/dsqd.js');
  const state = defaultState();
  for (const c of state.channels.slice(2)) c.rx.diversity = 2;
  state.channels[2].rx.talkback = true;
  state.channels[2].rx.talkbackOutput = 4;
  await withUnit(async (d) => {
    await d.open();
    await assert.rejects(profile.apply(d, { propertyId: 'talkback', channelIndex: 4, value: true }, () => {}), (e) => e.status === 409 && /carries the talkback of channel 3/.test(e.message));
    await profile.apply(d, { propertyId: 'talkback', channelIndex: 4, value: false }, () => {});
  }, state);
});

test('the digital modes are D2, DCHX and HDM; hybrid and digital carry talkback, Duet does not', () => {
  assert.deepEqual(dsqd.COMPAT_MODES.filter((m) => dsqd.isDigital(m.code)).map((m) => m.label), ['D2 (Digital)', 'DCHX Left', 'DCHX Right', 'HDM']);
  assert.deepEqual(dsqd.COMPAT_MODES.filter((m) => !dsqd.talkbackAvailable(m.code)).map((m) => m.label), ['Duet Ch 1', 'Duet Ch 2']);
});

test('the unit shows its outputs: analog with Dante, or analog with AES3', () => {
  assert.equal(dsqd.outputsOf('DSQD'), 'Analog + Dante');
  assert.equal(dsqd.outputsOf('DSQD/AES3'), 'Analog + AES3');
});

test('the channel carrying another channel\'s talkback shows TBO, lit only while the talk switch is held', async () => {
  const { reportFast } = await import('../driver/profiles/dsqd.js');
  const fast = [0, 1, 2, 3].map(() => ({ link: true, pllLock: true, antennaA: true, rssiRaw: 120, rfDbm: -77, audioDb: -20, audioPeakDb: -10, batteryPercent: 50, batteryVolts: 1.4, batteryTimerMin: 10, txMute: false, keysMatch: true, talkbackActive: false, scanning: false }));
  const rx = [
    { diversity: 0, powered: true, talkback: true, talkbackOutput: 3 },
    { diversity: 0, powered: true, talkback: true, talkbackOutput: 4 },
    { diversity: 0, powered: true, talkback: false, talkbackOutput: 4 },
    { diversity: 0, powered: true, talkback: false, talkbackOutput: 1 },
  ];
  const seen = new Map();
  reportFast((k, v) => seen.set(k, v), fast, rx);
  assert.deepEqual(seen.get('x.lectrosonics.talkbackFrom').channels, { 1: '', 2: '', 3: 'Ch 1', 4: 'Ch 2' });
  assert.deepEqual(seen.get('x.lectrosonics.talkbackOutActive').channels, { 1: false, 2: false, 3: false, 4: false }, 'unlit until a switch is held');
  fast[0].talkbackActive = true;
  reportFast((k, v) => seen.set(k, v), fast, rx);
  assert.deepEqual(seen.get('x.lectrosonics.talkbackOutActive').channels, { 1: false, 2: false, 3: true, 4: false });
  assert.equal(seen.get('meters').channels[3].rf1, -77, 'channel 3 keeps receiving');
});

// --- everything else the manual describes ---------------------------------------

async function withProfile(fn, state) {
  const { default: profile } = await import('../driver/profiles/dsqd.js');
  await withUnit(async (d, fake) => {
    await d.open();
    const seen = new Map();
    const emit = (k, v) => seen.set(k, v);
    const apply = (propertyId, value, channelIndex) => profile.apply(d, { propertyId, value, ...(channelIndex ? { channelIndex } : {}) }, emit);
    await fn({ d, fake, seen, apply, profile });
  }, state);
}

test('IR sync: send frequency, send all and get all per channel, waiting out the busy reply', () =>
  withProfile(async ({ fake, seen, apply }) => {
    await apply('irSync', 'Send all', 1);
    assert.ok(fake.log.includes('txsendset(1)'));
    assert.ok(fake.log.filter((l) => l === 'irok?').length >= 2, 'polled while the unit reported busy');
    assert.match(seen.get('x.lectrosonics.irSyncResult').channels[1], /^Send all: done \d\d:\d\d$/);
    assert.equal(seen.get('x.lectrosonics.irSync').channels[1], '—', 'the choice returns to —');
    await apply('irSync', 'Send frequency', 3);
    assert.ok(fake.log.includes('txsendfreq(3)'));
    await apply('irSync', 'Get all', 2);
    assert.equal(seen.get('channelName').channels[2], 'FROM TX', 'get all reads the transmitter\'s settings back');
  }));

test('IR sync: two-way transfers are refused in hybrid modes; a failed transfer says so', () =>
  withProfile(async ({ fake, seen, apply }) => {
    await assert.rejects(apply('irSync', 'Get all', 3), (e) => e.status === 409 && /needs a digital transmitter/.test(e.message));
    fake.irFails = true;
    await assert.rejects(apply('irSync', 'Send frequency', 1), (e) => e.status === 409 && /failed/.test(e.message));
    assert.match(seen.get('x.lectrosonics.irSyncResult').channels[1], /^Send frequency: failed/);
  }));

test('encryption: key type, create, wipe and send; Universal needs no key', () =>
  withProfile(async ({ fake, seen, apply }) => {
    await assert.rejects(apply('keyAction', 'Create key'), (e) => e.status === 409 && /Universal/.test(e.message));
    await apply('keyType', 'Shared');
    assert.ok(fake.log.includes('kpolicy=1'));
    assert.equal(seen.get('x.lectrosonics.keyStatus'), 'No key: create one');
    await apply('keyAction', 'Create key');
    assert.equal(seen.get('x.lectrosonics.keyStatus'), 'Key stored');
    await apply('keyAction', 'Send key (IR)');
    assert.ok(fake.log.includes('irsendkey'));
    await apply('keyAction', 'Wipe key');
    assert.equal(seen.get('x.lectrosonics.keyStatus'), 'No key: create one');
    await apply('keyType', 'Volatile');
    await apply('keyAction', 'Create key');
    assert.equal(seen.get('x.lectrosonics.keyStatus'), 'Key held until power-off');
  }));

test('front panel and antenna bias power are set and read back', () =>
  withProfile(async ({ fake, seen, apply }) => {
    await apply('panelLock', true);
    await apply('lcdBrightness', '50%');
    await apply('lcdTimeout', '5 minutes');
    await apply('antennaPower', 'Antenna B');
    assert.deepEqual(fake.log.filter((l) => /^(fplock|fplcdbl|fplcdbltime|phantpwr)=/.test(l)), ['fplock=1', 'fplcdbl=2', 'fplcdbltime=2', 'phantpwr=2']);
    assert.equal(seen.get('x.lectrosonics.panelLock'), true);
    assert.equal(seen.get('x.lectrosonics.lcdBrightness'), '50%');
    assert.equal(seen.get('x.lectrosonics.lcdTimeout'), '5 minutes');
    assert.equal(seen.get('x.lectrosonics.antennaPower'), 'Antenna B');
  }));

test('battery timer alert: on, minutes and off use the unit\'s minutes-1 encoding; reset zeroes the timer', () =>
  withProfile(async ({ d, fake, seen, apply }) => {
    assert.equal(d.features.alertMaxHours, 100, 'firmware 2.1.04 on current hardware allows 100 hours');
    await apply('batteryAlertMinutes', 90, 2);
    assert.ok(fake.log.includes('txbalert(2)=89'));
    assert.equal(seen.get('x.lectrosonics.batteryAlertMinutes').channels[2], 90);
    await apply('batteryAlertOn', false, 2);
    assert.ok(fake.log.includes('txbalert(2)=5999'), 'off is the 100-hour maximum');
    assert.equal(seen.get('x.lectrosonics.batteryAlertOn').channels[2], false);
    await apply('batteryAlertOn', true, 2);
    assert.ok(fake.log.includes('txbalert(2)=239'), 'back on at four hours');
    await apply('resetBatteryTimer', true, 1);
    assert.ok(fake.log.includes('txbtime(1)=0'));
    assert.equal(fake.state.channels[0].fast.batteryTimerMin, 0);
    assert.equal(seen.get('x.lectrosonics.resetBatteryTimer').channels[1], false, 'the switch springs back');
  }));

test('tuning groups: rename and rewrite a group, snapped to the grid, capped at 32', () =>
  withProfile(async ({ fake, seen, apply }) => {
    await apply('groupVName', 'ROAD');
    assert.ok(fake.log.includes('usrgrpname(2)="ROAD"'));
    await apply('groupVList', '600, 512.13 541.975;600');
    assert.deepEqual(fake.state.groups[1].frequencies, [600_000, 512_125, 541_975], 'snapped to 25 kHz, repeats dropped');
    assert.equal(seen.get('x.lectrosonics.groupVList'), '600.000, 512.125, 541.975');
    await assert.rejects(apply('groupVList', 'abc'), (e) => e.status === 400);
    await assert.rejects(apply('groupVList', Array.from({ length: 33 }, (_, i) => 500 + i).join(',')), (e) => e.status === 400 && /at most 32/.test(e.message));
    await apply('groupTransfer', 'Send groups (IR)');
    assert.ok(fake.log.includes('usrgrpsend'));
  }));

test('locale: NA stops tuning at 607.950 MHz, EU tunes to 614.375 MHz', () =>
  withProfile(async ({ d, seen, apply, profile }) => {
    assert.equal(d.features.locale, 'NA');
    assert.equal(profile.properties(d).find((p) => p.id === 'frequency').value.max, 607.95);
    await apply('frequency', 612, 1);
    assert.equal(seen.get('frequency').channels[1], 607.95, 'clamped to the NA limit');
  }));

test('locale EU allows the whole band', async () => {
  const state = defaultState();
  state.locale = 'EU';
  await withProfile(async ({ d, seen, apply, profile }) => {
    assert.equal(profile.properties(d).find((p) => p.id === 'frequency').value.max, 614.375);
    await apply('frequency', 612, 1);
    assert.equal(seen.get('frequency').channels[1], 612);
  }, state);
});

test('every DSQD settings section starts collapsed', async () => {
  const { PROFILES } = await import('../driver/profiles/index.js');
  const groups = PROFILES.find((p) => p.key === 'dsqd').propertyGroups;
  assert.ok(groups.length > 0);
  assert.deepEqual(groups.filter((g) => g.collapsed !== true).map((g) => g.id), []);
});
