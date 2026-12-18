// FakeVenue2: a TCP server that answers like a Venue 2 (VRM2WB) frame with
// five VRT2 modules and one empty slot. It holds a full unit state, builds
// poll pages in the unit's exact layout and length, and applies set commands,
// so the driver and the adapter can be tested end to end with no hardware. It
// also backs the plugin's "simulate a unit" option.

import { HexWriter } from '../lecnet/hex.js';
import { parseList, unquote } from '../lecnet/reply.js';
import { FakeLecnet, SET_RE, QUERY_RE, PAGE_RE } from './fake-server.js';
import * as v2 from '../models/venue2.js';

const SLOT_DEFAULTS = [
  { name: 'LAV 1', block: 'C1', khz: 639_400, compat: 4, pilot: '25', txName: 'SMWB 1' },
  { name: 'LAV 2', block: 'C1', khz: 641_225, compat: 4, pilot: '25', txName: 'SMWB 2' },
  { name: 'HOST', block: 'A1', khz: 482_350, compat: 4, pilot: '470', txName: 'HHA' },
  { name: 'GUEST', block: 'A1', khz: 512_100, compat: 9, pilot: '20', txName: 'SSM' },
  { name: 'IFB', block: 'B1', khz: 607_500, compat: 5, pilot: '606', txBlock: '606', txName: 'UM400' },
  null, // slot 6: no module
];

export function defaultState() {
  return {
    id: 'VRM2WB',
    serial: '0002468',
    version: '1.2.0',
    hversion: '1.0',
    locale: 'NA',
    detectPending: 2, // `detect ?` answers 1 this many times, then 0
    fd: {
      panelLock: false,
      dhcp: false,
      description: 'VENUE 2 STAGE RIGHT',
      antennaPower: 3,
      ip: '192.0.2.60',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      tcpPort: 4080,
      mac: '00:00:5E:00:53:22',
      baud: 57_600,
      firmware: '1.2.0',
      hardware: '1.0',
      backlight: 4,
      groupCounter: 3,
    },
    slots: SLOT_DEFAULTS.map((d, i) =>
      d
        ? {
            present: true,
            module: `VRT2-${d.block}`,
            rx: {
              powered: true,
              mute: i === 3,
              phaseInverted: false,
              squelchBypass: false,
              batteryAlert: v2.BATTERY_ALERT_OFF,
              audioLevel: 0,
              diversityMode: i < 2 ? 1 : 0,
              smartNr: 1,
              groupTuning: 0,
              name: d.name,
              rxId: `VRT2 ${i + 1}`,
              block: d.block,
              compat: d.compat,
              talkback: false,
              talkbackOutput: 1,
              channelIndex: v2.khzToIndex(d.khz, d.block),
              channelIndexStored: v2.khzToIndex(d.khz, d.block),
              pilotBlock: d.pilot,
              pilotBlockStored: d.pilot,
            },
            fast: {
              diversity: 1,
              pllLock: true,
              link: i !== 3,
              pilotTone: i !== 3,
              scanning: false,
              detecting: false,
              battWarn: i === 2 ? 1 : 0,
              inGroup: false,
              talkbackActive: false,
              rssiRaw: 380 - i * 30,
              audioRaw: 4000 + i * 600,
              batteryTimerMin: 125 + i * 20,
              batteryTenths: 15 - (i % 2),
              batteryPercent: 85 - i * 10,
            },
            tx: {
              phaseInverted: false,
              autoOn: false,
              panelLock: false,
              stepKhz: 25,
              gain: 22,
              buttonType: 0,
              lowCut: 1,
              backlight: 1,
              name: d.txName,
              type: 1,
              batteryType: 1,
              block: d.txBlock ?? d.block,
            },
          }
        : { present: false, module: '' },
    ),
    groups: [
      { name: 'U', frequencies: [614_400, 615_000] },
      { name: 'V', frequencies: [] },
      { name: 'W', frequencies: [] },
      { name: 'X', frequencies: [] },
    ],
  };
}

const talkbackAvailable = (rx) => !!v2.COMPAT_MODES.find((m) => m.code === rx.compat)?.talkback;

// --- pages ------------------------------------------------------------------

