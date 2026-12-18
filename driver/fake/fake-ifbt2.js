// FakeIfbt2: a TCP server that answers like an IFBT2. It holds a full unit
// state, builds both poll pages in the unit's layout, and applies set
// commands. It also backs the plugin's "simulate a unit" option.

import { HexWriter } from '../lecnet/hex.js';
import { parseList, unquote } from '../lecnet/reply.js';
import { FakeLecnet, SET_RE, QUERY_RE, PAGE_RE } from './fake-server.js';
import * as ifbt2 from '../models/ifbt2.js';

export function defaultState() {
  return {
    id: 'IFBT2.0',
    serial: '0000002',
    version: '2.0.03',
    hversion: 'IFBT2-1',
    band: 'A1',
    frame: {
      description: 'DIRECTOR IFB',
      panelLock: false,
      dhcp: false,
      groupCounter: 1,
      // an M2Ra has sent this unit a scan by IR
      scanCounter: 3,
      tone: { on: false, frequencyHz: 1000, level: 26 },
      backlight: 3,
      ip: '192.0.2.41',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      mac: '00:00:5E:00:53:02',
      tcpPort: 4080,
    },
    channels: [
      {
        name: 'DIRECTOR',
        frequencyKhz: 521_000,
        rfOn: true,
        mute: false,
        clip: false,
        secondPilotBlock: false,
        phaseInverted: false,
        pllLocked: true,
        compat: 1,
        audioRaw: -18,
        groupTuning: 0,
        trimDb: 0,
        inputType: 1,
        power: 2,
        rolloff: 3,
        rx: { panelLock: false, useTxName: true, balance: 0, boostCorner: 1, boostGain: 1, preGain: 0, limiter: 3, battery: 1, backlight: 1, meterMode: 0, name: 'DIRECTOR', type: 4, block: 'A1' },
      },
      {
        name: 'PRODUCER',
        frequencyKhz: 517_000,
        rfOn: true,
        mute: false,
        clip: false,
        secondPilotBlock: false,
        phaseInverted: false,
        pllLocked: true,
        compat: 1,
        audioRaw: -24,
        groupTuning: 0,
        trimDb: 3,
        inputType: 2,
        power: 1,
        rolloff: 3,
        rx: { panelLock: false, useTxName: true, balance: 0, boostCorner: 1, boostGain: 1, preGain: 0, limiter: 3, battery: 1, backlight: 1, meterMode: 0, name: 'PRODUCER', type: ifbt2.RX_OTHER, block: '20' },
      },
    ],
    groups: [
      { name: 'IFB', frequencies: [470_100, 480_000, 488_350, 496_725, 505_100, 512_475, 521_000, 529_900] },
      { name: 'V', frequencies: [474_300, 483_950] },
      { name: 'W', frequencies: [] },
      { name: 'X', frequencies: [] },
    ],
  };
}

// --- pages ------------------------------------------------------------------

