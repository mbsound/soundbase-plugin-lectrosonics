// OctoPack2: an eight-channel frame of four slot receiver modules, two
// receivers each, controlled over TCP. A module is an SRc (wideband, tuned
// across a lettered band such as "A1") or an SRb (block-tuned, a numbered
// 25.6 MHz block such as "19"); which one is told apart by its band string.
// Channel n (1..8) is module ceil(n/2), sub-channel 1 or 2.
//
// Every poll page starts with the same fast block (8 x 10 bytes per channel,
// then 4 x 2 bytes of per-module user-group change counters, 88 bytes),
// followed by the block for the poll that was asked for:
//
//   pollrx      receiver settings      48 bytes per channel
//   polltx      transmitter settings   12 bytes per channel
//   pollfd      the frame              75 bytes
//   pollug(m)   user groups U, V of module m: for each, a count byte, then
//               that many 2-byte group channel indexes (variable length)
//
// All multi-byte fields are little-endian.
//
// The tuned frequency travels as a 25 kHz step index from the start of the
// module's band or block, so it can only be read or written knowing that band.
//
// Settings are written in three index forms: `name(m,s)=v` for one channel
// (module m, sub-channel s) or `name(*,*)={8 values}`; `name(m)=v` for one
// module or `name(*)={4 values}`; and the flat channel `name(n)` for names.

import { HexReader } from '../lecnet/hex.js';

export const MODEL = 'OctoPack2';
export const IDS = Object.freeze(['OCTOPACK2']);
export const CHANNELS = 8;
export const MODULES = 4;

export const FAST_CH_BYTES = 10;
export const FAST_BYTES = FAST_CH_BYTES * CHANNELS + 2 * MODULES; // 88
export const RX_BYTES = 48;
export const TX_BYTES = 12;
export const FD_BYTES = 75;
export const NAME_BYTES = 17; // 16 characters and a terminator
export const NAME_MAX = 16;
export const RXID_BYTES = 9;
export const BLOCK_BYTES = 4;
export const DESC_BYTES = 33; // 32 characters and a terminator
export const DESC_MAX = 32;
export const VERSION_BYTES = 9;
/** User groups U and V each hold at most this many entries on the unit's panel. */
export const UG_MAX_ENTRIES = 16;

/** Module and sub-channel (1-based) for a channel 1..8. */
export const moduleOf = (ch) => Math.ceil(ch / 2);
export const subOf = (ch) => ((ch - 1) % 2) + 1;

// ---------------------------------------------------------------------------
// Bands and blocks
// ---------------------------------------------------------------------------

/** SRc wideband bands: start and width, kHz, and the first pilot block they cover. */
export const WIDE_BANDS = Object.freeze({
  A1: { startKhz: 470_100, widthKhz: 67_500, firstPilot: 470 },
  B1: { startKhz: 537_600, widthKhz: 76_800, firstPilot: 21 },
  C1: { startKhz: 614_400, widthKhz: 76_800, firstPilot: 24 },
  D1: { startKhz: 691_200, widthKhz: 76_800, firstPilot: 27 },
  E1: { startKhz: 768_000, widthKhz: 76_800, firstPilot: 30 },
  F1: { startKhz: 844_800, widthKhz: 76_800, firstPilot: 33 },
  A2: { startKhz: 520_000, widthKhz: 17_600, firstPilot: 20 },
  B2: { startKhz: 563_200, widthKhz: 76_800, firstPilot: 22 },
  C2: { startKhz: 640_000, widthKhz: 76_800, firstPilot: 25 },
  A1B1: { startKhz: 470_100, widthKhz: 144_300, firstPilot: 470 },
  A2B1: { startKhz: 520_000, widthKhz: 94_400, firstPilot: 20 },
  B1C1: { startKhz: 537_600, widthKhz: 153_600, firstPilot: 21 },
});

