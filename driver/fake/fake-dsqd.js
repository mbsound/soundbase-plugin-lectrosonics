// FakeDsqd: a TCP server that answers like a DSQD. It holds a full unit state,
// builds poll pages in the unit's layout, and applies set commands, so the
// driver and the adapter can be tested end to end with no hardware. It also
// backs the plugin's "simulate a unit" option.

import { HexWriter } from '../lecnet/hex.js';
import { parseList, unquote } from '../lecnet/reply.js';
import { FakeLecnet, SET_RE, QUERY_RE, PAGE_RE } from './fake-server.js';
import * as dsqd from '../models/dsqd.js';

const CHANNEL_DEFAULTS = [
  { name: 'LEAD VOX', frequencyKhz: 512_125, compat: 0 },
  { name: 'BV 1', frequencyKhz: 518_550, compat: 0 },
  { name: 'GTR', frequencyKhz: 527_300, compat: 3 },
  { name: 'SPARE', frequencyKhz: 541_975, compat: 0 },
];

/** `count` frequencies from `startKhz`, about `stepKhz` apart, on the 25 kHz grid. */
const spread = (startKhz, count, stepKhz) => Array.from({ length: count }, (_, i) => startKhz + i * stepKhz + ((i * 7) % 4) * 25);

export function defaultState() {
  return {
    id: 'DSQD',
    serial: '0000001',
    version: '2.1.04',
    hversion: 'DSQD-1',
    locale: 'NA',
    testTones: true,
    mf: {
      panelLock: false,
      dhcp: false,
      rxHasKey: false,
      rxKeyStored: false,
      phantomPower: 3,
      testTonesAvailable: true,
      keyPolicy: 0,
      description: 'STAGE LEFT RACK',
      backlight: 2,
      ip: '192.0.2.40',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      mac: '00:00:5E:00:53:01',
      tcpPort: 4080,
      lcdTimeout: 3,
      groupCounter: 1,
      scan: false,
    },
    channels: CHANNEL_DEFAULTS.map((d, i) => ({
      rx: {
        powered: true,
        phaseInverted: false,
        mute: i === 3,
        talkback: false,
        talkbackOutput: ((i + 1) % 4) + 1,
        groupTuning: i === 0 || i === 2 ? 1 : 0,
        name: d.name,
        compat: d.compat,
        frequencyKhz: d.frequencyKhz,
        audioLevel: 0,
        smartNr: 1,
        pilotBlock: 0,
        diversity: 0,
        testTone: false,
      },
      fast: {
        link: i !== 3,
        pllLock: true,
        keysMatch: true,
        unsquelched: i !== 3,
        antennaA: true,
        battWarn: 0,
        talkbackActive: false,
        txMute: false,
        scanning: false,
        rssiRaw: 120 + i * 10,
        audioPeak: -24,
        audio: -36,
        batteryPercent: 80 - i * 15,
        batteryMv: 1450 - i * 40,
        batteryTimerMin: 95 + i * 30,
      },
      tx: [0, 1].map(() => ({
        rfOn: true,
        phaseInverted: false,
        autoOn: false,
        panelLock: false,
        stepKhz: 25,
        hasKey: false,
        keyStored: false,
        useRxName: true,
        name: d.name,
        type: 3,
        block: d.compat === 3 ? '21' : '',
        batteryType: 1,
        batteryAlertMin: 240,
        buttonType: 0,
        gain: 22,
        lowCut: 2,
        backlight: 1,
      })),
    })),
    // four full-ish groups, as a coordinated show would leave them; U holds the simulated channels' frequencies
    groups: [
      { name: 'MAIN', frequencies: [470_100, 512_125, 518_550, 527_300, 541_975, 600_000, ...spread(472_500, 26, 1_500)] },
      { name: 'IEM', frequencies: spread(560_050, 24, 1_600) },
      { name: 'B STAGE', frequencies: spread(470_400, 16, 2_800) },
      { name: 'SPARE', frequencies: spread(575_100, 12, 3_100) },
    ],
  };
}

