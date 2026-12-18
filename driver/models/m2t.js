// M2T / M2T-X: two-carrier Duet IEM transmitter, controlled over TCP.
//
// Each channel is one RF carrier (A, B) with two audio inputs (1, 2). The unit
// also stores the settings it sends to each channel's M2R beltpack, and
// reports them on the same page.
//
// The unit has one poll page. `poll2? $` is the current form; firmware that
// answers it with ERROR is polled with `poll? $` instead, which lacks one flag
// byte (Flags E). Firmware before 2.0.01 also lacks the two master-volume
// bytes (an M2T-X of that age has one spare byte fewer instead). Layout, with
// byte offsets for a page with both:
//
//     0  30  description (string)
//    30  10  -
//    40   4  frequency ch A, kHz (s32 LE)      44  4  frequency ch B
//    48  15  name ch A                         63 15  name ch B
//    78  15  input names A1, A2, B1, B2 (4 x 15)
//   138   1  flags A    139  1  flags B    140  1  flags C
//   141   1  key policy (firmware 4.0.00 and later, and every M2T-X)
//   142   4  input meters A1 A2 B1 B2 (s8, half-dB steps, 40 = 0 dBFS)
//   146   4  peak hold (same order)
//   150   4  input level A1 A2 B1 B2 (0 = -10 dBV, 1 = +4 dBu)
//   154   4  input trim A1 A2 B1 B2 (s8, dB)
//   158   2  RF power index A, B
//   160   1  beltpack flags
//   161..176  beltpack audio settings A, B (width, balance, volumes, HF boost, pre-gain, limiter)
//   177   1  scan data counter
//   178   2  beltpack battery type A, B
//   180   1  flags D (M2T only: volume lock, taper, compat mode)
//   181   2  beltpack master volume A, B (firmware 2.0.01 and later)
//   183   2  beltpack LCD timeout A, B     185  2  mix mode A, B     187  2  meter mode A, B
//   189  15  beltpack name A              204 15  beltpack name B
//   219   1  flags E (poll2 only)
//   then 28 bytes: backlight, 2 -, gateway 4, netmask 4, MAC 6, TCP port 2, 4 -, IP 4, 1 -
//
// The M2T-X does not use the flags D and master-volume bytes, nor bits 4..7 of
// the beltpack flags: its bytes 180..182 are spare (180..181 before 2.0.01).

import { HexReader } from '../lecnet/hex.js';

export const MODEL = 'M2T';
export const IDS = Object.freeze(['M2T', 'M2T/E01', 'M2T/E02', 'M2T/E06', 'M2T-X', 'M2T-X/E01', 'M2T-X/E02', 'M2T-X/E06']);
export const CHANNELS = 2;
export const INPUTS = 2;

export const DESC_BYTES = 30;
export const NAME_BYTES = 15;
/** The network tail, from the backlight byte to the end of the page. */
export const TAIL_BYTES = 28;

export const OFFSETS = Object.freeze({
  description: 0,
  frequency: 40,
  name: 48,
  inputName: 78,
  flagsA: 138,
  flagsB: 139,
  flagsC: 140,
  keyPolicy: 141,
  meter: 142,
  peakHold: 146,
  inputLevel: 150,
  trim: 154,
  power: 158,
  beltpackFlags: 160,
  width: 161,
  balance: 163,
  mixVolume: 165,
  hfCorner: 169,
  hfGain: 171,
  preGain: 173,
  limiter: 175,
  scanCounter: 177,
  batteryType: 178,
  flagsD: 180,
  masterVolume: 181,
  // from here on, offsets assume the master-volume bytes are present
  lcdTimeout: 183,
  mixMode: 185,
  meterMode: 187,
  beltpackName: 189,
  flagsE: 219,
});

/** Bytes a page lacks on firmware without master volume: both volume bytes on an M2T, one spare byte on an M2T-X. */
const missingBytes = ({ masterVolume = true, x = false }) => (masterVolume ? 0 : x ? 1 : 2);