/** An SRb block is 25.6 MHz wide. */
export const NARROW_WIDTH_KHZ = 25_600;
/** Named blocks that are not on the numbered 25.6 MHz raster: start and width, kHz. */
export const SPECIAL_BLOCKS = Object.freeze({
  470: { startKhz: 470_100, widthKhz: NARROW_WIDTH_KHZ },
  606: { startKhz: 606_000, widthKhz: NARROW_WIDTH_KHZ },
  941: { startKhz: 941_525, widthKhz: 18_325 },
  944: { startKhz: 944_100, widthKhz: 7_825 },
  961: { startKhz: 961_100, widthKhz: 53_800 },
});
/** Group channel indexes per 25.6 MHz block. */
export const STEPS_PER_BLOCK = NARROW_WIDTH_KHZ / 25;

export const MODULE_TYPES = Object.freeze({ SRC: 'SRc', SRB: 'SRb' });

/** True for the lettered wideband bands of an SRc module. */
export const isWide = (block) => Object.hasOwn(WIDE_BANDS, block);

/**
 * The tuning span of a band or block string, or null for an empty slot or a
 * string this driver does not know. `{ startKhz, widthKhz, wide }`.
 */
export function blockRange(block) {
  const b = String(block ?? '').trim();
  if (!b) return null;
  if (isWide(b)) return { startKhz: WIDE_BANDS[b].startKhz, widthKhz: WIDE_BANDS[b].widthKhz, wide: true };
  if (Object.hasOwn(SPECIAL_BLOCKS, b)) return { ...SPECIAL_BLOCKS[b], wide: false };
  if (/^\d+$/.test(b)) {
    const n = Number(b);
    if (n >= 19 && n <= 35) return { startKhz: (n - 19) * NARROW_WIDTH_KHZ + 486_400, widthKhz: NARROW_WIDTH_KHZ, wide: false };
  }
  return null;
}

/** 'SRc', 'SRb', or '' for an empty slot. */
export const moduleType = (block) => (!String(block ?? '').trim() ? '' : isWide(String(block).trim()) ? MODULE_TYPES.SRC : MODULE_TYPES.SRB);

/** Highest step index the band allows. */
export const maxIndex = (range) => range.widthKhz / 25 - 1;

/** rxchan step index -> kHz, clamped into the band as the unit's own panel does. Null without a band. */
export function indexToKhz(index, block) {
  const r = blockRange(block);
  if (!r) return null;
  return Math.max(0, Math.min(index, maxIndex(r))) * 25 + r.startKhz;
}

/** kHz -> rxchan step index. Null without a band or outside it. */
export function khzToIndex(khz, block) {
  const r = blockRange(block);
  if (!r) return null;
  const idx = (khz - r.startKhz) / 25;
  if (!Number.isInteger(idx) || idx < 0 || idx > maxIndex(r)) return null;
  return idx;
}

/**
 * The tuning step a channel is held to, kHz: SRb modules tune in 25 kHz steps
 * only in Fine Tune group mode, SRc modules only when their transmitter step is
 * 25 kHz; 100 kHz otherwise.
 */
export function tuningStepKhz(block, groupTuning, txStepKhz) {
  if (moduleType(block) === MODULE_TYPES.SRB) return groupTuning === 1 ? 25 : 100;
  return txStepKhz === 25 ? 25 : 100;
}

/**
 * The span an SRc channel may be tuned over, `{ startKhz, endKhz }` (end
 * exclusive). It is the module's band, unless the transmitter is on another
 * block: then the receiver stays inside that block, and for block 606 inside
 * the part of it the band covers (B1 ends at 614.400 MHz, C1 starts there).
 * An SRb module is tuned over its own block whatever the transmitter reports.
 */