// --- pages ------------------------------------------------------------------

function writeFast(w, s) {
  for (const ch of s.channels) {
    const f = ch.fast;
    const on = ch.rx.powered;
    w.u8((f.pllLock ? 1 : 0) | (f.link && on ? 2 : 0) | (f.keysMatch ? 4 : 0) | (f.unsquelched && on ? 8 : 0) | (f.antennaA ? 0x10 : 0) | ((f.battWarn & 7) << 5));
    w.u8((f.talkbackActive ? 1 : 0) | (f.txMute ? 2 : 0) | (s.mf.scan ? 4 : 0));
    w.u8(0);
    w.u16le(on && f.link ? f.rssiRaw : 0);
    w.s8(on && f.link ? f.audioPeak : -120);
    w.s8(on && f.link ? f.audio : -120);
    w.u8(f.batteryPercent);
    w.u8(Math.floor(f.batteryMv / 100));
    w.u16le(f.batteryTimerMin);
    w.u8(f.batteryMv % 100);
    w.u8(1);
    w.zeros(18);
  }
}

function writeRx(w, s) {
  for (const { rx } of s.channels) {
    w.u8((rx.powered ? 1 : 0) | (rx.phaseInverted ? 2 : 0) | (rx.mute ? 4 : 0) | (rx.talkback ? 8 : 0) | (((rx.talkbackOutput - 1) & 3) << 4));
    w.u8(rx.groupTuning);
    w.str(rx.name, dsqd.NAME_BYTES);
    w.u8(rx.compat);
    w.s32le(rx.frequencyKhz);
    w.s32le(rx.frequencyKhz);
    w.s8(rx.audioLevel);
    w.u8(rx.smartNr);
    w.u16le(rx.pilotBlock);
    w.u16le(rx.pilotBlock);
    w.u8(rx.diversity);
    w.zeros(5);
  }
}

function writeTxSlot(w, t, versionByte) {
  w.u8((t.rfOn ? 1 : 0) | (t.phaseInverted ? 2 : 0) | (t.autoOn ? 4 : 0) | (t.panelLock ? 8 : 0) | (t.stepKhz === 25 ? 0x10 : 0) | (t.hasKey ? 0x20 : 0) | (t.keyStored ? 0x40 : 0) | (t.useRxName ? 0x80 : 0));
  w.u8(0);
  w.str(t.name, dsqd.NAME_BYTES);
  w.u8(t.type);
  const block = Buffer.alloc(dsqd.BLOCK_BYTES, 0);
  Buffer.from(t.block, 'latin1').subarray(0, dsqd.BLOCK_BYTES).copy(block);
  w.raw(block);
  w.u8(t.batteryType);
  w.u16le(t.batteryAlertMin);
  w.u8(t.buttonType);
  w.u8(t.gain == null ? 255 : t.gain);
  w.u8(t.lowCut);
  w.u8(t.backlight);
  w.u8(versionByte);
  w.u8(versionByte ? 7 : 0);
  w.zeros(8);
}

function writeTx(w, s) {
  for (const ch of s.channels) {
    writeTxSlot(w, ch.tx[0], (2 << 1) | 1);
    writeTxSlot(w, ch.tx[1], 0);
  }
}

function writeMf(w, s) {
  const m = s.mf;
  w.u8((m.panelLock ? 1 : 0) | (m.dhcp ? 2 : 0) | (m.rxHasKey ? 4 : 0) | (m.rxKeyStored ? 8 : 0) | ((m.phantomPower & 3) << 4) | (m.testTonesAvailable ? 0x40 : 0));
  w.u8(m.keyPolicy);
  w.str(m.description, dsqd.DESC_BYTES);
  w.u8(m.backlight);
  w.dotted(m.ip);
  w.dotted(m.netmask);
  w.dotted(m.gateway);
  w.hexBytes(m.mac, 6);
  w.u16le(m.tcpPort);
  w.u16le(80);
  w.u8(m.lcdTimeout);
  w.s16le(m.groupCounter);
}