/** Page length for a layout; `x` is true for an M2T-X. */
export const pageBytes = ({ masterVolume = true, flagsE = true, x = false } = {}) => OFFSETS.flagsE - missingBytes({ masterVolume, x }) + (flagsE ? 1 : 0) + TAIL_BYTES;

/** Input meters arrive as s8 in half-dB steps, 40 at full scale: -80 = -60 dBFS, 0 = -20 dBFS, 40 = 0 dBFS. */
export const meterDb = (raw) => (raw - 40) / 2;
/** The bottom of the meter, and what a muted input shows. */
export const METER_FLOOR_DB = -60;

// ---------------------------------------------------------------------------
// Variants, firmware, bands
// ---------------------------------------------------------------------------

/** Dotted versions compared numerically, part by part. */
export function compareVersions(a, b) {
  const pa = String(a ?? '').split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b ?? '').split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** True when `firmware` is at least `min`; an unknown firmware counts as current. */
export const atLeast = (firmware, min) => !firmware || compareVersions(firmware, min) >= 0;

/** `M2T-X/E06` -> { x: true, region: 'E06' }. */
export function variantOf(id) {
  const m = /^M2T(-X)?(?:\/(E0[126]))?$/i.exec(String(id ?? '').trim());
  return { x: !!m?.[1], region: m?.[2]?.toUpperCase() ?? '' };
}

/** What a unit's model and firmware make readable on its page. */
export function featuresOf(id, firmware) {
  const { x } = variantOf(id);
  return {
    x,
    masterVolume: atLeast(firmware, '2.0.01'),
    keyPolicy: x || atLeast(firmware, '4.0.00'),
    compat: !x,
    compatBits: !x && atLeast(firmware, '4.0.00'),
    bandQuery: atLeast(firmware, x ? '3.2.05' : '2.2.10'),
  };
}

/** Tuning blocks: start and width, kHz. */
export const BLOCKS = Object.freeze({
  A1B1: { startKhz: 470_100, widthKhz: 144_300 },
  A2B1: { startKhz: 520_000, widthKhz: 94_400 },
  B1C1: { startKhz: 537_600, widthKhz: 153_600 },
});
export const STEP_KHZ = 25;

/** The block a unit tunes in: E06 units have A2B1 only; others A1B1 or B1C1 as `band ?` says. */
export function blockOf(id, band) {
  if (variantOf(id).region === 'E06') return 'A2B1';
  const b = String(band ?? '').trim().toUpperCase();
  return b === 'B1C1' ? 'B1C1' : 'A1B1';
}

/** Tuning limits, kHz, for a model id and its band. */
export function tuningOf(id, band) {
  const { region } = variantOf(id);
  const block = blockOf(id, band);
  const { startKhz, widthKhz } = BLOCKS[block];
  const end = startKhz + widthKhz - STEP_KHZ;
  let minKhz = startKhz;
  let maxKhz = end;
  if (region === '') maxKhz = Math.min(end, 607_975);
  if (region === 'E02') {
    minKhz = Math.max(startKhz, 470_150);
    maxKhz = end - 50;
  }
  return Object.freeze({ block, minKhz, maxKhz, stepKhz: STEP_KHZ });
}

// ---------------------------------------------------------------------------
// Value tables
// ---------------------------------------------------------------------------

/** Compatibility modes: wire code -> label. The page can carry 2 and 3, which have no label. */
export const COMPAT_MODES = Object.freeze([
  { code: 0, label: 'Duet' },
  { code: 1, label: 'DCHX' },
]);
export const compatLabel = (code) => (code == null ? '' : (COMPAT_MODES.find((m) => m.code === code)?.label ?? `Mode ${code}`));

/** RF power by index. */
export const POWER_LEVELS = Object.freeze(['10 mW', '25 mW', '50 mW']);
export const POWER_LEVELS_E06 = Object.freeze(['10 mW', '50 mW', '100 mW']);
export const powerLevelsOf = (id) => (variantOf(id).region === 'E06' ? POWER_LEVELS_E06 : POWER_LEVELS);