export function tuningSpan(block, txBlock) {
  const r = blockRange(block);
  if (!r) return null;
  const whole = { startKhz: r.startKhz, endKhz: r.startKhz + r.widthKhz };
  const b = String(block).trim();
  const t = String(txBlock ?? '').trim();
  if (!r.wide || !t || t === b) return whole;
  const tr = blockRange(t);
  if (!tr) return whole;
  const span = { startKhz: tr.startKhz, endKhz: tr.startKhz + tr.widthKhz };
  if (t === '606') {
    if (b === 'B1') span.endKhz = WIDE_BANDS.C1.startKhz;
    else if (b === 'C1') span.startKhz = WIDE_BANDS.C1.startKhz;
  }
  // never outside what the band's step index can address
  span.startKhz = Math.max(span.startKhz, whole.startKhz);
  span.endKhz = Math.min(span.endKhz, whole.endKhz);
  return span.endKhz > span.startKhz ? span : whole;
}

/**
 * The tuning window for a channel's block and step: `{ minKhz, maxKhz, stepKhz }`,
 * or null. `txBlock` is the block the channel's transmitter is on, when known.
 */
export function tuningWindow(block, stepKhz = 25, txBlock = undefined) {
  const span = tuningSpan(block, txBlock);
  if (!span) return null;
  const minKhz = Math.ceil(span.startKhz / stepKhz) * stepKhz;
  const maxKhz = Math.floor((span.endKhz - 25) / stepKhz) * stepKhz;
  return { minKhz, maxKhz, stepKhz };
}

/** Every band's limits together, for the frequency property's range. */
export const TUNING_LIMITS = Object.freeze({ minKhz: 470_100, maxKhz: 961_100 + 53_800 - 25 });

/** Pilot blocks a frequency falls in (kHz): "470", the numbered block, and "606". */
export function pilotBlocksFor(khz) {
  const out = [];
  if (khz >= 470_100 && khz < 495_700) out.push(470);
  if (khz >= 486_400) out.push(Math.floor((khz - 486_400) / NARROW_WIDTH_KHZ) + 19);
  if (khz >= 606_000 && khz < 631_600) out.push(606);
  return out;
}

/**
 * The pilot block an SRc receiver needs at `khz`: the only candidate, or the
 * current one when it is still a candidate, else the first.
 */
export function pilotBlockFor(khz, current) {
  const list = pilotBlocksFor(khz);
  if (list.length === 0) return current;
  if (list.length === 1) return list[0];
  return list.includes(current) ? current : list[0];
}

/**
 * The pilot block a channel must carry after tuning to `khz`: an SRb block is
 * its own pilot block; an SRc whose transmitter block differs from its band
 * (block 606) uses the transmitter's block; otherwise it follows the frequency.
 */
export function requiredPilotBlock(rx, tx, khz) {
  if (moduleType(rx.block) === MODULE_TYPES.SRB) return Number(rx.block);
  if (tx?.block && tx.block !== rx.block && /^\d+$/.test(tx.block)) return Number(tx.block);
  // with the transmitter on the band, pilot block 606 does not apply
  const list = pilotBlocksFor(khz).filter((b) => b !== 606);
  if (list.length === 0) return rx.pilotBlock;
  return list.includes(rx.pilotBlock) ? rx.pilotBlock : list[0];
}

/** A user-group channel index -> kHz for a module's band (A1 counts its "470" block first). */
export function groupIndexToKhz(index, block) {
  const b = String(block ?? '').trim();
  const r = blockRange(b);
  if (!r) return null;
  if ((b === 'A1' || b === 'A1B1') && index >= STEPS_PER_BLOCK) return 486_400 + (index - STEPS_PER_BLOCK) * 25;
  return r.startKhz + index * 25;
}

/**
 * kHz -> a user-group channel index for a module's band, or null outside it.
 * On A1 a frequency below 495.700 MHz is counted in block 470, above it in
 * the numbered blocks.
 */
export function groupKhzToIndex(khz, block) {
  const b = String(block ?? '').trim();
  const r = blockRange(b);
  if (!r || !Number.isInteger(khz) || khz % 25 !== 0) return null;
  if ((b === 'A1' || b === 'A1B1') && khz >= 495_700) {
    const idx = STEPS_PER_BLOCK + (khz - 486_400) / 25;
    return khz < r.startKhz + r.widthKhz ? idx : null;
  }
  if (khz < r.startKhz || khz >= r.startKhz + r.widthKhz) return null;
  const idx = (khz - r.startKhz) / 25;
  return (b === 'A1' || b === 'A1B1') && idx >= STEPS_PER_BLOCK ? null : idx;
}

