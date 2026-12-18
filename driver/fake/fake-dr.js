// FakeDr: a TCP server that answers like a DR frame with its receiver
// modules. It holds a full unit state, builds every poll page in the unit's
// layout, and applies the set commands the plugin sends, so the driver and the
// adapter can be tested end to end with no hardware. It also backs the
// plugin's "simulate a unit" option.

import { HexWriter } from '../lecnet/hex.js';
import { parseList, unquote } from '../lecnet/reply.js';
import { FakeLecnet, SET_RE, QUERY_RE, PAGE_RE } from './fake-server.js';
import * as dr from '../models/dr.js';

const SLOT_DEFAULTS = [
  { name: 'HOST', block: 21, index: 412, present: true, powered: true, link: true },
  { name: 'GUEST 1', block: 21, index: 498, present: true, powered: true, link: true },
  { name: 'GUEST 2', block: 21, index: 611, present: true, powered: true, link: true },
  { name: 'BOOM', block: 22, index: 140, present: true, powered: true, link: false },
  { name: 'SPARE', block: 22, index: 300, present: true, powered: false, link: false },
  { name: '', block: 0, index: 0, present: false, powered: false, link: false },
];

export function defaultState() {
  return {
    id: 'DR',
    serial: '0000002',
    version: '1.4.02',
    hversion: 'DR-1',
    description: 'CART RECEIVERS',
    /** `detect ?` answers this many non-zero replies first. */
    detectPending: 1,
    mf: {
      block: 0,
      panelLock: false,
      lockLevel: 0,
      backlight: 4,
      encryptLevel: false,
      antennaPower: 3,
      aesEnabled: true,
      sampleRate: 48_000,
      outputTypes: [0, 0, 1],
      localClock: true,
      clockTermination: false,
      externalClockPresent: false,
      monitorMode: 0,
      transmitterDocked: false,
      baud: 57_600,
      ip: '192.0.2.60',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      tcpPort: 4080,
      dhcp: false,
      mac: '00:00:5E:00:53:02',
    },
    channels: SLOT_DEFAULTS.map((d, i) => ({
      present: d.present,
      powered: d.powered,
      mainAttn: 8,
      monitorAttn: 10,
      rx: {
        block: d.block,
        index: d.index,
        storedIndex: d.index,
        attnA: 0,
        attnB: 0,
        mute: false,
        monitorMute: false,
        phaseInverted: false,
        smartNr: 1,
        name: d.name,
        moduleId: d.present ? 'DRM' : '',
      },
      fast: {
        rssiRaw: d.link ? 380 - i * 30 : 40,
        audioRaw: d.link ? 2400 + i * 400 : 0,
        diversity: 1,
        batteryTimerMin: 95 + i * 25,
        batteryTimerSec: 0,
        battTenths: 15 - i,
        pllLock: d.powered,
        link: d.link,
        rxHasKey: true,
        txHasKey: true,
        txMute: false,
        txKeyStored: true,
        cookiesMatch: true,
        unsquelched: d.link,
        scanning: false,
        battWarn: i === 2 ? 1 : 0,
        batteryPercent: 90 - i * 20,
      },
      tx: [0, 1].map(() => ({
        batteryAlarmMin: 239,
        batteryType: 1,
        gain: 22,
        buttonType: 1,
        rolloff: 2,
        phaseInverted: false,
        backlight: 1,
        autoOn: false,
        panelLock: false,
        cookie: 0x12345678 + i,
        name: d.link ? d.name : '',
        model: d.link ? 'DPR' : '',
        version: d.link ? '1.12' : '',
      })),
    })),
  };
}

// --- pages ------------------------------------------------------------------

function writeFast(w, s) {
  for (const ch of s.channels) {
    const f = ch.fast;
    const on = ch.present && ch.powered;
    const live = on && f.link;
    const b = Buffer.alloc(dr.FAST_BYTES, 0);
    b.writeInt32LE(on ? f.rssiRaw : 0, 0);
    b.writeInt32LE(live && !ch.rx.mute ? f.audioRaw : 0, 8);
    b[12] = live ? f.diversity : 0;
    b[15] = Math.floor(f.batteryTimerMin / 60);
    b[16] = f.batteryTimerMin % 60;
    b[17] = f.batteryTimerSec;
    b[18] = live ? f.battTenths : 0;
    b[19] = on && f.pllLock ? 1 : 0;
    b[20] = live ? 1 : 0;
    b[21] = f.rxHasKey ? 1 : 0;
    b[22] = live && f.txHasKey ? 1 : 0;
    b[23] = live && f.txMute ? 1 : 0;
    b[25] = f.txKeyStored ? 1 : 0;
    b[26] = live && f.cookiesMatch ? 1 : 0;
    b[27] = live && f.unsquelched ? 1 : 0;
    b[28] = f.scanning ? 1 : 0;
    b[29] = live ? f.battWarn : 0;
    b[30] = live ? f.batteryPercent : 0;
    w.raw(b);
  }
}