function writeFast(w, s) {
  for (const slot of s.slots) {
    if (!slot.present) {
      w.zeros(v2.FAST_BYTES);
      continue;
    }
    const f = slot.fast;
    const rx = slot.rx;
    const on = rx.powered;
    const link = on && f.link;
    const status =
      (f.diversity === 2 ? 1 : 0) |
      (on && f.pllLock ? 0x0002 : 0) |
      (link ? 0x0004 : 0) |
      (link ? 0x0008 : 0) |
      (link && f.pilotTone ? 0x0010 : 0) |
      (rx.squelchBypass ? 0x0020 : 0) |
      (rx.phaseInverted ? 0x0040 : 0) |
      0x0080 |
      (on ? 0x0100 : 0) |
      (f.scanning ? 0x0200 : 0) |
      (f.detecting ? 0x0400 : 0) |
      ((link ? f.battWarn & 7 : 0) << 11) |
      (f.inGroup ? 0x4000 : 0) |
      (rx.mute ? 0x8000 : 0);
    w.u16le(status);
    w.u8(f.talkbackActive ? 1 : 0);
    w.s16le(on ? (link ? f.rssiRaw : 40) : 0);
    w.s16le(link ? f.audioRaw : 0);
    w.s16le(link ? f.batteryTimerMin : 0);
    w.u8(link ? f.batteryTenths : 0);
    w.u8(link ? f.batteryPercent : 0);
    w.zeros(11);
  }
}

function writeRx(w, s) {
  s.slots.forEach((slot, i) => {
    if (!slot.present) {
      w.zeros(v2.RX_BYTES);
      return;
    }
    const rx = slot.rx;
    w.s16le(rx.batteryAlert);
    w.s8(rx.audioLevel);
    w.u8(i % 2 === 0 ? rx.diversityMode : 0);
    w.u8(rx.smartNr);
    w.u8(rx.groupTuning);
    w.str(rx.name, v2.NAME_BYTES);
    w.str(rx.rxId, v2.ID_BYTES);
    w.str(rx.block, v2.BLOCK_BYTES);
    w.u8(rx.compat);
    w.u8((rx.talkback ? 0x80 : 0) | (talkbackAvailable(rx) ? 0x40 : 0) | ((rx.talkbackOutput - 1) & 0x3f));
    w.u16le(rx.channelIndex);
    w.u16le(rx.channelIndexStored);
    w.u16le(Number(rx.pilotBlock) || 0);
    w.u16le(Number(rx.pilotBlockStored) || 0);
    w.zeros(8);
  });
}

function writeTx(w, s) {
  for (const slot of s.slots) {
    if (!slot.present) {
      w.zeros(v2.TX_BYTES);
      continue;
    }
    const t = slot.tx;
    w.u8((t.phaseInverted ? 1 : 0) | (t.autoOn ? 2 : 0) | (t.panelLock ? 4 : 0) | (t.stepKhz === 25 ? 8 : 0));
    w.u8(0);
    w.u8(t.gain);
    w.u8(t.buttonType);
    w.u8(t.lowCut);
    w.u8(t.backlight);
    w.str(t.name, v2.NAME_BYTES);
    w.u8(t.type);
    w.u8(t.batteryType);
    w.str(t.block, v2.BLOCK_BYTES);
    w.zeros(33);
  }
}

function writeFd(w, s) {
  const m = s.fd;
  w.u8((m.panelLock ? 1 : 0) | (m.dhcp ? 2 : 0));
  w.u8(0);
  w.str(m.description, v2.DESC_BYTES);
  w.u8(m.antennaPower);
  w.dotted(m.ip);
  w.dotted(m.netmask);
  w.dotted(m.gateway);
  w.u16le(m.tcpPort);
  w.hexBytes(m.mac, 6);
  w.s32le(m.baud);
  w.str(m.firmware, v2.VERSION_BYTES);
  w.str(m.hardware, v2.VERSION_BYTES);
  w.u8(m.backlight);
  w.s16le(m.groupCounter);
  w.u8(0);
}

function writeUg(w, s) {
  for (const g of s.groups) {
    for (let k = 0; k < v2.UG_SLOTS; k++) w.u16be(g.frequencies[k] == null ? 0xffff : g.frequencies[k] / v2.UG_STEP_KHZ);
  }
  for (const g of s.groups) w.str(g.name, v2.UG_NAME_BYTES);
}