/** A user group as the unit takes it after `$`: a count byte, then each index as two bytes, low first. */
export function groupWire(indexes) {
  const hex = (n) => (n & 0xff).toString(16).padStart(2, '0').toUpperCase();
  return hex(indexes.length) + indexes.map((i) => hex(i) + hex(i >> 8)).join('');
}

// ---------------------------------------------------------------------------
// Value tables
// ---------------------------------------------------------------------------

/** Compatibility modes, wire code -> label, per module type. Code 8 is talkback on an SRb. */
export const SRC_COMPAT = Object.freeze([
  { code: 1, label: '100 Series' },
  { code: 2, label: '200 Series' },
  { code: 3, label: 'Mode 3' },
  { code: 4, label: 'Digital Hybrid' },
  { code: 5, label: 'IFB Series' },
  { code: 6, label: 'Mode 6' },
  { code: 7, label: 'Mode 7' },
  { code: 8, label: '300 Series' },
  { code: 9, label: 'European Hybrid' },
  { code: 10, label: 'Mode E' },
]);
export const SRB_COMPAT = Object.freeze([
  { code: 1, label: '100 Series' },
  { code: 2, label: '200 Series' },
  { code: 3, label: 'Mode 3' },
  { code: 4, label: 'Digital Hybrid' },
  { code: 5, label: 'IFB Series' },
  { code: 6, label: 'Mode 6' },
  { code: 7, label: 'Mode 7' },
  { code: 8, label: 'Talkback' },
]);
export const SRB_TALKBACK = 8;
/** Every label either module type offers, in order. */
export const COMPAT_LABELS = Object.freeze([...SRC_COMPAT.map((m) => m.label), 'Talkback']);

export const compatModesFor = (block) => (moduleType(block) === MODULE_TYPES.SRB ? SRB_COMPAT : SRC_COMPAT);
export const compatLabel = (code, block) => compatModesFor(block).find((m) => m.code === code)?.label ?? (code ? `Mode ${code}` : '');

/**
 * The wire code for a mode label on a given channel, or null when that
 * channel's module does not offer it. SRb talkback is offered on the first
 * sub-channel of a module only.
 */
export function compatCodeFor(label, block, ch) {
  const mode = compatModesFor(block).find((m) => m.label === label);
  if (!mode) return null;
  if (moduleType(block) === MODULE_TYPES.SRB && mode.code === SRB_TALKBACK && subOf(ch) !== 1) return null;
  return mode.code;
}

export const SMART_NR = Object.freeze(['Off', 'Normal', 'Full']);
export const SRC_GROUP_TUNING = Object.freeze(['Normal', 'A', 'B', 'C', 'D', 'U', 'V']);
export const SRB_GROUP_TUNING = Object.freeze(['Normal', 'Fine Tune', 'A', 'B', 'C', 'D', 'U', 'V']);
export const groupTuningLabel = (code, block) => {
  const list = moduleType(block) === MODULE_TYPES.SRB ? SRB_GROUP_TUNING : SRC_GROUP_TUNING;
  return list[code] ?? String(code);
};
/** The group-tuning list for a module: SRb modules also offer Fine Tune. */
export const groupTuningList = (block) => (moduleType(block) === MODULE_TYPES.SRB ? SRB_GROUP_TUNING : SRC_GROUP_TUNING);

/**
 * Factory groups A-D: eight channels per 25.6 MHz block, as 100 kHz steps from
 * the block's start. Blocks 470 and 19-29 have them; other blocks have none.
 */