export const INPUT_LEVEL = Object.freeze(['-10 dBV', '+4 dBu']);
export const INPUT_TYPE = Object.freeze(['Analog', 'Dante']);
export const TRIM = Object.freeze({ min: -5, max: 5 });
export const PHASE = Object.freeze(['Normal', 'Inverted']);
export const KEY_POLICY = Object.freeze(['Volatile', 'Standard', 'Shared', 'Universal']);

/**
 * Beltpack settings: what the unit sends a channel's beltpack by IR ("Send all").
 * Each is written per channel, `name(ch)=value`; the mix volumes per side, `rxaudvol(ch,side)=value`.
 */
export const MIX_MODE = Object.freeze(['Stereo', 'Mono Ch 1', 'Mono Ch 2', 'Mono 1+2', 'Custom', 'Swap L/R']);
export const BATTERY_TYPE = Object.freeze(['Rechargeable', 'Lithium']);
export const METER_MODE = Object.freeze(['Pre-mix', 'Post-mix']);
export const HF_CORNER = Object.freeze(['5 kHz', '7 kHz']);
export const HF_GAIN = Object.freeze(['+0 dB', '+3 dB', '+6 dB', '+9 dB']);
export const BP_LCD_TIMEOUT = Object.freeze(['Always on', '30 seconds', '5 seconds']);
export const LED_MODE = Object.freeze(['On', 'Off', 'Always off']);
export const TAPER = Object.freeze(['Log', 'Linear']);
export const EARPIECE = Object.freeze(['Stereo', 'Mono']);
export const PERCENT = Object.freeze({ min: 0, max: 100 });
export const BALANCE = Object.freeze({ min: -100, max: 100 });
/** Pre-gain arrives in 3 dB steps, -2..+6 (to +4 before firmware 2.0.01). */
export const preGainDb = (raw) => raw * 3;
export const preGainLabel = (raw) => `${raw > 0 ? '+' : ''}${raw * 3} dB`;
export const preGainOptions = (firmware) => (atLeast(firmware, '2.0.01') ? [-2, -1, 0, 1, 2, 3, 4, 5, 6] : [-2, -1, 0, 1, 2, 3, 4]).map(preGainLabel);
export const preGainFromLabel = (label) => Math.round(Number.parseInt(String(label).replace(/[^-0-9]/g, ''), 10) / 3);
/** Limiter threshold: -1 = off, 0..6 = 0..-18 dBFS. Off exists from firmware 2.0.01. */
export const limiterLabel = (raw) => (raw < 0 ? 'Off' : `${raw === 0 ? '0' : -3 * raw} dBFS`);
export const limiterOptions = (firmware) => [...(atLeast(firmware, '2.0.01') ? [-1] : []), 0, 1, 2, 3, 4, 5, 6].map(limiterLabel);
export const limiterFromLabel = (label) => (label === 'Off' ? -1 : Math.round(-Number.parseInt(label, 10) / 3));

export const BELTPACK_COMMANDS = Object.freeze({
  name: 'rxname',
  useTxName: 'rxusetxname',
  panelLock: 'rxfplock',
  mixMode: 'rxmixmode',
  meterMode: 'rxmetmode',
  preGain: 'rxpregain',
  limiter: 'rxaflim',
  width: 'rxafwidth',
  balance: 'rxafbal',
  hfCorner: 'rxafbstfreq',
  hfGain: 'rxafbstgain',
  batteryType: 'rxbatttype',
  lcdTimeout: 'rxlcdbltime',
  volumeLock: 'rxvollock',
  masterVolume: 'rxvolmaster',
  taperLinear: 'rxvoltaper',
  ledMode: 'rxleddark',
  batteryAlert: 'rxbattalert',
  earpieceMono: 'rxeartype',
});
export const MIX_VOLUME_COMMAND = 'rxaudvol';

/** IR transfers with a beltpack, per channel: `rxir(ch)=n`. Send key is unit-wide. */
export const IR_ACTIONS = Object.freeze({ 'Send frequency': 0, 'Send all': 1, 'Get frequency': 2, 'Get all': 3, 'Send key': 'irsendkey' });

