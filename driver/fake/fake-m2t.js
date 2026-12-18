// FakeM2t: a TCP server that answers like an M2T (or, by its id, an M2T-X).
// It holds a full unit state, builds the poll page in the unit's layout, and
// applies set commands, so the driver and the adapter can be tested end to
// end with no hardware. It also backs the plugin's "simulate a unit" option.

import { HexWriter } from '../lecnet/hex.js';
import { parseList, unquote } from '../lecnet/reply.js';
import { FakeLecnet, SET_RE, QUERY_RE, PAGE_RE } from './fake-server.js';
import * as m2t from '../models/m2t.js';

export function defaultState() {
  return {
    id: 'M2T',
    serial: '0000021',
    version: '4.1.02',
    hversion: 'M2T-2',
    fpgaver: '1.07',
    band: 'A1B1',
    poll2: true,
    frame: {
      description: 'IEM RACK 1',
      panelLock: false,
      dhcp: false,
      rxHasKey: false,
      keyPolicy: 3,
      scanCounter: 255,
      backlight: 3,
      ip: '192.0.2.41',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      mac: '00:00:5E:00:53:21',
      tcpPort: 4080,
    },
    channels: [
      { name: 'DRUMS MIX', frequencyKhz: 518_500, rfOn: true, pllLock: true, powerIndex: 1, compat: 0, inputNames: ['DRUM L', 'DRUM R'] },
      { name: 'VOX MIX', frequencyKhz: 530_250, rfOn: true, pllLock: true, powerIndex: 2, compat: 0, inputNames: ['VOX L', 'VOX R'] },
    ].map((c) => ({
      ...c,
      inputs: c.inputNames.map((name) => ({ name, mute: false, type: 0, clip: false, phaseInverted: false, meterDb: -20, level: 1, trim: 0 })),
      beltpack: {
        name: c.name,
        panelLock: false,
        useTxName: true,
        earpieceMono: false,
        width: 100,
        balance: 0,
        mixVolume: [100, 100],
        hfCorner: 1,
        hfGain: 1,
        preGain: 0,
        limiter: 3,
        batteryType: 1,
        volumeLock: false,
        taperLinear: false,
        masterVolume: 70,
        lcdTimeout: 1,
        mixMode: 0,
        meterMode: 0,
        batteryAlert: true,
        ledMode: 0,
      },
    })),
  };
}

// --- the page -----------------------------------------------------------------

const b = (v, n) => (v ? 1 << n : 0);
/** dBFS -> the meter byte: half-dB steps, 40 at full scale. */
const meterByte = (db) => Math.max(-128, Math.min(127, Math.round(db * 2) + 40));