export const STANDARD_GROUP_OFFSETS = Object.freeze([
  [5, 11, 20, 26, 39, 48, 53, 61],
  [125, 147, 154, 167, 185, 194, 220, 243],
  [69, 75, 84, 90, 100, 112, 117, 123],
  [179, 189, 194, 211, 218, 224, 231, 249],
]);
const STANDARD_GROUP_BLOCKS = new Set(['470', ...Array.from({ length: 11 }, (_, i) => String(19 + i))]);
export const STANDARD_GROUPS = Object.freeze(['A', 'B', 'C', 'D']);

/** The 25.6 MHz blocks a module's band is made of, in order. */
const WIDE_TO_NARROW = Object.freeze({
  A1: ['470', '19', '20'],
  B1: ['21', '22', '23'],
  C1: ['24', '25', '26'],
  D1: ['27', '28', '29'],
  E1: ['30', '31', '32'],
  F1: ['33', '34', '35'],
  B2: ['22', '23', '24'],
  C2: ['25', '26', '27'],
  A1B1: ['470', '19', '20', '21', '22', '23'],
});
export const narrowBlocksOf = (block) => {
  const b = String(block ?? '').trim();
  return WIDE_TO_NARROW[b] ?? (isWide(b) ? [] : b ? [b] : []);
};

/** Factory group `letter` (A-D) of a module's band, as group channel indexes. */
export function standardGroupIndexes(block, letter) {
  const g = STANDARD_GROUPS.indexOf(letter);
  if (g < 0) return [];
  const out = [];
  narrowBlocksOf(block).forEach((nb, n) => {
    if (!STANDARD_GROUP_BLOCKS.has(nb)) return;
    for (const off of STANDARD_GROUP_OFFSETS[g]) out.push(n * STEPS_PER_BLOCK + (off * 100) / 25);
  });
  return out;
}

/**
 * The frequencies, kHz, of group `letter` for a module on `block`: factory
 * groups A-D from the table, user groups U and V from the unit (`userGroups`
 * holds the module's { U, V } index lists).
 */
export function groupFrequencies(block, letter, userGroups) {
  const indexes = STANDARD_GROUPS.includes(letter) ? standardGroupIndexes(block, letter) : (userGroups?.[letter] ?? []);
  return indexes.map((i) => groupIndexToKhz(i, block)).filter((k) => k != null);
}

export const DIVERSITY_MODES = Object.freeze(['Switched', 'Ratio']);
export const MIX_MODES = Object.freeze(['Direct', 'Mix to 1', 'Mix to 2', 'Mix Both']);
export const BACKLIGHT = Object.freeze(['On', '30 Sec', '5 Min', 'Off']);
export const BATTERY_TYPES = Object.freeze(['9V Alkaline', '9V Lithium', '9V Timer', 'AA Alkaline', 'AA Lithium', 'AA Timer']);
/** Battery types whose state is an elapsed timer rather than a voltage. */
export const isTimerBattery = (type) => type === 2 || type === 5;

/** Receiver audio output level, dBu. */
export const AUDIO_LEVEL = Object.freeze({ min: -50, max: 5 });

/** Mix trim, dB: the unit holds the cut as 0..20; it is shown as -20..0. */
export const MIX_TRIM = Object.freeze({ min: -20, max: 0 });
/** Transmitter battery alert time, minutes (9:59 at most). */
export const BATTERY_ALERT_MAX_MIN = 599;
/** Transmitter step size: wire value 1 = 25 kHz, 0 = 100 kHz. */
export const TX_STEPS = Object.freeze(['25 kHz', '100 kHz']);
export const txStepWire = (khz) => (khz === 25 ? 1 : 0);
/** SRc bands whose transmitter may be moved to block 606. */
export const BLOCK606_BANDS = Object.freeze(['B1', 'C1', 'B2']);
export const offersBlock606 = (block) => BLOCK606_BANDS.includes(String(block ?? '').trim());

// ---------------------------------------------------------------------------
// Meter scaling
// ---------------------------------------------------------------------------