const WRITERS = { pollrx: writeRx, polltx: writeTx, pollfd: writeFd, pollug: writeUg };

export function buildPage(poll, s) {
  const w = new HexWriter();
  writeFast(w, s);
  WRITERS[poll](w, s);
  return w.toHex();
}

// --- the server ---------------------------------------------------------------

export class FakeVenue2 extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
  }

  /** Move the meters a little, like a live unit. */
  animate(intervalMs = 100) {
    this.every(intervalMs, () => {
      for (const slot of this.state.slots) {
        if (!slot.present) continue;
        const f = slot.fast;
        f.rssiRaw = Math.max(150, Math.min(560, f.rssiRaw + Math.round((Math.random() - 0.5) * 30)));
        f.audioRaw = Math.max(200, Math.min(20_000, f.audioRaw + Math.round((Math.random() - 0.5) * 1500)));
        if (Math.random() < 0.3) f.diversity = f.diversity === 1 ? 2 : 1;
      }
    });
  }

  /** What module `slot` finds when it scans its block: a noise floor and a carrier at each module's frequency, plus a stranger. */
  scanOf(slot) {
    const rx = this.state.slots[slot - 1].rx;
    const geo = v2.scanGeometry(rx.block);
    const carriers = [...this.state.slots.filter((sl) => sl.present).map((sl) => v2.indexToKhz(sl.rx.channelIndexStored, sl.rx.block)), 652_300, 578_150];
    return Array.from({ length: geo.points }, (_, i) => {
      const khz = geo.startKhz + i * geo.stepKhz;
      let dbm = -101 + Math.random() * 4;
      for (const c of carriers) {
        const off = Math.abs(khz - c);
        if (off <= 300) dbm = Math.max(dbm, -60 - off / 20);
      }
      return Math.max(0, Math.min(255, Math.round((dbm + 107) * 4)));
    });
  }

  /** `pollsd(slot)`: the fast block, the offset the run starts at (big-endian), then up to 120 points from there, wrapping. */
  scanPage(slot) {
    const sl = this.state.slots[slot - 1];
    if (!sl?.present) return 'ERROR';
    this.scans ??= {};
    const scan = (this.scans[slot] ??= { levels: this.scanOf(slot), cursor: 0 });
    const w = new HexWriter();
    writeFast(w, this.state);
    w.u8((scan.cursor >> 8) & 0xff).u8(scan.cursor & 0xff);
    if (sl.fast.scanning) {
      for (let k = 0; k < 120; k++) {
        w.u8(scan.levels[scan.cursor]);
        scan.cursor = (scan.cursor + 1) % scan.levels.length;
      }
    }
    return `OK $${w.toHex()}`;
  }

  answer(line) {
    let m;
    if ((m = PAGE_RE.exec(line)) && m[1].toLowerCase() === 'pollsd') return this.scanPage(Number(m[2]));
    if (/^txsendset\s*\?$/i.test(line)) return `OK ${this.irBusy > 0 ? (this.irBusy--, 1) : 0}`;
    if ((m = /^txsendset\((\d)\)(?:=(.*))?$/i.exec(line))) {
      const sl = this.state.slots[Number(m[1]) - 1];
      if (!sl?.present) return 'ERROR';
      const text = m[2] == null ? '' : unquote(m[2]);
      if (text) {
        // the checksum: the low byte of the two's complement of the text's byte sum
        const [body, sum] = text.split('#');
        const total = [...Buffer.from(body, 'utf8')].reduce((a, b) => a + b, 0);
        if (((~total + 1) & 0xff).toString(16).toUpperCase() !== sum) return 'ERROR';
      }
      this.irSent = { slot: Number(m[1]), text };
      return 'OK';
    }
    if ((m = PAGE_RE.exec(line))) {
      const poll = m[1].toLowerCase();
      if (!WRITERS[poll] || m[2] != null) return 'ERROR';
      return `OK $${buildPage(poll, this.state)}`;
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase(), m[2]);
    if ((m = SET_RE.exec(line))) return this.set(m[1].toLowerCase(), m[2], m[3]) ? 'OK' : 'ERROR';
    return 'ERROR';
  }

  query(name, index) {
    const s = this.state;
    const slot = index ? s.slots[Number(index) - 1] : null;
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
        return `OK "${s.fd.description}"`;
      case 'locale':
        return `OK "${s.locale}"`;
      case 'block':
        return 'OK "1"';
      case 'detect':
        if (s.detectPending > 0) {
          s.detectPending -= 1;
          return 'OK 1';
        }
        return 'OK 0';
      case 'rxhver':
        return slot ? (slot.present ? `OK "${slot.module}"` : 'OK "NONE"') : 'ERROR';
      case 'rxauxver':
        return slot ? (slot.present ? 'OK "1.0.3"' : 'OK "NONE"') : 'ERROR';
      default:
        return 'ERROR';
    }
  }

  set(name, index, raw) {
    const s = this.state;
    const all = index === '*';
    const num = (v) => (/^-?\d+$/.test(String(v).trim()) ? Number.parseInt(v, 10) : NaN);

    // frame settings take no index
    switch (name) {
      case 'desc': {
        if (index != null) return false;
        const text = unquote(raw);
        if (text.length > v2.DESC_MAX) return false;
        s.fd.description = text;
        return true;
      }
      case 'lockstate': {
        const v = num(raw);
        if (index != null || (v !== 0 && v !== 1)) return false;
        s.fd.panelLock = v === 1;
        return true;
      }
      case 'phantpwr': {
        const v = num(raw);
        if (index != null || !(v >= 0 && v <= 3)) return false;
        s.fd.antennaPower = v;
        return true;
      }
      case 'lcdbl': {
        const v = num(raw);
        if (index != null || !(v >= 1 && v <= 4)) return false;
        s.fd.backlight = v;
        return true;
      }
      case 'locale':
        return index == null;
      case 'rxdivmode':
        return this.setDiversity(index, raw);
      case 'usrgrpname':
      case 'usrgrpfreq': {
        const g = s.groups[Number(index) - 1];
        if (!g) return false;
        if (name === 'usrgrpname') {
          const v = unquote(raw);
          if (v.length > v2.UG_NAME_BYTES) return false;
          g.name = v;
        } else {
          const hex = String(raw).trim().replace(/^\$/, '');
          if (!/^[0-9A-F]{128}$/i.test(hex)) return false;
          const b = Buffer.from(hex, 'hex');
          g.frequencies = [];
          for (let k = 0; k < v2.UG_SLOTS; k++) {
            const v = b.readUInt16BE(k * 2);
            if (v !== 0xffff) g.frequencies.push(v * v2.UG_STEP_KHZ);
          }
        }
        s.fd.groupCounter = (s.fd.groupCounter ?? 0) + 1;
        return true;
      }
      case 'rxscaninit': {
        const sl = s.slots[Number(index) - 1];
        if (!sl?.present || num(raw) !== 1) return false;
        if (this.scans) delete this.scans[Number(index)];
        return true;
      }
      case 'txbtime': {
        const sl = s.slots[Number(index) - 1];
        if (!sl?.present || num(raw) !== 0) return false;
        sl.fast.batteryTimerMin = 0;
        return true;
      }
      case 'txblock': {
        const sl = s.slots[Number(index) - 1];
        const b = unquote(raw);
        if (!sl?.present || (b !== sl.rx.block && !v2.txBlocksFor(sl.rx.block).includes(b))) return false;
        sl.tx.block = b;
        return true;
      }
      default:
        break;
    }

    const values = all ? parseList(raw) : [unquote(raw)];
    if (all && values.length !== v2.CHANNELS) return false;
    const targets = all ? s.slots.map((_, i) => i) : index ? [Number(index) - 1] : [];
    if (targets.length === 0 || targets.some((t) => !s.slots[t])) return false;
    // a per-slot command to an empty slot is refused; in an all-slot command the empty slots are ignored
    if (!all && !s.slots[targets[0]].present) return false;
    const live = targets.map((t, k) => [s.slots[t], values[all ? k : 0]]).filter(([slot]) => slot.present);
    const check = (ok) => live.every(([slot, v]) => ok(slot, v));
    const apply = (fn) => {
      live.forEach(([slot, v]) => fn(slot, v));
      return true;
    };
    const bool = (v) => num(v) === 0 || num(v) === 1;

    switch (name) {
      case 'rxtboutch':
        return check((sl, v) => num(v) >= 0 && num(v) < v2.CHANNELS) && apply((sl, v) => (sl.rx.talkbackOutput = num(v) + 1));
      case 'txstepsize':
        return check((_, v) => num(v) === 25 || num(v) === 100) && apply((sl, v) => (sl.tx.stepKhz = num(v)));
      case 'rxscan':
        // one module scans at a time
        if (live.filter(([, v]) => num(v) === 1).length > 1) return false;
        return check((_, v) => bool(v)) && apply((sl, v) => (sl.fast.scanning = num(v) === 1));
      case 'rxmute':
        return check((_, v) => bool(v)) && apply((sl, v) => (sl.rx.mute = num(v) === 1));
      case 'rxpwr':
        return check((_, v) => bool(v)) && apply((sl, v) => (sl.rx.powered = num(v) === 1));
      case 'rxphase':
        return check((_, v) => bool(v)) && apply((sl, v) => (sl.rx.phaseInverted = num(v) === 1));
      case 'rxsqbp':
        return check((_, v) => bool(v)) && apply((sl, v) => (sl.rx.squelchBypass = num(v) === 1));
      case 'rxsmartnr':
        return check((_, v) => num(v) >= 0 && num(v) <= 2) && apply((sl, v) => (sl.rx.smartNr = num(v)));
      case 'rxgrptun':
        return check((_, v) => num(v) >= 0 && num(v) <= 4) && apply((sl, v) => (sl.rx.groupTuning = num(v)));
      case 'rxalevel':
        return check((_, v) => num(v) >= v2.AUDIO_LEVEL.min && num(v) <= v2.AUDIO_LEVEL.max) && apply((sl, v) => (sl.rx.audioLevel = num(v)));
      case 'rxcompat':
        return (
          check((_, v) => v2.isCompatCode(num(v))) &&
          apply((sl, v) => {
            sl.rx.compat = num(v);
            if (!talkbackAvailable(sl.rx)) sl.rx.talkback = false;
          })
        );
      case 'rxtben':
        return check((sl, v) => bool(v) && (num(v) === 0 || talkbackAvailable(sl.rx))) && apply((sl, v) => (sl.rx.talkback = num(v) === 1));
      case 'rxpilotblk':
        return (
          check((_, v) => num(v) === 0 || v2.narrowBlockStart(String(num(v))) != null) &&
          apply((sl, v) => {
            if (num(v) === 0) return;
            if (sl.fast.scanning) sl.rx.pilotBlockStored = String(num(v));
            else sl.rx.pilotBlock = String(num(v));
          })
        );
      case 'rxname':
        return (
          check((_, v) => String(v).length <= v2.NAME_MAX) &&
          apply((sl, v) => (sl.rx.name = String(v)))
        );
      case 'rxchan':
        return (
          check((sl, v) => num(v) >= 0 && num(v) <= v2.maxChannelIndex(sl.rx.block)) &&
          apply((sl, v) => {
            if (sl.fast.scanning) sl.rx.channelIndexStored = num(v);
            else sl.rx.channelIndex = sl.rx.channelIndexStored = num(v);
          })
        );
      default:
        return false;
    }
  }

  /** `rxdivmode(*)={p1,p2,p3}` or `rxdivmode(p)=v`. Ratio needs both slots of the pair present, on one block. */
  setDiversity(index, raw) {
    const s = this.state;
    let pairs;
    if (index === '*') {
      const values = parseList(raw);
      if (values.length !== v2.PAIRS) return false;
      pairs = values.map((v, p) => [p, Number(v)]);
    } else {
      const p = Number(index);
      if (!(p >= 1 && p <= v2.PAIRS)) return false;
      pairs = [[p - 1, Number(raw)]];
    }
    for (const [p, v] of pairs) {
      if (v !== 0 && v !== 1) return false;
      const a = s.slots[2 * p];
      const b = s.slots[2 * p + 1];
      if (v === 1 && !(a.present && b.present && a.rx.block === b.rx.block)) return false;
    }
    for (const [p, v] of pairs) {
      for (const slot of [s.slots[2 * p], s.slots[2 * p + 1]]) if (slot.present) slot.rx.diversityMode = v;
    }
    return true;
  }
}
