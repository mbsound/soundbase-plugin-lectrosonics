// FakeOctoPack2: a TCP server that answers like an OctoPack2 with three slot
// receiver modules fitted and one slot empty. It holds a full unit state,
// builds poll pages in the unit's layout, and applies set commands in the
// unit's index forms, so the driver and the adapter can be tested end to end
// with no hardware. It also backs the plugin's "simulate a unit" option.

import { HexWriter } from '../lecnet/hex.js';
import { parseList, unquote } from '../lecnet/reply.js';
import { FakeLecnet, SET_RE, QUERY_RE, PAGE_RE } from './fake-server.js';
import * as op from '../models/octopack2.js';

const MODULE_DEFAULTS = [
  { block: 'A1', moduleId: 'SRC-A1', aux: '1.12', names: ['LEAD VOX', 'BV 1'], freqs: [512_100, 518_500], compat: [4, 4] },
  { block: 'B1', moduleId: 'SRC-B1', aux: '1.12', names: ['GTR', 'BASS'], freqs: [560_000, 571_200], compat: [4, 9] },
  { block: '19', moduleId: 'SRB-19', aux: '2.03', names: ['HOST', 'TB OUT'], freqs: [490_000, 491_200], compat: [4, 4], groupTuning: [0, 2] },
  null,
];

export function defaultState() {
  const modules = MODULE_DEFAULTS.map((d, m) => ({
    present: d != null,
    block: d?.block ?? '',
    moduleId: d?.moduleId ?? '',
    aux: d?.aux ?? '',
    powered: d != null,
    diversityMode: 0,
    mixMode: 0,
    panelLock: false,
    backlight: 1,
    talkbackEnable: false,
    groupCounter: m,
    groups: { U: m === 0 ? [80, 1200] : [], V: [] },
    scanning: false,
    scanCursor: 0,
  }));
  const channels = [];
  for (let i = 0; i < op.CHANNELS; i++) {
    const m = Math.floor(i / 2);
    const d = MODULE_DEFAULTS[m];
    const s = i % 2;
    const block = d?.block ?? '';
    const range = op.blockRange(block);
    const khz = d ? d.freqs[s] : 0;
    const pilot = d ? op.requiredPilotBlock({ block, pilotBlock: 0 }, { block }, khz) : 0;
    channels.push({
      rx: {
        name: d ? d.names[s] : '',
        chanIndex: range ? (khz - range.startKhz) / 25 : 0,
        pilotBlock: pilot,
        compat: d ? d.compat[s] : 0,
        audioLevel: d ? -10 : 0,
        smartNr: d ? 1 : 0,
        groupTuning: d?.groupTuning?.[s] ?? 0,
        phaseInverted: false,
        pilotBypass: false,
        batteryAlertMin: 120,
        mixTrim: 0,
      },
      fast: {
        link: d != null && i !== 5,
        pllLock: d != null,
        pilotTone: d != null && i !== 5,
        diversity: 1,
        battWarn: i === 3 ? 1 : 0,
        talkbackActive: false,
        rssiRaw: d ? 150 + i * 5 : 0,
        audioRaw: d ? 4000 + i * 500 : 0,
        batteryTimerMin: 45 + i * 10,
        batteryCentivolts: 150 - i * 4,
        batteryPercent: 90 - i * 8,
      },
      tx: { stepKhz: i < 4 ? 25 : 100, batteryType: i % 2 ? 3 : 4, block },
    });
  }
  return {
    id: 'OCTOPACK2',
    serial: '0000042',
    version: '1.4.0',
    hversion: 'OCTOPACK2-1',
    modules,
    channels,
    fd: {
      dhcp: false,
      description: 'OCTOPACK RACK',
      ip: '192.0.2.60',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      tcpPort: 4080,
      mac: '00:00:5E:00:53:22',
    },
  };
}

const moduleOfIndex = (i) => Math.floor(i / 2);

// --- pages ------------------------------------------------------------------