/** RSSI arrives as 0..255 full scale. */
export const RSSI_FULL_SCALE = 255;
export const rssiPercent = (raw) => Math.floor((Math.max(0, Math.min(RSSI_FULL_SCALE, raw)) * 100) / RSSI_FULL_SCALE);
/** RSSI in quarter-dB steps above -107 dBm (the scale the scan data uses): 0..255 = -107..-43.25 dBm. */
export const RSSI_DBM = Object.freeze({ floor: -107, ceiling: -107 + RSSI_FULL_SCALE / 4 });
export const rssiToDbm = (raw) => Math.max(0, Math.min(RSSI_FULL_SCALE, raw)) / 4 - 107;

/** Audio full-scale reference: raw values above it are in the clip zone. */
export const AUDIO_REF = 18_426;
export const AUDIO_CLIP = 26_634;
export const AUDIO_FLOOR_DB = -40;
/** Raw audio -> dB: -40 floor, 0 at the reference, +1 then +5 in the clip zone. */
export function audioDb(raw) {
  if (raw > AUDIO_CLIP) return 5;
  if (raw > AUDIO_REF) return 1;
  if (raw <= 0) return AUDIO_FLOOR_DB;
  return Math.max(AUDIO_FLOOR_DB, Math.round(20 * Math.log10(raw / AUDIO_REF)));
}

/** The battery voltage byte is in 10 mV units. */
export const batteryVolts = (byte) => (byte * 10) / 1000;

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

/**
 * A module scans its own band in 100 kHz steps with 1 MHz either side; its
 * scan holds (width + 2 MHz) / 100 kHz levels, the first 1 MHz below the
 * band's start. Levels use the RSSI scale.
 */
export const SCAN_STEP_KHZ = 100;
export const SCAN_MARGIN_KHZ = 1000;
export function moduleScan(block) {
  const r = blockRange(block);
  if (!r) return null;
  return { startKhz: r.startKhz - SCAN_MARGIN_KHZ, stepKhz: SCAN_STEP_KHZ, points: Math.floor((r.widthKhz + 2 * SCAN_MARGIN_KHZ) / SCAN_STEP_KHZ) };
}
/** The span shown when no unit is known: every band's range. */
export const SCAN_DEFAULT = Object.freeze({
  startKhz: WIDE_BANDS.A1.startKhz - SCAN_MARGIN_KHZ,
  stepKhz: SCAN_STEP_KHZ,
  points: (WIDE_BANDS.F1.startKhz + WIDE_BANDS.F1.widthKhz + SCAN_MARGIN_KHZ - (WIDE_BANDS.A1.startKhz - SCAN_MARGIN_KHZ)) / SCAN_STEP_KHZ,
});

/**
 * The span covering every given module scan, on one 100 kHz grid:
 * `{ startKhz, stepKhz, points }`, or null for none.
 */
export function scanUnion(scans) {
  const list = scans.filter(Boolean);
  if (!list.length) return null;
  const startKhz = Math.min(...list.map((g) => g.startKhz));
  const endKhz = Math.max(...list.map((g) => g.startKhz + (g.points - 1) * g.stepKhz));
  return { startKhz, stepKhz: SCAN_STEP_KHZ, points: Math.round((endKhz - startKhz) / SCAN_STEP_KHZ) + 1 };
}

// ---------------------------------------------------------------------------
// Polls
// ---------------------------------------------------------------------------

export const POLLS = Object.freeze({ rx: 'pollrx', tx: 'polltx', fd: 'pollfd' });
export const ugPoll = (m) => `pollug(${m})`;
/** Scan data of a module, asked for by its first channel (1..8). */
export const sdPoll = (ch) => `pollsd(${ch})`;

