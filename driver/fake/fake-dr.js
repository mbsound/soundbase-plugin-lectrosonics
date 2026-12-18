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
    const live = on && f.link && !f.scanning;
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
    b[28] = on && f.scanning ? 1 : 0;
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
/** Points a scan page carries: a module's buffer arrives over a few pages. */
const SCAN_CHUNK = 100;

/**
 * What a module's scan finds in its block: a floor around -100 dBm, its own
 * channel's carrier and a few strangers. Level bytes, dBm = byte / 4 - 107.
 */
export function moduleSpectrum(s, ch) {
  const range = dr.scanRange(s.channels[ch - 1].rx.block);
  if (!range) return [];
  const carriers = s.channels
    .filter((c) => c.present && dr.blockRange(c.rx.block))
    .map((c) => dr.indexToKhz(c.rx.block, c.rx.storedIndex))
    .concat([range.startKhz + 7_300, range.startKhz + 18_150])
    .map((khz, k) => ({ khz, dbm: -55 - ((k * 7) % 15) }));
  return Array.from({ length: range.points }, (_, i) => {
    const khz = range.startKhz + i * range.stepKhz;
    let dbm = -101 + ((i * 37) % 5);
    for (const c of carriers) {
      const off = Math.abs(khz - c.khz);
      if (off <= 300) dbm = Math.max(dbm, c.dbm - off / 20);
    }
    return Math.max(0, Math.min(255, Math.round((dbm + 107) * 4)));
  });
}