function writeUg(w, s) {
  for (const g of s.groups) {
    for (let k = 0; k < dsqd.UG_SLOTS; k++) w.u16be(g.frequencies[k] == null ? 0xffff : g.frequencies[k] / dsqd.UG_STEP_KHZ);
  }
  for (const g of s.groups) w.str(g.name, dsqd.UG_NAME_BYTES);
}

function writeTt(w, s) {
  w.u8(s.channels.reduce((b, ch, i) => b | (ch.rx.testTone ? 1 << i : 0), 0));
}

export function buildPage(poll, s) {
  const w = new HexWriter();
  writeFast(w, s);
  ({ pollrx: writeRx, polltx: writeTx, pollmf: writeMf, pollug: writeUg, polltt: writeTt })[poll]?.(w, s);
  return w.toHex();
}

// --- the server ---------------------------------------------------------------

export class FakeDsqd extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
  }

  /** Move the meters a little, like a live unit. */
  animate(intervalMs = 100) {
    this.every(intervalMs, () => {
      for (const ch of this.state.channels) {
        const f = ch.fast;
        f.rssiRaw = Math.max(40, Math.min(230, f.rssiRaw + Math.round((Math.random() - 0.5) * 12)));
        f.audio = Math.max(-110, Math.min(-6, f.audio + Math.round((Math.random() - 0.5) * 10)));
        f.audioPeak = Math.min(0, f.audio + 12);
        f.antennaA = Math.random() < 0.7 ? f.antennaA : !f.antennaA;
      }
      if (this.state.mf.scan) this.scanLevels = this.spectrum();
    });
  }

  answer(line) {
    let m;
    if ((m = PAGE_RE.exec(line))) {
      const poll = m[1].toLowerCase();
      if (poll === 'pollsd') {
        const [offset, width] = String(m[2] ?? '').split(',').map(Number);
        if (!(offset >= 0 && width > 0 && offset + width <= dsqd.SCAN.points)) return 'ERROR';
        const w = new HexWriter();
        writeFast(w, this.state);
        const levels = this.scanLevels ?? [];
        for (let i = 0; i < width; i++) w.u8(levels[offset + i] ?? 0);
        return `OK $${w.toHex()}`;
      }
      if (poll === 'polltt' && !this.state.testTones) return 'ERROR';
      if (!['pollrx', 'polltx', 'pollmf', 'pollug', 'polltt'].includes(poll)) return 'ERROR';
      return `OK $${buildPage(poll, this.state)}`;
    }
    if (/^irok\?$/i.test(line)) {
      // a transfer reports busy (255) once, then its outcome: 0 failed, 1 succeeded
      if (this.irPending == null) return 'OK 1';
      if (this.irPending.busy-- > 0) return 'OK 255';
      const ok = this.irPending.ok;
      this.irPending = null;
      return `OK ${ok ? 1 : 0}`;
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase(), m[2]);
    if ((m = SET_RE.exec(line))) return this.set(m[1].toLowerCase(), m[2], m[3]) ? 'OK' : 'ERROR';
    if ((m = /^([a-z]+)(?:\((\d)\))?$/i.exec(line))) return this.action(m[1].toLowerCase(), m[2] ? Number(m[2]) : null) ? 'OK' : 'ERROR';
    return 'ERROR';
  }

  /**
   * What a scan finds: a noise floor around -100 dBm and a carrier at each
   * channel's frequency, plus a few strangers. Level bytes, dBm = byte / 4 - 107.
   */
  spectrum() {
    const { startKhz, stepKhz, points } = dsqd.SCAN;
    const carriers = [...this.state.channels.map((c) => c.rx.frequencyKhz), 548_000, 571_300, 590_150].map((khz) => ({ khz, dbm: -55 - Math.random() * 15 }));
    return Array.from({ length: points }, (_, i) => {
      const khz = startKhz + i * stepKhz;
      let dbm = -101 + Math.random() * 4;
      for (const c of carriers) {
        const off = Math.abs(khz - c.khz);
        if (off <= 300) dbm = Math.max(dbm, c.dbm - off / 20);
      }
      return Math.max(0, Math.min(255, Math.round((dbm + 107) * 4)));
    });
  }

  /** Actions with no value: IR transfers and key creation. `irFails` makes the next transfer fail. */
  action(name, ch) {
    const s = this.state;
    const ir = (ok = !this.irFails) => {
      this.irFails = false;
      this.irPending = { busy: 1, ok };
      return true;
    };
    switch (name) {
      case 'txsendfreq':
      case 'txsendset':
      case 'txgetset':
        if (!(ch >= 1 && ch <= s.channels.length)) return false;
        if (name === 'txgetset' && this.irPending == null && !this.irFails) s.channels[ch - 1].rx.name = 'FROM TX';
        return ir();
      case 'irsendkey':
      case 'usrgrpsend':
      case 'usrgrpget':
        return ir();
      case 'scaninit':
        this.scanLevels = null;
        return true;
      case 'createkey':
        if (s.mf.keyPolicy === 0) return false;
        s.mf.rxHasKey = true;
        s.mf.rxKeyStored = s.mf.keyPolicy !== 3;
        return true;
      default:
        return false;
    }
  }

  query(name, index) {
    const s = this.state;
    const ch = index ? s.channels[Number(index) - 1] : null;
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
        return `OK "${s.mf.description}"`;
      case 'locale':
        return `OK "${s.locale}"`;
      case 'rxfreq':
        return ch ? `OK ${ch.rx.frequencyKhz}` : `OK {${s.channels.map((c) => c.rx.frequencyKhz).join(',')}}`;
      case 'rxname':
        return ch ? `OK "${ch.rx.name}"` : 'ERROR';
      case 'rxmute':
        return ch ? `OK ${ch.rx.mute ? 1 : 0}` : 'ERROR';
      default:
        return 'ERROR';
    }
  }

  set(name, index, raw) {
    const s = this.state;
    const all = index === '*';
    const values = all ? parseList(raw) : [unquote(raw)];
    const targets = all ? s.channels.map((_, i) => i) : index ? [Number(index) - 1] : [];
    const num = (v) => Number.parseInt(v, 10);
    if (index && !all && !s.channels[targets[0]]) return false;
    if (name === 'rxdivmode') {
      // one value per pair of channels, held by the pair's first channel
      if (!all || values.length !== s.channels.length / 2) return false;
      const modes = values.map(num);
      if (modes.some((m) => ![0, 1, 2].includes(m))) return false;
      modes.forEach((m, pair) => {
        s.channels[pair * 2].rx.diversity = m;
        s.channels[pair * 2 + 1].rx.diversity = m;
      });
      return true;
    }
    if (all && values.length !== s.channels.length) return false;
    const each = (fn) => targets.forEach((t, k) => fn(s.channels[t], values[all ? k : 0]));
    switch (name) {
      case 'rxfreq': {
        const bad = targets.some((t, k) => {
          const v = num(values[all ? k : 0]);
          return !(v >= dsqd.TUNING.minKhz && v <= dsqd.TUNING.maxKhz && v % dsqd.TUNING.stepKhz === 0);
        });
        if (bad) return false;
        each((c, v) => (c.rx.frequencyKhz = num(v)));
        return true;
      }
      case 'rxmute':
        each((c, v) => (c.rx.mute = num(v) === 1));
        return true;
      case 'rxpwr':
        each((c, v) => (c.rx.powered = num(v) === 1));
        return true;
      case 'rxphase':
        each((c, v) => (c.rx.phaseInverted = num(v) === 1));
        return true;
      case 'rxsmartnr':
        each((c, v) => (c.rx.smartNr = Math.max(0, Math.min(2, num(v)))));
        return true;
      case 'rxname':
        each((c, v) => (c.rx.name = String(v).slice(0, dsqd.NAME_BYTES)));
        return true;
      case 'rxtone':
        each((c, v) => (c.rx.testTone = num(v) === 1));
        return true;
      case 'rxalevel':
        each((c, v) => (c.rx.audioLevel = Math.max(dsqd.AUDIO_LEVEL.min, Math.min(dsqd.AUDIO_LEVEL.max, num(v)))));
        return true;
      case 'rxmode':
        if (values.some((v) => !dsqd.COMPAT_MODES.some((m) => m.code === num(v)))) return false;
        each((c, v) => (c.rx.compat = num(v)));
        return true;
      case 'rxgrptun':
        each((c, v) => (c.rx.groupTuning = num(v)));
        return true;
      case 'rxtben':
        each((c, v) => (c.rx.talkback = num(v) === 1));
        return true;
      case 'rxtboutch':
        // the output a channel's talkback leaves on, 1-4
        if (values.some((v) => !(num(v) >= 1 && num(v) <= s.channels.length))) return false;
        each((c, v) => (c.rx.talkbackOutput = num(v)));
        return true;
      case 'txbatt': {
        const types = values.map(num);
        if (types.some((t) => !(t >= 0 && t < dsqd.BATTERY_TYPES.length))) return false;
        each((c, v) => (c.tx[1].batteryType = num(v)));
        return true;
      }
      case 'txname':
        each((c, v) => (c.tx[1].name = String(v).slice(0, dsqd.NAME_BYTES)));
        return true;
      case 'txblock':
        each((c, v) => (c.tx[1].block = String(v)));
        return true;
      case 'txstepsize':
        each((c, v) => (c.tx[1].stepKhz = num(v) === 25 ? 25 : 100));
        return true;
      case 'desc':
        s.mf.description = values[0].slice(0, dsqd.DESC_BYTES);
        return true;
      case 'scan':
        s.mf.scan = num(values[0]) === 1;
        if (s.mf.scan) this.scanLevels = this.spectrum();
        return true;
      case 'locale':
        return true;
      case 'fplock':
        s.mf.panelLock = num(values[0]) === 1;
        return true;
      case 'fplcdbl':
        if (!(num(values[0]) >= 0 && num(values[0]) <= 3)) return false;
        s.mf.backlight = num(values[0]);
        return true;
      case 'fplcdbltime':
        if (!(num(values[0]) >= 0 && num(values[0]) <= 2)) return false;
        s.mf.lcdTimeout = num(values[0]);
        return true;
      case 'phantpwr':
        if (!(num(values[0]) >= 0 && num(values[0]) <= 3)) return false;
        s.mf.phantomPower = num(values[0]);
        return true;
      case 'kpolicy':
        if (!(num(values[0]) >= 0 && num(values[0]) <= 3)) return false;
        s.mf.keyPolicy = num(values[0]);
        s.mf.rxHasKey = false;
        s.mf.rxKeyStored = false;
        return true;
      case 'txbalert':
        if (!(num(values[0]) >= 0 && num(values[0]) <= 5999)) return false;
        each((c, v) => (c.tx[1].batteryAlertMin = num(v)));
        return true;
      case 'txbtime':
        each((c) => (c.fast.batteryTimerMin = 0));
        return true;
      case 'usrgrpname':
        if (!(Number(index) >= 1 && Number(index) <= 4)) return false;
        s.groups[Number(index) - 1].name = unquote(raw).slice(0, 8);
        s.mf.groupCounter += 1;
        return true;
      case 'usrgrpfreq': {
        const g = Number(index);
        const hex = String(raw).replace(/^\$/, '');
        if (!(g >= 1 && g <= 4) || hex.length !== 128) return false;
        const b = Buffer.from(hex, 'hex');
        const list = [];
        for (let k = 0; k < 32; k++) {
          const v = b.readUInt16BE(k * 2);
          if (v !== 0xffff) list.push(v * dsqd.UG_STEP_KHZ);
        }
        s.groups[g - 1].frequencies = list;
        s.mf.groupCounter += 1;
        return true;
      }
      default:
        return false;
    }
  }
}