function writeRx(w, s, first) {
  for (const ch of s.channels.slice(first - 1, first - 1 + dr.SLOTS_PER_PAGE)) {
    const r = ch.rx;
    w.s32le(r.block);
    w.s32le(r.index);
    w.s32le(r.storedIndex);
    w.zeros(2);
    w.u8(r.attnA);
    w.u8(r.attnB);
    w.u8(r.mute ? 1 : 0);
    w.u8(r.monitorMute ? 1 : 0);
    w.u8(r.phaseInverted ? 1 : 0);
    w.u8(r.smartNr);
    w.str(r.name, dr.NAME_FIELD_BYTES);
    w.str(r.moduleId, dr.ID_FIELD_BYTES);
    w.str(ch.present ? '2.03' : '', dr.VERSION_FIELD_BYTES);
    w.zeros(1);
  }
}

function writeTx(w, s, first, slot) {
  for (const ch of s.channels.slice(first - 1, first - 1 + dr.SLOTS_PER_PAGE)) {
    const t = ch.tx[slot];
    w.s32le(t.batteryAlarmMin == null ? dr.TX_BATTERY_ALARM_OFF : t.batteryAlarmMin - 1);
    w.zeros(8);
    w.u8(t.batteryType);
    w.u8(t.gain);
    w.u8(t.buttonType);
    w.u8(t.rolloff);
    w.u8(t.phaseInverted ? 1 : 0);
    w.u8(t.backlight);
    w.u8(t.autoOn ? 1 : 0);
    w.u8(t.panelLock ? 1 : 0);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(t.cookie >>> 0);
    w.raw(c);
    w.str(t.name, dr.NAME_FIELD_BYTES);
    w.str(t.model, dr.ID_FIELD_BYTES);
    w.str(t.version, dr.VERSION_FIELD_BYTES);
    w.zeros(1);
  }
}

function writeMf(w, s) {
  const m = s.mf;
  w.u8(m.block);
  w.u8(m.panelLock ? 1 : 0);
  w.u8(m.lockLevel);
  w.u8(m.backlight);
  w.u8(m.encryptLevel ? 1 : 0);
  for (const ch of s.channels) w.u8(ch.present ? 1 : 0);
  for (const ch of s.channels) w.u8(ch.present && ch.powered ? 1 : 0);
  for (const ch of s.channels) w.u8(ch.monitorAttn);
  for (const ch of s.channels) w.u8(ch.mainAttn);
  w.u8(m.antennaPower);
  w.u8(m.aesEnabled ? 1 : 0);
  w.u8(m.sampleRate === 96_000 ? 1 : 0);
  for (const t of m.outputTypes) w.u8(t);
  w.u8(m.localClock ? 1 : 0);
  w.u8(m.clockTermination ? 1 : 0);
  w.u8(m.externalClockPresent ? 1 : 0);
  w.u8(m.monitorMode);
  w.u8(m.transmitterDocked ? 1 : 0);
  w.s32le(m.baud);
  w.dotted(m.ip);
  w.dotted(m.netmask);
  w.dotted(m.gateway);
  w.u16le(m.tcpPort);
  w.zeros(2);
  w.s32le(m.dhcp ? 1 : 0);
  w.zeros(4);
  w.hexBytes(m.mac, 6);
  w.zeros(6);
}

export function buildPage(poll, s) {
  const w = new HexWriter();
  writeFast(w, s);
  const first = dr.firstChannel(poll);
  if (poll.startsWith('pollrx')) writeRx(w, s, first);
  else if (poll.startsWith('polltxset')) writeTx(w, s, first, 1);
  else if (poll.startsWith('polltx')) writeTx(w, s, first, 0);
  else if (poll === 'pollmf') writeMf(w, s);
  return w.toHex();
}

// --- the server ---------------------------------------------------------------

const PAGES = new Set(Object.keys(dr.BODY_BYTES));