/** The page for `poll2` (with flags E) or `poll` (without), in this firmware's layout. */
export function buildPage(poll, s) {
  const f = m2t.featuresOf(s.id, s.version);
  const [A, B] = s.channels;
  const ins = s.channels.flatMap((c) => c.inputs);
  const bps = s.channels.map((c) => c.beltpack);
  const w = new HexWriter();
  w.str(s.frame.description, m2t.DESC_BYTES);
  w.zeros(10);
  w.s32le(A.frequencyKhz).s32le(B.frequencyKhz);
  w.str(A.name, m2t.NAME_BYTES).str(B.name, m2t.NAME_BYTES);
  for (const i of ins) w.str(i.name, m2t.NAME_BYTES);
  w.u8(b(A.rfOn, 0) | b(ins[0].mute, 1) | b(ins[1].mute, 2) | b(ins[0].type, 3) | b(ins[1].type, 4) | b(ins[0].clip, 5) | b(ins[1].clip, 6) | b(B.rfOn, 7));
  w.u8(b(ins[2].mute, 0) | b(ins[3].mute, 1) | b(ins[2].type, 2) | b(ins[3].type, 3) | b(ins[2].clip, 4) | b(ins[3].clip, 5) | b(s.frame.panelLock, 6) | b(s.frame.dhcp, 7));
  w.u8(ins.reduce((x, i, k) => x | b(i.phaseInverted, k), 0) | b(A.pllLock, 4) | b(B.pllLock, 5) | b(s.frame.rxHasKey, 6));
  w.u8(s.frame.keyPolicy);
  for (const i of ins) w.s8(meterByte(i.meterDb));
  for (const i of ins) w.s8(meterByte(i.meterDb + 3));
  for (const i of ins) w.u8(i.level);
  for (const i of ins) w.s8(i.trim);
  w.u8(A.powerIndex).u8(B.powerIndex);
  w.u8(b(bps[0].panelLock, 0) | b(bps[1].panelLock, 1) | b(bps[0].useTxName, 2) | b(bps[1].useTxName, 3) | b(bps[0].ledMode === 1, 4) | b(bps[1].ledMode === 1, 5) | b(bps[0].earpieceMono, 6) | b(bps[1].earpieceMono, 7));
  for (const p of bps) w.u8(p.width);
  for (const p of bps) w.s8(p.balance);
  for (const p of bps) p.mixVolume.forEach((v) => w.s8(v));
  for (const p of bps) w.u8(p.hfCorner);
  for (const p of bps) w.s8(p.hfGain);
  for (const p of bps) w.s8(p.preGain);
  for (const p of bps) w.s8(p.limiter);
  w.u8(s.frame.scanCounter);
  for (const p of bps) w.u8(p.batteryType);
  if (f.x) {
    // an M2T-X leaves these bytes spare: three, or two before master volume existed
    w.zeros(f.masterVolume ? 3 : 2);
  } else {
    w.u8(b(bps[0].volumeLock, 0) | b(bps[1].volumeLock, 1) | b(bps[0].taperLinear, 2) | b(bps[1].taperLinear, 3) | ((A.compat & 3) << 4) | ((B.compat & 3) << 6));
    if (f.masterVolume) for (const p of bps) w.u8(p.masterVolume);
  }
  for (const p of bps) w.u8(p.lcdTimeout);
  for (const p of bps) w.u8(p.mixMode);
  for (const p of bps) w.u8(p.meterMode);
  for (const p of bps) w.str(p.name, m2t.NAME_BYTES);
  if (poll === 'poll2') w.u8(b(bps[0].batteryAlert, 0) | b(bps[1].batteryAlert, 1) | ((bps[0].ledMode & 3) << 2) | ((bps[1].ledMode & 3) << 4));
  w.u8(s.frame.backlight);
  w.zeros(2);
  w.dotted(s.frame.gateway);
  w.dotted(s.frame.netmask);
  w.hexBytes(s.frame.mac, 6);
  w.u16le(s.frame.tcpPort);
  w.u16le(80).u16le(0);
  w.dotted(s.frame.ip);
  w.u8(0);
  return w.toHex();
}

// --- the server ---------------------------------------------------------------

const INPUT_FIELDS = Object.freeze({
  txafmute: { field: 'mute', ok: (v) => v === 0 || v === 1, put: (v) => v === 1 },
  txafphase: { field: 'phaseInverted', ok: (v) => v === 0 || v === 1, put: (v) => v === 1 },
  txafinlevel: { field: 'level', ok: (v) => v === 0 || v === 1, put: (v) => v },
  txaftrim: { field: 'trim', ok: (v) => v >= m2t.TRIM.min && v <= m2t.TRIM.max, put: (v) => v },
  txaftype: { field: 'type', ok: (v) => v === 0 || v === 1, put: (v) => v },
});