/** The `poll` page, built field by field in order. */
function buildPoll(s) {
  const [c1, c2] = s.channels;
  const f = s.frame;
  const w = new HexWriter();
  w.str(f.description, ifbt2.DESC_BYTES);
  w.zeros(10);
  w.s32le(c1.frequencyKhz);
  w.s32le(c2.frequencyKhz);
  w.str(c1.name, ifbt2.NAME_BYTES);
  w.str(c2.name, ifbt2.NAME_BYTES);
  w.zeros(60);
  w.u8((c1.rfOn ? 0x01 : 0) | (c1.mute ? 0x02 : 0) | (c1.secondPilotBlock ? 0x08 : 0) | (c2.secondPilotBlock ? 0x10 : 0) | (c1.clip ? 0x20 : 0) | (c2.rfOn ? 0x80 : 0));
  w.u8((c2.mute ? 0x01 : 0) | (c2.clip ? 0x10 : 0) | (f.panelLock ? 0x40 : 0) | (f.dhcp ? 0x80 : 0));
  w.u8((c1.phaseInverted ? 0x01 : 0) | (c2.phaseInverted ? 0x04 : 0) | (c1.pllLocked ? 0x10 : 0) | (c2.pllLocked ? 0x20 : 0));
  w.u8(c1.compat);
  w.s8(c1.audioRaw);
  w.u8(c2.compat);
  w.s8(c2.audioRaw);
  w.zeros(5);
  w.u8(c1.groupTuning);
  w.u8(c2.groupTuning);
  w.s16le(f.groupCounter);
  w.s8(c1.trimDb);
  w.u8(c1.inputType);
  w.s8(c2.trimDb);
  w.u8(c2.inputType);
  w.u8(c1.power);
  w.u8(c2.power);
  w.u8((c1.rolloff & 7) | ((c2.rolloff & 7) << 3));
  w.u8((c1.rx.panelLock ? 1 : 0) | (c2.rx.panelLock ? 2 : 0) | (c1.rx.useTxName ? 4 : 0) | (c2.rx.useTxName ? 8 : 0));
  w.zeros(2);
  w.s8(c1.rx.balance);
  w.s8(c2.rx.balance);
  w.zeros(4);
  w.u8(c1.rx.boostCorner);
  w.u8(c2.rx.boostCorner);
  w.s8(c1.rx.boostGain);
  w.s8(c2.rx.boostGain);
  w.s8(c1.rx.preGain);
  w.s8(c2.rx.preGain);
  w.s8(c1.rx.limiter);
  w.s8(c2.rx.limiter);
  w.u8(f.scanCounter);
  w.u8(c1.rx.battery);
  w.u8(c2.rx.battery);
  w.zeros(3);
  w.u8(c1.rx.backlight);
  w.u8(c2.rx.backlight);
  w.zeros(2);
  w.u8(c1.rx.meterMode);
  w.u8(c2.rx.meterMode);
  w.str(c1.rx.name, ifbt2.NAME_BYTES);
  w.str(c2.rx.name, ifbt2.NAME_BYTES);
  w.u8(c1.rx.type);
  w.u8(c2.rx.type);
  w.str(c1.rx.block, ifbt2.BLOCK_BYTES);
  w.str(c2.rx.block, ifbt2.BLOCK_BYTES);
  w.zeros(14);
  const hz = f.tone.frequencyHz & 0x7fff;
  w.u8((hz >> 7) & 0xff);
  w.u8(((hz & 0x7f) << 1) | (f.tone.on ? 1 : 0));
  w.u8(f.tone.level);
  w.u8(f.backlight);
  w.zeros(2);
  w.dotted(f.gateway);
  w.dotted(f.netmask);
  w.hexBytes(f.mac, 6);
  w.s16le(f.tcpPort);
  w.u16le(0);
  w.u16le(0);
  w.dotted(f.ip);
  w.zeros(1);
  return w.toHex();
}

function buildUg(s) {
  const w = new HexWriter();
  for (const g of s.groups) {
    for (let k = 0; k < ifbt2.UG_SLOTS; k++) w.u16be(g.frequencies[k] == null ? 0xffff : g.frequencies[k] / ifbt2.UG_STEP_KHZ);
  }
  for (const g of s.groups) w.str(g.name, ifbt2.UG_NAME_BYTES);
  for (let g = 0; g < s.groups.length; g++) w.raw(Buffer.alloc(4, 0));
  return w.toHex();
}

export function buildPage(poll, s) {
  if (poll === 'poll') return buildPoll(s);
  if (poll === 'pollug') return buildUg(s);
  return null;
}

// --- the server ---------------------------------------------------------------