/** The base name of a poll, without its index: 'pollug(2)' -> 'pollug'. */
export const pollBase = (poll) => String(poll).replace(/\(.*$/, '');

/** Bytes after the fast block, per poll (pollug is variable; this is its minimum). */
export const BODY_BYTES = Object.freeze({
  pollrx: RX_BYTES * CHANNELS,
  polltx: TX_BYTES * CHANNELS,
  pollfd: FD_BYTES,
  pollug: 2,
  pollsd: 2,
});

export const pageBytes = (poll) => FAST_BYTES + BODY_BYTES[pollBase(poll)];
/** The exact length of a pollug page with `u` and `v` entries. */
export const ugPageBytes = (u, v) => FAST_BYTES + 2 + 2 * (u + v);

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseFast(r) {
  const channels = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const f = r.u16le();
    const rssi = r.s16le();
    const audio = r.s16le();
    const timer = r.s16le();
    const volts = r.u8();
    const pct = r.u8();
    r.pos = start + FAST_CH_BYTES;
    const warn = (f >> 11) & 7;
    channels.push({
      diversity: (f & 1) + 1,
      pllLock: !!(f & 0x0002),
      link: !!(f & 0x0004),
      pilotTone: !!(f & 0x0010),
      pilotBypass: !!(f & 0x0020),
      phaseInverted: !!(f & 0x0040),
      present: !!(f & 0x0080),
      powered: !!(f & 0x0100),
      scanning: !!(f & 0x0200),
      detecting: !!(f & 0x0400),
      battLow: !!(warn & 1),
      battCritical: !!(warn & 2),
      battWorst: !!(warn & 4),
      talkbackActive: !!(f & 0x8000),
      rssiRaw: rssi,
      rssiPercent: rssiPercent(rssi),
      rfDbm: rssiToDbm(rssi),
      audioRaw: audio,
      audioDb: audioDb(audio),
      audioClip: audio > AUDIO_REF,
      batteryTimerMin: timer,
      batteryVolts: batteryVolts(volts),
      batteryPercent: pct,
    });
  }
  const groupCounters = [];
  for (let m = 0; m < MODULES; m++) groupCounters.push(r.s16le());
  return { channels, groupCounters };
}

function parseRx(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const batteryAlertMin = r.s16le();
    const audioLevel = r.s8();
    const div = r.u8();
    const smartNr = r.u8();
    const groupTuning = r.u8();
    const name = r.str(NAME_BYTES);
    const moduleId = r.str(RXID_BYTES);
    const block = r.str(BLOCK_BYTES).trim();
    const compat = r.u8();
    const f2 = r.u8();
    const chanIndex = r.s16le();
    const chanStored = r.s16le();
    const pilotBlock = r.s16le();
    const pilotBlockStored = r.s16le();
    const mixMode = r.u8();
    const mixTrim = r.u8();
    r.pos = start + RX_BYTES;
    out.push({
      batteryAlertMin,
      audioLevel,
      // the module's diversity mode is carried on its first channel only
      diversityMode: i % 2 === 0 ? div : null,
      smartNr,
      groupTuning,
      name,
      moduleId,
      block,
      compat,
      panelLock: !!(f2 & 0x01),
      backlight: (f2 >> 1) & 3,
      talkbackAvailable: !!(f2 & 0x40),
      talkbackEnable: i % 2 === 0 && !!(f2 & 0x80),
      chanIndex,
      chanStored,
      frequencyKhz: indexToKhz(chanIndex, block),
      frequencyStoredKhz: indexToKhz(chanStored, block),
      pilotBlock,
      pilotBlockStored,
      mixMode,
      mixTrim,
    });
  }
  return out;
}

function parseTx(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const f = r.u8();
    r.skip(1);
    const batteryType = r.u8();
    const block = r.str(BLOCK_BYTES).trim();
    r.pos = start + TX_BYTES;
    out.push({ stepKhz: f & 0x08 ? 25 : 100, batteryType, block });
  }
  return out;
}