export class FakeM2t extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
  }

  /** Move the input meters a little, like a live unit. */
  animate(intervalMs = 100) {
    this.every(intervalMs, () => {
      for (const ch of this.state.channels) {
        for (const i of ch.inputs) {
          i.meterDb = Math.max(m2t.METER_FLOOR_DB, Math.min(0, i.meterDb + Math.round((Math.random() - 0.5) * 8)));
          i.clip = i.meterDb >= -1;
        }
      }
    });
  }

  answer(line) {
    let m;
    if ((m = PAGE_RE.exec(line))) {
      const poll = m[1].toLowerCase();
      if (poll === 'poll2' && this.state.poll2) return `OK $${buildPage('poll2', this.state)}`;
      if (poll === 'poll') return `OK $${buildPage('poll', this.state)}`;
      return 'ERROR';
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase());
    if ((m = SET_RE.exec(line))) return this.set(m[1].toLowerCase(), m[2], m[3]) ? 'OK' : 'ERROR';
    return 'ERROR';
  }

  query(name) {
    const s = this.state;
    switch (name) {
      case 'id':
      case 'serial':
      case 'version':
      case 'hversion':
      case 'fpgaver':
      case 'band':
        return `OK "${s[name]}"`;
      case 'desc':
        return `OK "${s.frame.description}"`;
      default:
        return 'ERROR';
    }
  }

  set(name, index, raw) {
    const s = this.state;
    const num = (v) => (/^-?\d+$/.test(String(v).trim()) ? Number.parseInt(v, 10) : NaN);
    const idx = index == null ? [] : index.split(',').map((p) => p.trim());

    if (name === 'desc') {
      if (index != null) return false;
      s.frame.description = unquote(raw).slice(0, m2t.DESC_BYTES);
      return true;
    }

    // per channel: name(ch)=v or name(*)={a,b}
    const CHANNEL = ['txrfname', 'txcompat', 'txrfenable', 'txrfpwr', 'txrffreq'];
    if (CHANNEL.includes(name)) {
      if (idx.length !== 1) return false;
      const all = idx[0] === '*';
      const values = all ? parseList(raw) : [unquote(raw)];
      const targets = all ? [0, 1] : [num(idx[0]) - 1];
      if (all ? values.length !== 2 : !s.channels[targets[0]]) return false;
      const tuning = m2t.tuningOf(s.id, s.band);
      const powers = m2t.powerLevelsOf(s.id).length;
      const check = {
        txrfname: () => true,
        txcompat: (v) => v === 0 || v === 1,
        txrfenable: (v) => v === 0 || v === 1,
        txrfpwr: (v) => v >= 0 && v < powers,
        txrffreq: (v) => v >= tuning.minKhz && v <= tuning.maxKhz && v % tuning.stepKhz === 0,
      }[name];
      if (name !== 'txrfname' && values.some((v) => !check(num(v)))) return false;
      targets.forEach((t, k) => {
        const c = s.channels[t];
        const v = values[all ? k : 0];
        if (name === 'txrfname') c.name = String(v).slice(0, m2t.NAME_BYTES);
        if (name === 'txcompat') c.compat = num(v);
        if (name === 'txrfenable') c.rfOn = num(v) === 1;
        if (name === 'txrfpwr') c.powerIndex = num(v);
        if (name === 'txrffreq') c.frequencyKhz = num(v);
      });
      return true;
    }

    // per input: name(ch,in)=v or name(*,*)={A1,A2,B1,B2}
    if (name === 'txafname' || INPUT_FIELDS[name]) {
      if (idx.length !== 2) return false;
      const all = idx[0] === '*' && idx[1] === '*';
      const values = all ? parseList(raw) : [unquote(raw)];
      let targets;
      if (all) {
        if (values.length !== 4) return false;
        targets = [0, 1, 2, 3];
      } else {
        const ch = num(idx[0]);
        const input = num(idx[1]);
        if (!(ch >= 1 && ch <= 2 && input >= 1 && input <= 2)) return false;
        targets = [(ch - 1) * 2 + (input - 1)];
      }
      const ins = s.channels.flatMap((c) => c.inputs);
      if (name === 'txafname') {
        targets.forEach((t, k) => (ins[t].name = String(values[all ? k : 0]).slice(0, m2t.NAME_BYTES)));
        return true;
      }
      const spec = INPUT_FIELDS[name];
      if (values.some((v) => !spec.ok(num(v)))) return false;
      targets.forEach((t, k) => (ins[t][spec.field] = spec.put(num(values[all ? k : 0]))));
      return true;
    }
    return false;
  }
}