function writeFast(w, s) {
  s.channels.forEach((ch, i) => {
    const mod = s.modules[moduleOfIndex(i)];
    const f = ch.fast;
    const on = mod.present && mod.powered;
    const live = on && f.link;
    const flags =
      (live && f.diversity === 2 ? 0x0001 : 0) |
      (on && f.pllLock ? 0x0002 : 0) |
      (live ? 0x0004 : 0) |
      (live && f.pilotTone ? 0x0010 : 0) |
      (ch.rx.pilotBypass ? 0x0020 : 0) |
      (ch.rx.phaseInverted ? 0x0040 : 0) |
      (mod.present ? 0x0080 : 0) |
      (on ? 0x0100 : 0) |
      (on && mod.scanning ? 0x0200 : 0) |
      ((live ? f.battWarn & 7 : 0) << 11) |
      (live && f.talkbackActive ? 0x8000 : 0);
    w.u16le(flags);
    w.u16le(on ? (live ? f.rssiRaw : 8) : 0);
    w.u16le(live ? f.audioRaw : 0);
    w.u16le(live ? f.batteryTimerMin : 0);
    w.u8(live ? f.batteryCentivolts : 0);
    w.u8(live ? f.batteryPercent : 0);
  });
  for (const mod of s.modules) w.s16le(mod.groupCounter);
}

function writeRx(w, s) {
  s.channels.forEach((ch, i) => {
    const mod = s.modules[moduleOfIndex(i)];
    const r = ch.rx;
    const first = i % 2 === 0;
    w.s16le(r.batteryAlertMin);
    w.s8(r.audioLevel);
    w.u8(first ? mod.diversityMode : 0);
    w.u8(r.smartNr);
    w.u8(r.groupTuning);
    w.str(r.name, op.NAME_BYTES);
    w.str(mod.moduleId, op.RXID_BYTES);
    w.str(mod.block, op.BLOCK_BYTES);
    w.u8(r.compat);
    const talkbackAvailable = op.moduleType(mod.block) === op.MODULE_TYPES.SRC && r.compat === 4;
    w.u8((mod.panelLock ? 1 : 0) | ((mod.backlight & 3) << 1) | (talkbackAvailable ? 0x40 : 0) | (first && mod.talkbackEnable ? 0x80 : 0));
    w.s16le(r.chanIndex);
    w.s16le(r.chanIndex);
    w.s16le(r.pilotBlock);
    w.s16le(r.pilotBlock);
    w.u8(mod.mixMode);
    w.u8(r.mixTrim);
  });
}

function writeTx(w, s) {
  for (const ch of s.channels) {
    w.u8(ch.tx.stepKhz === 25 ? 0x08 : 0);
    w.u8(0);
    w.u8(ch.tx.batteryType);
    w.str(ch.tx.block, op.BLOCK_BYTES);
    w.zeros(5);
  }
}

function writeFd(w, s) {
  const d = s.fd;
  w.u8(d.dhcp ? 0x02 : 0);
  w.u8(0);
  w.str(d.description, op.DESC_BYTES);
  w.u8(0);
  w.dotted(d.ip);
  w.dotted(d.netmask);
  w.dotted(d.gateway);
  w.u16le(d.tcpPort);
  w.hexBytes(d.mac, 6);
  w.str(s.version, op.VERSION_BYTES);
  w.str(s.hversion, op.VERSION_BYTES);
  w.u8(0);
}

function writeUg(w, s, m) {
  const g = s.modules[m - 1].groups;
  for (const id of ['U', 'V']) {
    w.u8(g[id].length);
    for (const idx of g[id]) w.u16le(idx);
  }
}

/** How many scan levels one pollsd page carries. */
export const SD_CHUNK = 64;

/**
 * A module's simulated scan level at `khz`: a noise floor, with a carrier at
 * each of the frame's tuned frequencies.
 */
export function scanLevel(s, khz) {
  let level = 20 + ((khz / 100) % 7);
  for (const [i, ch] of s.channels.entries()) {
    const mod = s.modules[moduleOfIndex(i)];
    const r = op.blockRange(mod.block);
    if (!mod.present || !r) continue;
    const f = ch.rx.chanIndex * 25 + r.startKhz;
    const d = Math.abs(khz - f);
    if (d <= 300) level = Math.max(level, 180 - d / 3);
  }
  return Math.round(level);
}

/** The next chunk of module m's scan: where it starts, then the levels. */
function writeSd(w, s, m) {
  const mod = s.modules[m - 1];
  const g = op.moduleScan(mod.block);
  const start = mod.scanCursor % g.points;
  const count = Math.min(SD_CHUNK, g.points);
  w.u16be(start);
  for (let k = 0; k < count; k++) w.u8(scanLevel(s, g.startKhz + ((start + k) % g.points) * g.stepKhz));
  mod.scanCursor = (start + count) % g.points;
}