function parseFd(r) {
  const f = r.u8();
  r.skip(1);
  const fd = { dhcp: !!(f & 0x02), description: r.str(DESC_BYTES) };
  r.skip(1);
  fd.ip = r.dotted(4);
  fd.netmask = r.dotted(4);
  fd.gateway = r.dotted(4);
  fd.tcpPort = r.u16le();
  fd.mac = r.hexBytes(6);
  fd.firmware = r.str(VERSION_BYTES);
  fd.hardware = r.str(VERSION_BYTES);
  r.skip(1);
  return fd;
}

function parseUg(r) {
  const groups = {};
  for (const id of ['U', 'V']) {
    const count = r.u8();
    const entries = [];
    for (let k = 0; k < count; k++) entries.push(r.u16le());
    groups[id] = entries;
  }
  return groups;
}

/** Scan data: where the samples start in the module's scan (2 bytes, high byte first), then one level byte per 100 kHz. */
function parseSd(r) {
  const raw = r.u16be();
  const start = raw >= 0x8000 ? raw - 0x10000 : raw;
  const levels = [];
  while (r.remaining > 0) levels.push(r.u8());
  return { start, levels };
}

const BODY_PARSERS = { pollrx: parseRx, polltx: parseTx, pollfd: parseFd, pollug: parseUg, pollsd: parseSd };

/**
 * Parse one page. Returns `{ fast, groupCounters, body }`; `body` is null when
 * the page has the fast block only. A page shorter than its layout throws.
 * For `pollug(m)` the body is `{ module: m, U: [index...], V: [index...] }`.
 */
export function parsePage(poll, hex) {
  const r = new HexReader(hex);
  const { channels: fast, groupCounters } = parseFast(r);
  const base = pollBase(poll);
  const parser = BODY_PARSERS[base];
  if (!parser || r.remaining === 0) return { fast, groupCounters, body: null };
  const body = parser(r);
  if (base === 'pollug') body.module = Number(/\((\d+)\)/.exec(poll)?.[1]) || null;
  if (base === 'pollsd') body.channel = Number(/\((\d+)\)/.exec(poll)?.[1]) || null;
  return { fast, groupCounters, body };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Channel settings, `name(m,s)=v` or `name(*,*)={8 values}`. */
export const CHANNEL_COMMANDS = Object.freeze({
  frequency: 'rxchan',
  compat: 'rxcompat',
  phase: 'rxphase',
  smartNr: 'rxsmartnr',
  pilotBypass: 'rxsqbp',
  audioLevel: 'rxalevel',
  groupTuning: 'rxgrptun',
  mixTrim: 'rxmixtrim',
  txStep: 'txstepsize',
  batteryType: 'txbtype',
  batteryAlert: 'txbtime',
  sendToTx: 'txsendset',
});

/** Per-channel settings the unit takes as the whole eight-value vector. */
export const VECTOR_COMMANDS = Object.freeze(['compat', 'phase', 'smartNr', 'pilotBypass', 'audioLevel', 'groupTuning', 'mixTrim', 'txStep', 'batteryType', 'batteryAlert']);

/** Module settings, `name(m)=v` or `name(*)={4 values}`. */
export const MODULE_COMMANDS = Object.freeze({
  powered: 'rxpwr',
  mixMode: 'rxmixmode',
  panelLock: 'rxlocked',
  backlight: 'rxbl',
  diversity: 'rxdivmode',
  talkback: 'rxtben',
  block606: 'txblock606',
  scan: 'rxscan',
  scanInit: 'rxscaninit',
  userGroup: 'usrgrpfreq',
});

/** Module settings the unit takes as the whole four-value vector, `name(*)={a,b,c,d}`. */
export const MODULE_VECTOR_COMMANDS = Object.freeze(['diversity', 'talkback', 'block606']);
/** Module settings written to one module, `name(m)=v`. */
export const MODULE_SINGLE_COMMANDS = Object.freeze(['powered', 'mixMode', 'panelLock', 'backlight']);

/** Flat-channel and frame commands. */
export const FLAT_COMMANDS = Object.freeze({ name: 'rxname', pilotBlock: 'rxpilotblk', description: 'desc', moduleFirmware: 'rxauxver', ready: 'rxready' });