/** Front panel LCD brightness, `fplcdbl=n`. */
export const LCD_BRIGHTNESS = Object.freeze(['25%', '50%', '75%', '100%']);

/**
 * A scan a receiver sent the unit by IR. The page's scan counter changes when
 * one arrives (255 = none); the levels are read in pages of up to 500 points,
 * `scandata2(offset,count)` over the transmitter's block (`scandata` over A1B1
 * before firmware 2.2.13), one byte per 100 kHz point from 1 MHz below the
 * block. dBm = byte / 4 - 107.
 */
export const IR_SCAN_PAGE = 500;
export const irScanOf = (block, firmware) => {
  const b = atLeast(firmware, '2.2.13') ? BLOCKS[block] ?? BLOCKS.A1B1 : BLOCKS.A1B1;
  return { command: atLeast(firmware, '2.2.13') ? 'scandata2' : 'scandata', startKhz: b.startKhz - 1000, stepKhz: 100, points: (b.widthKhz + 2000) / 100 };
};
export const scanLevelDbm = (byte) => byte / 4 - 107;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Parse one page. `poll` is the poll that was sent; the layout is fixed by the
 * firmware (master-volume bytes) and the page length (flags E). Options:
 * `{ id, firmware }`, the unit's `id ?` and `version ?` replies.
 * Returns `{ channels, beltpacks, frame }`. A page shorter than its layout throws.
 */