/** A page as the unit sends it. `poll` may carry an index, e.g. 'pollug(2)'. */
export function buildPage(poll, s) {
  const w = new HexWriter();
  writeFast(w, s);
  const base = op.pollBase(poll);
  if (base === 'pollug') writeUg(w, s, Number(/\((\d+)\)/.exec(poll)?.[1]));
  else if (base === 'pollsd') writeSd(w, s, moduleOfIndex(Number(/\((\d+)\)/.exec(poll)?.[1]) - 1) + 1);
  else ({ pollrx: writeRx, polltx: writeTx, pollfd: writeFd })[base]?.(w, s);
  return w.toHex();
}

// --- the server ---------------------------------------------------------------

const isInt = (v) => /^-?\d+$/.test(String(v).trim());
const ACTION_RE = /^([a-z0-9_]+)\(([^)]*)\)$/i;

export class FakeOctoPack2 extends FakeLecnet {
  constructor(state = defaultState()) {
    super();
    this.state = state;
  }

  /** Move the meters a little, like a live unit. */
  animate(intervalMs = 100) {
    this.every(intervalMs, () => {
      for (const ch of this.state.channels) {
        const f = ch.fast;
        f.rssiRaw = Math.max(40, Math.min(240, f.rssiRaw + Math.round((Math.random() - 0.5) * 16)));
        f.audioRaw = Math.max(0, Math.min(20_000, f.audioRaw + Math.round((Math.random() - 0.5) * 3000)));
        if (Math.random() < 0.2) f.diversity = f.diversity === 1 ? 2 : 1;
      }
    });
  }

  answer(line) {
    let m;
    if ((m = PAGE_RE.exec(line))) {
      const poll = m[1].toLowerCase();
      if (poll === 'pollug') {
        const mod = Number(m[2]);
        if (!Number.isInteger(mod) || mod < 1 || mod > op.MODULES) return 'ERROR';
        return `OK $${buildPage(`pollug(${mod})`, this.state)}`;
      }
      if (poll === 'pollsd') {
        const ch = Number(m[2]);
        if (!Number.isInteger(ch) || ch < 1 || ch > op.CHANNELS) return 'ERROR';
        const mod = this.state.modules[moduleOfIndex(ch - 1)];
        if (!mod.present || !mod.powered || !mod.scanning) return 'ERROR';
        return `OK $${buildPage(`pollsd(${ch})`, this.state)}`;
      }
      if (m[2] != null || !['pollrx', 'polltx', 'pollfd'].includes(poll)) return 'ERROR';
      return `OK $${buildPage(poll, this.state)}`;
    }
    if ((m = QUERY_RE.exec(line))) return this.query(m[1].toLowerCase(), m[2]);
    if ((m = SET_RE.exec(line))) return this.set(m[1].toLowerCase(), m[2], m[3]) ? 'OK' : 'ERROR';
    if ((m = ACTION_RE.exec(line))) return this.action(m[1].toLowerCase(), m[2]) ? 'OK' : 'ERROR';
    return 'ERROR';
  }