export class FakeDr extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
    /**
     * Tests set this to stand in for a frame that misbehaves: it is given each
     * page as built and returns the hex to send, or null to answer ERROR.
     */
    this.pageFilter = null;
  }

  /** Move the meters a little, like a live unit. */
  animate(intervalMs = 100) {
    this.every(intervalMs, () => {
      for (const ch of this.state.channels) {
        const f = ch.fast;
        if (!f.link) continue;
        f.rssiRaw = Math.max(150, Math.min(560, f.rssiRaw + Math.round((Math.random() - 0.5) * 30)));
        f.audioRaw = Math.max(200, Math.min(20_000, Math.round(f.audioRaw * (1 + (Math.random() - 0.5) * 0.4))));
        if (Math.random() < 0.2) f.diversity = f.diversity === 1 ? 2 : 1;
      }
    });
  }

  answer(line) {
    let m;
    if ((m = PAGE_RE.exec(line))) {
      const poll = m[1].toLowerCase();
      if (!PAGES.has(poll)) return 'ERROR';
      const built = buildPage(poll, this.state);
      const hex = this.pageFilter ? this.pageFilter(poll, built) : built;
      return hex == null ? 'ERROR' : `OK $${hex}`;
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase(), m[2]);
    if ((m = SET_RE.exec(line))) return this.set(m[1].toLowerCase(), m[2], m[3]) ? 'OK' : 'ERROR';
    return 'ERROR';
  }

  query(name) {
    const s = this.state;
    switch (name) {
      case 'id':
        return `OK "${s.id}"`;
      case 'serial':
        return `OK "${s.serial}"`;
      case 'version':
        return `OK "${s.version}"`;
      case 'hversion':
        return `OK "${s.hversion}"`;
      case 'desc':
        return `OK "${s.description}"`;
      case 'detect':
        if (s.detectPending > 0) {
          s.detectPending -= 1;
          return 'OK 1';
        }
        return 'OK 0';
      default:
        return 'ERROR';
    }
  }

  set(name, index, raw) {
    const s = this.state;
    const all = index === '*';
    const int = (v) => (/^-?\d+$/.test(String(v).trim()) ? Number.parseInt(v, 10) : NaN);
    const bool = (v) => (int(v) === 0 || int(v) === 1 ? int(v) === 1 : null);

    if (name === 'desc') {
      if (index != null) return false;
      const text = unquote(raw);
      if (!/^".*"$/.test(raw.trim()) || text.length > dr.DESC_BYTES) return false;
      s.description = text;
      return true;
    }

    // all-slot forms: six values, -1 leaves a slot as it is
    if (all) {
      const values = parseList(raw).map(int);
      if (values.length !== dr.CHANNELS || values.some((v) => Number.isNaN(v))) return false;
      const apply = (max, fn) => {
        if (values.some((v) => v !== -1 && (v < 0 || v > max))) return false;
        values.forEach((v, i) => v !== -1 && fn(s.channels[i], v));
        return true;
      };
      switch (name) {
        case 'rxmonattn':
          return apply(dr.FRAME_ATTN_MAX, (c, v) => (c.monitorAttn = v));
        case 'rxattb':
          return apply(dr.MODULE_ATTN_MAX, (c, v) => (c.rx.attnB = v));
        default:
          return false;
      }
    }

    const ch = s.channels[int(index) - 1];
    if (!ch || !ch.present) return false;
    const v = unquote(raw);
    switch (name) {
      case 'rxchan': {
        const n = int(v);
        if (!(n >= 0 && n < dr.STEPS)) return false;
        ch.rx.index = n;
        ch.rx.storedIndex = n;
        return true;
      }
      case 'rxmute': {
        const b = bool(v);
        if (b == null) return false;
        ch.rx.mute = b;
        return true;
      }
      case 'rxpwr': {
        const b = bool(v);
        if (b == null) return false;
        ch.powered = b;
        return true;
      }
      case 'rxname':
        if (!/^".*"$/.test(raw.trim()) || v.length > dr.NAME_BYTES) return false;
        ch.rx.name = v;
        return true;
      case 'rxmnattn': {
        const n = int(v);
        if (!(n >= 0 && n <= dr.FRAME_ATTN_MAX)) return false;
        ch.mainAttn = n;
        return true;
      }
      case 'rxatta': {
        const n = int(v);
        if (!(n >= 0 && n <= dr.MODULE_ATTN_MAX)) return false;
        ch.rx.attnA = n;
        return true;
      }
      default:
        return false;
    }
  }
}