export function parsePage(poll, hex, { id = 'M2T', firmware = '' } = {}) {
  const f = featuresOf(id, firmware);
  const r = new HexReader(hex);
  const shortLen = pageBytes({ masterVolume: f.masterVolume, flagsE: false, x: f.x });
  if (r.length < shortLen) throw new RangeError(`page too short: ${r.length} bytes, the ${poll} layout has ${shortLen}`);
  const hasFlagsE = r.length >= shortLen + 1;

  const description = r.str(DESC_BYTES);
  r.skip(10);
  const freq = [r.s32le(), r.s32le()];
  const names = [r.str(NAME_BYTES), r.str(NAME_BYTES)];
  const inputNames = [r.str(NAME_BYTES), r.str(NAME_BYTES), r.str(NAME_BYTES), r.str(NAME_BYTES)];
  const a = r.u8();
  const b = r.u8();
  const c = r.u8();
  const keyByte = r.u8();
  const meters = [r.s8(), r.s8(), r.s8(), r.s8()];
  const peaks = [r.s8(), r.s8(), r.s8(), r.s8()];
  const levels = [r.u8(), r.u8(), r.u8(), r.u8()];
  const trims = [r.s8(), r.s8(), r.s8(), r.s8()];
  const power = [r.u8(), r.u8()];
  const bf = r.u8();
  const width = [r.u8(), r.u8()];
  const balance = [r.s8(), r.s8()];
  const mixVolume = [r.s8(), r.s8(), r.s8(), r.s8()];
  const hfCorner = [r.u8(), r.u8()];
  const hfGain = [r.s8(), r.s8()];
  const preGain = [r.s8(), r.s8()];
  const limiter = [r.s8(), r.s8()];
  const scanCounter = r.u8();
  const batteryType = [r.u8(), r.u8()];
  const d = r.u8();
  let masterVolume = [null, null];
  if (f.x) r.skip(f.masterVolume ? 2 : 1);
  else if (f.masterVolume) masterVolume = [r.u8(), r.u8()];
  const lcdTimeout = [r.u8(), r.u8()];
  const mixMode = [r.u8(), r.u8()];
  const meterMode = [r.u8(), r.u8()];
  const beltpackNames = [r.str(NAME_BYTES), r.str(NAME_BYTES)];
  const e = hasFlagsE ? r.u8() : null;
  const backlight = r.u8();
  r.skip(2);
  const gateway = r.dotted(4);
  const netmask = r.dotted(4);
  const mac = r.hexBytes(6);
  const tcpPort = r.u16le();
  r.skip(4);
  const ip = r.dotted(4);

  const bit = (byte, n) => !!((byte >> n) & 1);
  // per input k (0..3 = A1 A2 B1 B2): mute, type, clip and phase bits
  const muteBits = [bit(a, 1), bit(a, 2), bit(b, 0), bit(b, 1)];
  const typeBits = [bit(a, 3), bit(a, 4), bit(b, 2), bit(b, 3)];
  const clipBits = [bit(a, 5), bit(a, 6), bit(b, 4), bit(b, 5)];
  const phaseBits = [bit(c, 0), bit(c, 1), bit(c, 2), bit(c, 3)];
  const rfBits = [bit(a, 0), bit(a, 7)];
  const pllBits = [bit(c, 4), bit(c, 5)];

  const channels = [0, 1].map((ch) => ({
    frequencyKhz: freq[ch],
    name: names[ch],
    rfOn: rfBits[ch],
    pllLock: pllBits[ch],
    powerIndex: power[ch],
    compat: f.compat ? (f.compatBits ? (d >> (4 + 2 * ch)) & 3 : 0) : null,
    inputs: [0, 1].map((i) => {
      const k = ch * 2 + i;
      return {
        name: inputNames[k],
        mute: muteBits[k],
        type: typeBits[k] ? 1 : 0,
        clip: clipBits[k],
        phaseInverted: phaseBits[k],
        meterDb: meterDb(meters[k]),
        peakHoldDb: meterDb(peaks[k]),
        level: levels[k],
        trim: trims[k],
      };
    }),
  }));

  const beltpacks = [0, 1].map((ch) => ({
    name: beltpackNames[ch],
    panelLock: bit(bf, ch),
    useTxName: bit(bf, 2 + ch),
    earpieceMono: f.x ? null : bit(bf, 6 + ch),
    width: width[ch],
    balance: balance[ch],
    mixVolume: [mixVolume[ch * 2], mixVolume[ch * 2 + 1]],
    hfCorner: hfCorner[ch],
    hfGain: hfGain[ch],
    preGain: preGain[ch],
    limiter: limiter[ch],
    batteryType: batteryType[ch],
    volumeLock: f.x ? null : bit(d, ch),
    taperLinear: f.x ? null : bit(d, 2 + ch),
    masterVolume: f.x ? null : masterVolume[ch],
    lcdTimeout: lcdTimeout[ch],
    mixMode: mixMode[ch],
    meterMode: meterMode[ch],
    batteryAlert: e == null ? null : bit(e, ch),
    ledMode: e == null ? (f.x ? null : bit(bf, 4 + ch) ? 1 : 0) : (e >> (2 + 2 * ch)) & 3,
  }));

  const frame = {
    description,
    panelLock: bit(b, 6),
    dhcp: bit(b, 7),
    rxHasKey: f.keyPolicy ? bit(c, 6) : null,
    keyPolicy: f.keyPolicy ? keyByte : null,
    scanCounter,
    backlight,
    gateway,
    netmask,
    mac,
    tcpPort,
    ip,
    layout: { masterVolume: f.masterVolume, flagsE: hasFlagsE },
  };

  return { channels, beltpacks, frame };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Per channel, `name(ch)=value`. */
export const CHANNEL_COMMANDS = Object.freeze({
  name: 'txrfname',
  compat: 'txcompat',
  rfOn: 'txrfenable',
  powerIndex: 'txrfpwr',
  frequencyKhz: 'txrffreq',
});

/** Per input, `name(ch,in)=value`; all four at once as `name(*,*)={A1,A2,B1,B2}`. Names are `txafname(ch, in)="text"`. */
export const INPUT_COMMANDS = Object.freeze({
  name: 'txafname',
  mute: 'txafmute',
  phaseInverted: 'txafphase',
  level: 'txafinlevel',
  trim: 'txaftrim',
  type: 'txaftype',
});

export const FRAME_COMMANDS = Object.freeze({
  description: 'desc',
  panelLock: 'fplock',
  lcdBrightness: 'fplcdbl',
  keyPolicy: 'kpolicy',
});

export const POLLS = Object.freeze({ poll2: 'poll2', poll: 'poll' });