  query(name, index) {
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
        return `OK "${s.fd.description}"`;
      case 'rxauxver': {
        const mod = s.modules[Number(index) - 1];
        return mod?.present ? `OK "${mod.aux}"` : 'ERROR';
      }
      case 'rxready':
        return index === '*' ? `OK {${s.modules.map((x) => (x.present && x.powered ? 1 : 0)).join(',')}}` : 'ERROR';
      default:
        return 'ERROR';
    }
  }

  /** A command with no value: `txsendset(m,s)` sends a channel's settings to its transmitter. */
  action(name, index) {
    if (name !== 'txsendset') return false;
    const mm = /^([1-4]),([12])$/.exec(String(index).replace(/\s/g, ''));
    if (!mm) return false;
    const mod = this.state.modules[Number(mm[1]) - 1];
    if (!mod.present || !mod.powered || op.moduleType(mod.block) !== op.MODULE_TYPES.SRC) return false;
    this.sent = [...(this.sent ?? []), `${mm[1]},${mm[2]}`];
    return true;
  }

  /**
   * Module targets: `m` -> [one module], `*` -> all four. Returns [{ m, raw }]
   * (m 0-based) or null when the form or the count is wrong.
   */
  moduleTargets(index, raw, { vectorOnly = false } = {}) {
    const idx = String(index ?? '').replace(/\s/g, '');
    if (idx === '*') {
      const values = parseList(raw);
      if (values.length !== op.MODULES) return null;
      return values.map((v, m) => ({ m, raw: v }));
    }
    if (vectorOnly || !/^[1-4]$/.test(idx)) return null;
    const m = Number(idx) - 1;
    if (!this.state.modules[m].present) return null;
    return [{ m, raw: unquote(raw) }];
  }

  /** Apply `fn(module, value, m)` to every fitted target after checking each value with `ok`. */
  applyModules(index, raw, ok, fn, opts) {
    const targets = this.moduleTargets(index, raw, opts);
    if (!targets) return false;
    if (targets.some((t) => !isInt(t.raw))) return false;
    const fitted = targets.filter((t) => this.state.modules[t.m].present);
    if (fitted.some((t) => !ok(Number(t.raw), t.m))) return false;
    for (const t of fitted) fn(this.state.modules[t.m], Number(t.raw), t.m);
    return true;
  }

  /**
   * Resolve a channel index form: `m,s` -> [one channel], `*,*` -> all eight.
   * Returns [{ i, raw }] or null when the form or the count is wrong.
   */
  channelTargets(index, raw) {
    const idx = String(index ?? '').replace(/\s/g, '');
    if (idx === '*,*') {
      const values = parseList(raw);
      if (values.length !== op.CHANNELS) return null;
      return values.map((v, i) => ({ i, raw: v }));
    }
    const mm = /^([1-4]),([12])$/.exec(idx);
    if (!mm) return null;
    const i = (Number(mm[1]) - 1) * 2 + Number(mm[2]) - 1;
    if (!this.state.modules[moduleOfIndex(i)].present) return null;
    return [{ i, raw: unquote(raw) }];
  }

  /** Apply `fn(channel, value, i)` to every fitted target after checking each value with `ok`. */
  applyChannels(index, raw, ok, fn) {
    const targets = this.channelTargets(index, raw);
    if (!targets) return false;
    const fitted = targets.filter((t) => this.state.modules[moduleOfIndex(t.i)].present);
    if (targets.some((t) => !isInt(t.raw))) return false;
    if (fitted.some((t) => !ok(Number(t.raw), t.i))) return false;
    for (const t of fitted) fn(this.state.channels[t.i], Number(t.raw), t.i);
    return true;
  }

  set(name, index, raw) {
    const s = this.state;
    const bit = (v) => v === 0 || v === 1;
    switch (name) {
      case 'rxchan':
        return this.applyChannels(
          index,
          raw,
          (v, i) => {
            const r = op.blockRange(s.modules[moduleOfIndex(i)].block);
            return r != null && v >= 0 && v <= op.maxIndex(r);
          },
          (c, v) => (c.rx.chanIndex = v),
        );
      case 'rxcompat':
        return this.applyChannels(
          index,
          raw,
          (v, i) => {
            const block = s.modules[moduleOfIndex(i)].block;
            if (!op.compatModesFor(block).some((x) => x.code === v)) return false;
            return !(op.moduleType(block) === op.MODULE_TYPES.SRB && v === op.SRB_TALKBACK && i % 2 === 1);
          },
          (c, v) => (c.rx.compat = v),
        );
      case 'rxphase':
        return this.applyChannels(index, raw, bit, (c, v) => (c.rx.phaseInverted = v === 1));
      case 'rxsqbp':
        return this.applyChannels(index, raw, bit, (c, v) => (c.rx.pilotBypass = v === 1));
      case 'rxsmartnr':
        return this.applyChannels(index, raw, (v) => v >= 0 && v <= 2, (c, v) => (c.rx.smartNr = v));
      case 'rxalevel':
        return this.applyChannels(index, raw, (v) => v >= op.AUDIO_LEVEL.min && v <= op.AUDIO_LEVEL.max, (c, v) => (c.rx.audioLevel = v));
      case 'rxgrptun':
        return this.applyChannels(
          index,
          raw,
          (v, i) => v >= 0 && v < op.groupTuningList(s.modules[moduleOfIndex(i)].block).length,
          (c, v) => (c.rx.groupTuning = v),
        );
      case 'rxpilotblk': {
        if (index !== '*') return false;
        const values = parseList(raw);
        if (values.length !== op.CHANNELS || values.some((v) => !isInt(v) || Number(v) < 0)) return false;
        values.forEach((v, i) => {
          if (s.modules[moduleOfIndex(i)].present) s.channels[i].rx.pilotBlock = Number(v);
        });
        return true;
      }
      case 'rxpwr': {
        if (index === '*') {
          const values = parseList(raw);
          if (values.length !== op.MODULES || values.some((v) => !isInt(v) || !bit(Number(v)))) return false;
          values.forEach((v, m) => {
            if (s.modules[m].present) s.modules[m].powered = Number(v) === 1;
          });
          return true;
        }
        const mod = s.modules[Number(index) - 1];
        const v = unquote(raw);
        if (!/^[1-4]$/.test(String(index)) || !mod.present || !isInt(v) || !bit(Number(v))) return false;
        mod.powered = Number(v) === 1;
        return true;
      }
      case 'rxmixtrim':
        return this.applyChannels(index, raw, (v) => v >= 0 && v <= -op.MIX_TRIM.min, (c, v) => (c.rx.mixTrim = v));
      case 'txstepsize':
        return this.applyChannels(index, raw, bit, (c, v) => (c.tx.stepKhz = v === 1 ? 25 : 100));
      case 'txbtype':
        return this.applyChannels(index, raw, (v) => v >= 0 && v < op.BATTERY_TYPES.length, (c, v) => (c.tx.batteryType = v));
      case 'txbtime':
        return this.applyChannels(index, raw, (v) => v >= 0 && v <= op.BATTERY_ALERT_MAX_MIN, (c, v) => (c.rx.batteryAlertMin = v));
      case 'rxmixmode':
        return this.applyModules(index, raw, (v) => v >= 0 && v < op.MIX_MODES.length, (mod, v) => (mod.mixMode = v));
      case 'rxlocked':
        return this.applyModules(index, raw, bit, (mod, v) => (mod.panelLock = v === 1));
      case 'rxbl':
        return this.applyModules(index, raw, (v) => v >= 0 && v < op.BACKLIGHT.length, (mod, v) => (mod.backlight = v));
      case 'rxdivmode':
        return this.applyModules(index, raw, bit, (mod, v) => (mod.diversityMode = v), { vectorOnly: true });
      case 'rxtben':
        return this.applyModules(
          index,
          raw,
          (v, m) => bit(v) && (v === 0 || (op.moduleType(s.modules[m].block) === op.MODULE_TYPES.SRC && s.channels[2 * m].rx.compat === 4)),
          (mod, v) => (mod.talkbackEnable = v === 1),
          { vectorOnly: true },
        );
      case 'txblock606':
        return this.applyModules(
          index,
          raw,
          (v, m) => bit(v) && (v === 0 || op.offersBlock606(s.modules[m].block)),
          (mod, v, m) => {
            if (!op.offersBlock606(mod.block)) return;
            for (const i of [2 * m, 2 * m + 1]) s.channels[i].tx.block = v === 1 ? '606' : mod.block;
          },
          { vectorOnly: true },
        );
      case 'rxscan':
        return this.applyModules(
          index,
          raw,
          (v, m) => bit(v) && (v === 0 || s.modules[m].powered),
          (mod, v) => (mod.scanning = v === 1),
          { vectorOnly: true },
        );
      case 'rxscaninit': {
        if (!/^[1-4]$/.test(String(index)) || unquote(raw) !== '1') return false;
        const mod = s.modules[Number(index) - 1];
        if (!mod.present) return false;
        mod.scanCursor = 0;
        return true;
      }
      case 'usrgrpfreq': {
        const mm = /^([1-4]),([12])$/.exec(String(index ?? '').replace(/\s/g, ''));
        const hex = /^\$([0-9A-F]*)$/i.exec(String(raw).trim());
        if (!mm || !hex || hex[1].length < 2 || hex[1].length % 2) return false;
        const mod = s.modules[Number(mm[1]) - 1];
        if (!mod.present) return false;
        const bytes = Buffer.from(hex[1], 'hex');
        const count = bytes[0];
        if (count > op.UG_MAX_ENTRIES || bytes.length !== 1 + 2 * count) return false;
        const r = op.blockRange(mod.block);
        const entries = [];
        for (let k = 0; k < count; k++) entries.push(bytes.readUInt16LE(1 + 2 * k));
        if (entries.some((idx) => op.groupIndexToKhz(idx, mod.block) == null || op.groupIndexToKhz(idx, mod.block) >= r.startKhz + r.widthKhz)) return false;
        mod.groups[mm[2] === '1' ? 'U' : 'V'] = entries;
        mod.groupCounter += 1;
        return true;
      }
      case 'rxname': {
        if (!/^[1-8]$/.test(String(index))) return false;
        const i = Number(index) - 1;
        if (!s.modules[moduleOfIndex(i)].present) return false;
        if (!/^".*"$/.test(raw.trim())) return false;
        s.channels[i].rx.name = unquote(raw).slice(0, op.NAME_MAX);
        return true;
      }
      case 'desc':
        if (index != null || !/^".*"$/.test(raw.trim())) return false;
        s.fd.description = unquote(raw).slice(0, op.DESC_MAX);
        return true;
      default:
        return false;
    }
  }
}