export class FakeIfbt2 extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
    /** Pages this unit answers with ERROR, for exercising the driver. */
    this.refusedPages = new Set();
  }

  /** Move the audio meters a little, like a live unit. */
  animate(intervalMs = 100) {
    this.every(intervalMs, () => {
      for (const ch of this.state.channels) {
        ch.audioRaw = Math.max(-58, Math.min(0, ch.audioRaw + Math.round((Math.random() - 0.5) * 6)));
        ch.clip = ch.audioRaw > -2;
      }
    });
  }

  /** The scan a receiver sent: a noise floor and a carrier at each channel's frequency, plus a few strangers. */
  receivedScan() {
    const { startKhz, stepKhz, points } = ifbt2.IR_SCAN;
    const carriers = [...this.state.channels.map((c) => c.frequencyKhz), 501_200, 523_750];
    return Array.from({ length: points }, (_, i) => {
      const khz = startKhz + i * stepKhz;
      let dbm = -101 + Math.random() * 4;
      for (const c of carriers) {
        const off = Math.abs(khz - c);
        if (off <= 300) dbm = Math.max(dbm, -58 - off / 20);
      }
      return Math.max(0, Math.min(255, Math.round((dbm + 107) * 4)));
    });
  }

  answer(line) {
    let m;
    if ((m = PAGE_RE.exec(line)) && m[1].toLowerCase() === ifbt2.IR_SCAN.command) {
      const [offset, count] = String(m[2] ?? '').split(',').map(Number);
      if (!(offset >= 0 && count > 0 && count <= ifbt2.IR_SCAN.page && offset + count <= ifbt2.IR_SCAN.points)) return 'ERROR';
      this.scanLevels ??= this.receivedScan();
      return `OK $${Buffer.from(this.scanLevels.slice(offset, offset + count)).toString('hex').toUpperCase()}`;
    }
    if (/^irok\?$/i.test(line)) {
      // a transfer reports busy (255) once, then its outcome: 0 failed, 1 succeeded
      if (this.irPending == null) return 'OK 1';
      if (this.irPending.busy-- > 0) return 'OK 255';
      const ok = this.irPending.ok;
      this.irPending = null;
      return `OK ${ok ? 1 : 0}`;
    }
    if ((m = PAGE_RE.exec(line))) {
      const page = this.refusedPages.has(m[1].toLowerCase()) ? null : buildPage(m[1].toLowerCase(), this.state);
      return page == null ? 'ERROR' : `OK $${page}`;
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase());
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
        return `OK "${s.frame.description}"`;
      case 'band':
        return `OK "${s.band}"`;
      default:
        return 'ERROR';
    }
  }

  set(name, index, raw) {
    const s = this.state;
    const all = index === '*';
    const num = (v) => (/^-?\d+$/.test(String(v).trim()) ? Number.parseInt(v, 10) : NaN);
    const bool = (v) => num(v) === 0 || num(v) === 1;
    if (index == null) return this.setFrame(name, unquote(raw), num);
    if (all) {
      const values = parseList(raw);
      if (values.length !== s.channels.length) return false;
      if (name === 'txaltblock') {
        if (values.some((v) => !bool(v))) return false;
        values.forEach((v, i) => (s.channels[i].secondPilotBlock = num(v) === 1));
        return true;
      }
      if (name !== 'txgrptun') return false;
      if (values.some((v) => !(num(v) >= 0 && num(v) <= 4))) return false;
      values.forEach((v, i) => (s.channels[i].groupTuning = num(v)));
      return true;
    }
    // user groups: usrgrpname(g)="..", usrgrpfreq(g)=$<32 x u16 BE, 25 kHz units, FFFF empty>
    if (name === 'usrgrpname' || name === 'usrgrpfreq') {
      const g = s.groups[Number(index) - 1];
      if (!g) return false;
      if (name === 'usrgrpname') {
        const v = unquote(raw);
        if (v.length > ifbt2.UG_NAME_BYTES) return false;
        g.name = v;
      } else {
        const hex = String(raw).trim().replace(/^\$/, '');
        if (!/^[0-9A-F]{128}$/i.test(hex)) return false;
        const b = Buffer.from(hex, 'hex');
        g.frequencies = [];
        for (let k = 0; k < ifbt2.UG_SLOTS; k++) {
          const v = b.readUInt16BE(k * 2);
          if (v !== 0xffff) g.frequencies.push(v * ifbt2.UG_STEP_KHZ);
        }
      }
      s.frame.groupCounter++;
      return true;
    }
    // IR transfers: rxir(ch)=0 send freq, 1 send all, 2 get freq, 3 get all. `irFails` makes the next fail.
    if (name === 'rxir') {
      const c = s.channels[Number(index) - 1];
      if (!c || !(num(raw) >= 0 && num(raw) <= 3)) return false;
      const fails = !!this.irFails;
      this.irFails = false;
      this.irPending = { busy: 1, ok: !fails };
      if (num(raw) === 3 && !fails) c.rx.name = 'FROM RX';
      return true;
    }
    const ch = s.channels[Number(index) - 1];
    if (!ch) return false;
    const v = unquote(raw);
    const rxField = {
      rxusetxname: ['useTxName', (x) => bool(x), (x) => num(x) === 1],
      rxfplock: ['panelLock', (x) => bool(x), (x) => num(x) === 1],
      rxafbal: ['balance', (x) => num(x) >= -100 && num(x) <= 100, num],
      rxafbstfreq: ['boostCorner', (x) => num(x) >= 0 && num(x) <= 1, num],
      rxafbstgain: ['boostGain', (x) => num(x) >= 0 && num(x) <= 3, num],
      rxpregain: ['preGain', (x) => num(x) >= 0 && num(x) <= 4, num],
      rxaflim: ['limiter', (x) => num(x) >= -1 && num(x) <= 6, num],
      rxbatttype: ['battery', (x) => bool(x), num],
      rxlcdbltime: ['backlight', (x) => num(x) >= 0 && num(x) <= 2, num],
      rxmetmode: ['meterMode', (x) => bool(x), num],
    }[name];
    if (rxField) {
      const [field, ok, put] = rxField;
      if (!ok(v)) return false;
      ch.rx[field] = put(v);
      return true;
    }
    switch (name) {
      case 'rxname':
        if (v.length > ifbt2.NAME_BYTES) return false;
        ch.rx.name = v;
        return true;
      case 'rxtype':
        if (!ifbt2.receiverTypesFor(s.band).includes(num(v))) return false;
        ch.rx.type = num(v);
        return true;
      case 'rxblock':
        if (!ifbt2.receiverBlocksFor(s.band, ch.rx.type).includes(v)) return false;
        ch.rx.block = v;
        return true;
      case 'txrfname':
        if (v.length > ifbt2.NAME_BYTES) return false;
        ch.name = v;
        return true;
      case 'txrffreq': {
        const t = ifbt2.tuning({ rxBlock: ch.rx.block, rxType: ch.rx.type, band: s.band });
        if (!ifbt2.onGrid(num(v), t)) return false;
        ch.frequencyKhz = num(v);
        return true;
      }
      case 'txrfenable':
        if (!bool(v)) return false;
        ch.rfOn = num(v) === 1;
        return true;
      case 'txrfpwr':
        if (!ifbt2.powerLevels(s.id).some((p) => p.code === num(v))) return false;
        ch.power = num(v);
        return true;
      case 'txafmute':
        if (!bool(v)) return false;
        ch.mute = num(v) === 1;
        return true;
      case 'txafphase':
        if (!bool(v)) return false;
        ch.phaseInverted = num(v) === 1;
        return true;
      case 'txaftrim':
        if (!(num(v) >= ifbt2.TRIM.min && num(v) <= ifbt2.TRIM.max)) return false;
        ch.trimDb = num(v);
        return true;
      case 'txaftype':
        if (!(num(v) >= 0 && num(v) < ifbt2.INPUT_TYPES.length)) return false;
        ch.inputType = num(v);
        return true;
      case 'txcompat':
        if (!ifbt2.COMPAT_MODES.some((m) => m.code === num(v))) return false;
        ch.compat = num(v);
        return true;
      case 'txrolloff':
        if (!(num(v) >= 1 && num(v) <= ifbt2.ROLLOFFS.length)) return false;
        ch.rolloff = num(v);
        return true;
      default:
        return false;
    }
  }

  setFrame(name, v, num) {
    const f = this.state.frame;
    switch (name) {
      case 'desc':
        if (v.length > ifbt2.DESC_BYTES) return false;
        f.description = v;
        return true;
      case 'fplock':
        if (num(v) !== 0 && num(v) !== 1) return false;
        f.panelLock = num(v) === 1;
        return true;
      case 'fplcdbl':
        if (!(num(v) >= 0 && num(v) <= 3)) return false;
        f.backlight = num(v);
        return true;
      case 'tone':
        if (num(v) !== 0 && num(v) !== 1) return false;
        f.tone.on = num(v) === 1;
        return true;
      case 'tonefreq':
        if (!ifbt2.TONE_FREQUENCIES.includes(num(v))) return false;
        f.tone.frequencyHz = num(v);
        return true;
      case 'tonelvl':
        if (!ifbt2.TONE_LEVELS.some((l) => l.code === num(v))) return false;
        f.tone.level = num(v);
        return true;
      default:
        return false;
    }
  }
}