export class FakeDr extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
    /**
     * Tests set this to stand in for a frame that misbehaves: it is given each
     * page as built and returns the hex to send, or null to answer ERROR.
     */
    this.pageFilter = null;
    /** Where each module's next scan page starts in its buffer. */
    this.scanCursor = new Array(dr.CHANNELS).fill(0);
    /** Tests set this to make the next transfer fail. */
    this.transferFails = false;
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
      if (poll === 'pollscan') return this.scanPage(Number(m[2]));
      if (!PAGES.has(poll)) return 'ERROR';
      const built = buildPage(poll, this.state);
      const hex = this.pageFilter ? this.pageFilter(poll, built) : built;
      return hex == null ? 'ERROR' : `OK $${hex}`;
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase(), m[2]);
    if ((m = SET_RE.exec(line))) return this.set(m[1].toLowerCase(), m[2], m[3]) ? 'OK' : 'ERROR';
    if ((m = /^([a-z]+)\((\d)\)$/i.exec(line))) return this.action(m[1].toLowerCase(), Number(m[2])) ? 'OK' : 'ERROR';
    return 'ERROR';
  }

  /** `pollscan(n)`: the fast block, a big-endian start index, then the next chunk of the module's buffer. */
  scanPage(ch) {
    const c = this.state.channels[ch - 1];
    if (!c || !c.present) return 'ERROR';
    const w = new HexWriter();
    writeFast(w, this.state);
    if (!c.fast.scanning || !c.powered) return `OK $${w.toHex()}`;
    const levels = moduleSpectrum(this.state, ch);
    const start = this.scanCursor[ch - 1];
    w.u8(start >> 8);
    w.u8(start & 0xff);
    for (let k = 0; k < SCAN_CHUNK; k++) w.u8(levels[(start + k) % levels.length]);
    this.scanCursor[ch - 1] = (start + SCAN_CHUNK) % levels.length;
    return `OK $${w.toHex()}`;
  }

  /**
   * Transfers with a slot's transmitter. Sending needs a transmitter on the
   * key cable and the module powered; getting settings needs the link.
   */
  action(name, n) {
    const s = this.state;
    const ch = s.channels[n - 1];
    if (!ch || !ch.present || !ch.powered) return false;
    const fails = this.transferFails;
    this.transferFails = false;
    switch (name) {
      case 'txsendset':
        if (!s.mf.transmitterDocked || fails) return false;
        ch.tx[0] = { ...ch.tx[1], cookie: ch.tx[0].cookie, model: ch.tx[0].model, version: ch.tx[0].version };
        return true;
      case 'txsendfreq':
      case 'txsendkey':
        return !!s.mf.transmitterDocked && !fails;
      case 'txsynch':
        if (!ch.fast.link || fails) return false;
        ch.tx[1] = { ...ch.tx[0] };
        return true;
      default:
        return false;
    }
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
      const flag = (fn) => apply(1, (c, v) => fn(c, v === 1));
      const staged = (fn) => (c, v) => fn(c.tx[1], v);
      switch (name) {
        case 'rxmonattn':
          return apply(dr.FRAME_ATTN_MAX, (c, v) => (c.monitorAttn = v));
        case 'rxattb':
          return apply(dr.MODULE_ATTN_MAX, (c, v) => (c.rx.attnB = v));
        case 'rxscan':
          return flag((c, on) => {
            c.fast.scanning = on && c.present && c.powered;
          });
        case 'txgain':
          return apply(dr.TX_GAIN.max, staged((t, v) => (t.gain = v)));
        case 'txphase':
          return flag((c, on) => (c.tx[1].phaseInverted = on));
        case 'txbl':
          return apply(dr.TX_BACKLIGHT.length - 1, staged((t, v) => (t.backlight = v)));
        case 'txautoon':
          return flag((c, on) => (c.tx[1].autoOn = on));
        case 'txlock':
          return flag((c, on) => (c.tx[1].panelLock = on));
        case 'txbutton':
          return apply(dr.TX_BUTTON_TYPES.length - 1, staged((t, v) => (t.buttonType = v)));
        case 'txrolloff':
          return apply(dr.TX_ROLLOFF_HZ.length - 1, staged((t, v) => (t.rolloff = v)));
        case 'txbatt':
          return apply(dr.TX_BATTERY_TYPES.length - 1, staged((t, v) => (t.batteryType = v)));
        case 'txbalert':
          return apply(dr.TX_BATTERY_ALARM_OFF, staged((t, v) => (t.batteryAlarmMin = v === dr.TX_BATTERY_ALARM_OFF ? null : v + 1)));
        default:
          return false;
      }
    }

    // frame settings
    const m = s.mf;
    const frameValue = () => (index == null ? int(raw) : NaN);
    switch (name) {
      case 'lockstate':
      case 'locklevel':
      case 'localmclk':
      case 'mclkterm': {
        const b = index == null ? bool(raw) : null;
        if (b == null) return false;
        if (name === 'lockstate') m.panelLock = b;
        else if (name === 'locklevel') m.lockLevel = b ? 1 : 0;
        else if (name === 'localmclk') m.localClock = b;
        else m.clockTermination = b;
        return true;
      }
      case 'lcdbl': {
        const n = frameValue();
        if (!(n >= 1 && n <= 4)) return false;
        m.backlight = n;
        return true;
      }
      case 'phantpwr': {
        const n = frameValue();
        if (!(n >= 0 && n <= 3)) return false;
        m.antennaPower = n;
        return true;
      }
      case 'samplerate': {
        const n = frameValue();
        if (!dr.SAMPLE_RATES.includes(n)) return false;
        m.sampleRate = n;
        return true;
      }
      case 'baud': {
        const n = frameValue();
        if (!dr.BAUD_RATES.includes(n)) return false;
        m.baud = n;
        return true;
      }
      case 'rxaudtype': {
        const pair = int(index);
        const b = bool(raw);
        if (!(pair >= 1 && pair <= dr.OUTPUT_PAIRS) || b == null) return false;
        m.outputTypes[pair - 1] = b ? 1 : 0;
        return true;
      }
      default:
        break;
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
      case 'rxmonmute':
      case 'rxphase': {
        const b = bool(v);
        if (b == null) return false;
        if (name === 'rxmonmute') ch.rx.monitorMute = b;
        else ch.rx.phaseInverted = b;
        return true;
      }
      case 'rxsmartnr': {
        const n = int(v);
        if (!(n >= 0 && n < dr.SMART_NR.length)) return false;
        ch.rx.smartNr = n;
        return true;
      }
      case 'rxscaninit':
        if (int(v) !== 1) return false;
        this.scanCursor[int(index) - 1] = 0;
        return true;
      case 'txname':
        if (!/^".*"$/.test(raw.trim()) || v.length > dr.NAME_BYTES) return false;
        ch.tx[1].name = v;
        return true;
      default:
        return false;
    }
  }
}
