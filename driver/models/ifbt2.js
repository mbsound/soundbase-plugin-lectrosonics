// IFBT2: two-channel IFB transmitter, controlled over TCP.
//
// Two poll pages:
//
//   poll     everything the unit holds        275 bytes
//   pollug   user groups U..X                 304 bytes; read when the change
//                                             counter in `poll` moves
//
// Each channel has a transmitter side (what the IFBT2 sends) and a receiver
// side: the settings the IFBT2 keeps for the IFBR1x / M2R receiver on that
// channel and passes to it over IR. Multi-byte fields are little-endian
// except the user-group entries and masks, and the test-tone frequency.

import { HexReader } from '../lecnet/hex.js';

export const MODEL = 'IFBT2';
export const IDS = Object.freeze(['IFBT2.0', 'IFBT2.0/E01', 'IFBT2.0/E02', 'IFBT2.0/E06', 'IFBT2.0/E07']);
export const CHANNELS = 2;

export const POLL_BYTES = 275;
export const UG_GROUPS = 4;
export const UG_SLOTS = 32;
export const UG_NAME_BYTES = 8;
export const UG_BYTES = UG_GROUPS * UG_SLOTS * 2 + UG_GROUPS * UG_NAME_BYTES + UG_GROUPS * 4;
export const NAME_BYTES = 15;
export const DESC_BYTES = 30;
export const BLOCK_BYTES = 4;
/** User-group entries are stored in 25 kHz units. */
export const UG_STEP_KHZ = 25;

export const POLLS = Object.freeze({ main: 'poll', ug: 'pollug' });
export const PAGE_BYTES = Object.freeze({ poll: POLL_BYTES, pollug: UG_BYTES });
export const pageBytes = (poll) => PAGE_BYTES[poll];

/** Byte offsets in the `poll` page. Two-channel fields are [ch1, ch2]. */
export const OFFSETS = Object.freeze({
  description: 0,
  frequency: [40, 44],
  txName: [48, 63],
  statusA: 138,
  statusB: 139,
  statusC: 140,
  compat: [141, 143],
  audio: [142, 144],
  groupTuning: [150, 151],
  groupCounter: 152,
  trim: [154, 156],
  inputType: [155, 157],
  power: [158, 159],
  rolloff: 160,
  rxFlags: 161,
  rxBalance: [164, 165],
  rxBoostCorner: [170, 171],
  rxBoostGain: [172, 173],
  rxPreGain: [174, 175],
  rxLimiter: [176, 177],
  scanCounter: 178,
  rxBattery: [179, 180],
  rxBacklight: [184, 185],
  rxMeterMode: [188, 189],
  rxName: [190, 205],
  rxType: [220, 221],
  rxBlock: [222, 226],
  tone: 244,
  toneLevel: 246,
  backlight: 247,
  gateway: 250,
  netmask: 254,
  mac: 258,
  tcpPort: 264,
  ip: 270,
});

/** The bottom of the audio meter, dB. */
export const AUDIO_FLOOR_DB = -60;
/** Audio meter: the byte is whole dB below full scale (0 = full scale), floored at -60. */
export const audioDb = (raw) => Math.max(AUDIO_FLOOR_DB, raw);

// ---------------------------------------------------------------------------
// Value tables
// ---------------------------------------------------------------------------

/** Compatibility mode. The page carries 0 or 1 for IFB; writes send `code`. */
export const COMPAT_MODES = Object.freeze([
  { code: 1, label: 'IFB' },
  { code: 2, label: 'NU Digital Hybrid' },
  { code: 3, label: 'EU Digital Hybrid' },
]);
export const compatFromRaw = (raw) => (raw <= 1 ? 1 : raw);
export const compatLabel = (code) => COMPAT_MODES.find((m) => m.code === compatFromRaw(code))?.label ?? `Mode ${code}`;

/** RF power: code -> label. Which codes a unit offers depends on its variant. */
export const POWER_LEVELS = Object.freeze([
  { code: 0, label: '10 mW' },
  { code: 1, label: '25 mW' },
  { code: 2, label: '50 mW' },
  { code: 3, label: '100 mW' },
  { code: 4, label: '250 mW' },
]);
const POWER_BY_VARIANT = Object.freeze({
  'IFBT2.0': [0, 1, 2, 3, 4],
  'IFBT2.0/E01': [0, 1, 2],
  'IFBT2.0/E02': [0, 1, 2, 3, 4],
  'IFBT2.0/E06': [0, 1, 2],
  'IFBT2.0/E07': [0, 1, 2, 3],
});
/** The power levels a variant offers (every level for an unknown variant). */
export const powerLevels = (variant) => {
  const codes = POWER_BY_VARIANT[String(variant ?? '').toUpperCase()] ?? POWER_BY_VARIANT['IFBT2.0'];
  return POWER_LEVELS.filter((p) => codes.includes(p.code));
};
export const powerLabel = (code) => POWER_LEVELS.find((p) => p.code === code)?.label ?? `Level ${code}`;

/** Transmitter audio input type, wire code = index. */
export const INPUT_TYPES = Object.freeze(['Dante', 'Line', 'Mic', 'Clear-Com', 'RTS 1', 'RTS 2', 'AES3']);

/** Low-frequency rolloff, wire code = index + 1. */
export const ROLLOFFS = Object.freeze(['35 Hz', '50 Hz', '70 Hz', '100 Hz', '120 Hz', '150 Hz']);
export const rolloffLabel = (code) => ROLLOFFS[code - 1] ?? `Rolloff ${code}`;

/** Input trim, dB. */
export const TRIM = Object.freeze({ min: -18, max: 24 });

export const GROUP_TUNING = Object.freeze(['Off', 'U', 'V', 'W', 'X']);

/** Test tone (one for the whole unit). Frequencies in Hz; level codes. */
export const TONE_FREQUENCIES = Object.freeze([1000, 250]);
export const TONE_LEVELS = Object.freeze([
  { code: 255, label: '0 dB' },
  { code: 143, label: '-5 dB' },
  { code: 81, label: '-10 dB' },
  { code: 26, label: '-20 dB' },
  { code: 8, label: '-30 dB' },
  { code: 2, label: '-42 dB' },
]);
export const toneLevelLabel = (code) => TONE_LEVELS.find((l) => l.code === code)?.label ?? '-20 dB';

/** The receiver the IFBT2 holds settings for, per channel. */
export const RECEIVER_TYPES = Object.freeze(['IFBR1A', 'IFBR1A/E01', 'IFBR1B', 'IFBR1C', 'M2R', 'M2RA', 'Other']);
export const RX_OTHER = 6;
/** IFBR1A types tune in 100 kHz steps. */
export const isNarrowband = (rxType) => rxType === 0 || rxType === 1;
export const RX_BATTERY = Object.freeze(['Alkaline', 'Lithium']);

/** The receiver types a band offers, as indexes into RECEIVER_TYPES (M2R and M2RA only on A1 and B1; no IFBR1A/E01 on 941). */
export function receiverTypesFor(band) {
  const types = [0];
  if (band !== '941') types.push(1);
  types.push(2, 3);
  if (band === 'A1' || band === 'B1') types.push(4, 5);
  types.push(RX_OTHER);
  return types;
}

/** The receiver blocks a band offers a receiver type. */
export function receiverBlocksFor(band, type) {
  if (band === 'VHF') return ['VHF'];
  const narrow = { A1: ['470', '19', '20'], B1: ['21', '22', '23'], C1: ['24', '25', '26'] };
  const wide = { A1: ['470', '19', '20'], B1: ['21', '22', '23', '606'], C1: ['24', '25', '26', '606'] };
  switch (type) {
    case 0:
      return band === '941' ? ['944'] : narrow[band] ?? [];
    case 1:
      return wide[band] ?? [];
    case 2:
    case 3:
    case 4:
    case 5:
      return [band];
    default:
      return band === '941' ? ['941'] : wide[band] ?? [];
  }
}

/** Receiver settings the unit sends an M2R or M2RA by IR ("Send all"); IFB receivers take none of them. */
export const RX_SETTINGS_TYPES = Object.freeze([4, 5]);
export const RX_BOOST_CORNER = Object.freeze(['5 kHz', '7 kHz']);
export const RX_BOOST_GAIN = Object.freeze(['+0 dB', '+3 dB', '+6 dB', '+9 dB']);
/** Pre-gain 0..4 = 0..+12 dB; limiter -1 = off, 0..6 = 0..-18 dBFS. */
export const RX_PRE_GAIN = Object.freeze(['+0 dB', '+3 dB', '+6 dB', '+9 dB', '+12 dB']);
export const RX_LIMITER = Object.freeze(['Off', '0 dBFS', '-3 dBFS', '-6 dBFS', '-9 dBFS', '-12 dBFS', '-15 dBFS', '-18 dBFS']);
export const RX_METER = Object.freeze(['Pre-mix', 'Post-mix']);
export const RX_BACKLIGHT = Object.freeze(['Always on', '30 seconds', '5 minutes']);
export const RX_COMMANDS = Object.freeze({
  name: 'rxname',
  useTxName: 'rxusetxname',
  panelLock: 'rxfplock',
  balance: 'rxafbal',
  boostCorner: 'rxafbstfreq',
  boostGain: 'rxafbstgain',
  preGain: 'rxpregain',
  limiter: 'rxaflim',
  battery: 'rxbatttype',
  backlight: 'rxlcdbltime',
  meterMode: 'rxmetmode',
  type: 'rxtype',
  block: 'rxblock',
});

/** IR transfers with a channel's receiver: `rxir(ch)=n`. Frequencies go to an IFBR1C, M2R, M2RA or other receiver; settings to an M2R or M2RA. */
export const IR_ACTIONS = Object.freeze({ 'Send frequency': 0, 'Send all': 1, 'Get frequency': 2, 'Get all': 3 });
export const irActionsFor = (rxType) => (RX_SETTINGS_TYPES.includes(rxType) ? Object.keys(IR_ACTIONS) : [3, RX_OTHER].includes(rxType) ? ['Send frequency', 'Get frequency'] : []);

/** Front panel LCD brightness, `fplcdbl=n`. */
export const LCD_BRIGHTNESS = Object.freeze(['25%', '50%', '75%', '100%']);

/** User groups: up to 32 frequencies each, written in 25 kHz units, big-endian, FFFF for an empty slot. */
export const UG_NAME_MAX = UG_NAME_BYTES;
export const groupWire = (khzList) => {
  const out = Buffer.alloc(UG_SLOTS * 2, 0xff);
  khzList.slice(0, UG_SLOTS).forEach((khz, i) => out.writeUInt16BE(khz / UG_STEP_KHZ, i * 2));
  return out.toString('hex').toUpperCase();
};

/**
 * A scan an M2R or M2RA sent the unit by IR: the page's scan counter changes
 * when one arrives (255 = none). Read with `scandata(offset,count)? $` in
 * pages of up to 499 points over A1B1, 100 kHz apart from 469.1 MHz.
 * dBm = byte / 4 - 107.
 */
export const IR_SCAN = Object.freeze({ command: 'scandata', startKhz: 469_100, stepKhz: 100, points: 1463, page: 499 });
export const scanLevelDbm = (byte) => byte / 4 - 107;

/** Transmitter bands the unit reports to `band ?`. Anything else is A1. */
export const BANDS = Object.freeze(['VHF', 'A1', 'B1', 'C1', '941']);
export const normalizeBand = (text) => {
  const b = String(text ?? '').trim().toUpperCase();
  return BANDS.includes(b) ? b : 'A1';
};

/** Tuning blocks, kHz: start and width (end exclusive). */
export const BLOCKS = Object.freeze({
  A1: { start: 470_100, width: 67_500 },
  B1: { start: 537_600, width: 76_800 },
  C1: { start: 614_400, width: 76_800 },
  470: { start: 470_100, width: 25_600 },
  ...Object.fromEntries([19, 20, 21, 22, 23, 24, 25, 26].map((n) => [String(n), { start: (n - 19) * 25_600 + 486_400, width: 25_600 }])),
  606: { start: 606_000, width: 25_600 },
  VHF: { start: 174_100, width: 41_825 },
  941: { start: 941_525, width: 18_325 },
  944: { start: 944_100, width: 7_825 },
});

/**
 * The tuning range of one channel, kHz. The receiver block bounds it; a block
 * the table does not know falls back to the transmitter band. VHF tunes in
 * 175 kHz steps from the block start; IFBR1A receivers in 100 kHz; others 25.
 */
export function tuning({ rxBlock, rxType, band } = {}) {
  const name = BLOCKS[rxBlock] ? rxBlock : BLOCKS[band] ? band : 'A1';
  const { start, width } = BLOCKS[name];
  const stepKhz = name === 'VHF' ? 175 : isNarrowband(rxType) ? 100 : 25;
  return { block: name, startKhz: start, minKhz: start, maxKhz: start + width - stepKhz, stepKhz, relative: name === 'VHF' };
}

/** Snap a frequency to a channel's grid and clamp it into its block. */
export function snapFrequency(khz, t) {
  const { minKhz, maxKhz, stepKhz, relative, startKhz } = t;
  const base = relative ? startKhz : 0;
  const lo = base + Math.ceil((minKhz - base) / stepKhz) * stepKhz;
  const hi = base + Math.floor((maxKhz - base) / stepKhz) * stepKhz;
  const n = base + Math.round((khz - base) / stepKhz) * stepKhz;
  return Math.min(hi, Math.max(lo, n));
}

/** True when a frequency is inside a channel's block and on its grid. */
export function onGrid(khz, t) {
  const base = t.relative ? t.startKhz : 0;
  return Number.isInteger(khz) && khz >= t.minKhz && khz <= t.maxKhz && (khz - base) % t.stepKhz === 0;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parsePoll(r) {
  const at = (off) => {
    r.pos = off;
    return r;
  };
  const description = at(OFFSETS.description).str(DESC_BYTES);
  const a = at(OFFSETS.statusA).u8();
  const b = r.u8();
  const c = r.u8();
  const rolloff = at(OFFSETS.rolloff).u8();
  const rxFlags = r.u8();
  const toneHi = at(OFFSETS.tone).u8();
  const toneLo = r.u8();

  const channels = [0, 1].map((i) => ({
    frequencyKhz: at(OFFSETS.frequency[i]).s32le(),
    name: at(OFFSETS.txName[i]).str(NAME_BYTES),
    rfOn: !!(i === 0 ? a & 0x01 : a & 0x80),
    mute: !!(i === 0 ? a & 0x02 : b & 0x01),
    clip: !!(i === 0 ? a & 0x20 : b & 0x10),
    secondPilotBlock: !!(i === 0 ? a & 0x08 : a & 0x10),
    phaseInverted: !!(i === 0 ? c & 0x01 : c & 0x04),
    pllLocked: !!(i === 0 ? c & 0x10 : c & 0x20),
    compat: compatFromRaw(at(OFFSETS.compat[i]).u8()),
    audioRaw: at(OFFSETS.audio[i]).s8(),
    groupTuning: at(OFFSETS.groupTuning[i]).u8(),
    trimDb: at(OFFSETS.trim[i]).s8(),
    inputType: at(OFFSETS.inputType[i]).u8(),
    power: at(OFFSETS.power[i]).u8(),
    rolloff: i === 0 ? rolloff & 7 : (rolloff >> 3) & 7,
    rx: {
      panelLock: !!(rxFlags & (i === 0 ? 0x01 : 0x02)),
      useTxName: !!(rxFlags & (i === 0 ? 0x04 : 0x08)),
      balance: at(OFFSETS.rxBalance[i]).s8(),
      boostCorner: at(OFFSETS.rxBoostCorner[i]).u8(),
      boostGain: at(OFFSETS.rxBoostGain[i]).s8(),
      preGain: at(OFFSETS.rxPreGain[i]).s8(),
      limiter: at(OFFSETS.rxLimiter[i]).s8(),
      battery: at(OFFSETS.rxBattery[i]).u8(),
      backlight: at(OFFSETS.rxBacklight[i]).u8(),
      meterMode: at(OFFSETS.rxMeterMode[i]).u8(),
      name: at(OFFSETS.rxName[i]).str(NAME_BYTES),
      type: at(OFFSETS.rxType[i]).u8(),
      block: at(OFFSETS.rxBlock[i]).str(BLOCK_BYTES).trim(),
    },
  }));
  for (const ch of channels) ch.audioDb = audioDb(ch.audioRaw);

  const toneFrequency = (toneHi << 7) | (toneLo >> 1);
  const frame = {
    description,
    panelLock: !!(b & 0x40),
    dhcp: !!(b & 0x80),
    groupCounter: at(OFFSETS.groupCounter).s16le(),
    scanCounter: at(OFFSETS.scanCounter).u8(),
    tone: { on: !!(toneLo & 1), frequencyHz: toneFrequency, level: at(OFFSETS.toneLevel).u8(), supported: toneFrequency !== 0 },
    backlight: at(OFFSETS.backlight).u8(),
    gateway: at(OFFSETS.gateway).dotted(4),
    netmask: at(OFFSETS.netmask).dotted(4),
    mac: at(OFFSETS.mac).hexBytes(6),
    tcpPort: at(OFFSETS.tcpPort).s16le(),
    ip: at(OFFSETS.ip).dotted(4),
  };
  return { channels, frame };
}

function parseUg(r) {
  const groups = [];
  for (let g = 0; g < UG_GROUPS; g++) {
    const entries = [];
    for (let k = 0; k < UG_SLOTS; k++) entries.push(r.u16be());
    groups.push({ id: GROUP_TUNING[g + 1], entries });
  }
  for (let g = 0; g < UG_GROUPS; g++) groups[g].name = r.str(UG_NAME_BYTES);
  for (let g = 0; g < UG_GROUPS; g++) {
    const b = r.bytes.readUInt32BE(r.pos);
    r.skip(4);
    const list = [];
    groups[g].entries.forEach((v, k) => {
      if (v !== 0xffff) list.push({ khz: v * UG_STEP_KHZ, secondPilotBlock: !!((b >>> k) & 1) });
    });
    list.sort((x, y) => x.khz - y.khz);
    groups[g].frequencies = [...new Set(list.map((e) => e.khz))];
    delete groups[g].entries;
  }
  return groups;
}

/**
 * Parse one page: `poll` -> { channels, frame }, `pollug` -> groups[].
 * A page shorter than its layout throws.
 */
export function parsePage(poll, hex) {
  const r = new HexReader(hex);
  const need = PAGE_BYTES[poll];
  if (need == null) throw new Error(`unknown page ${poll}`);
  if (r.length < need) throw new RangeError(`page too short: ${poll} needs ${need} bytes, have ${r.length}`);
  return poll === 'poll' ? parsePoll(r) : parseUg(r);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Per-channel set commands, `name(ch)=value`. */
export const CHANNEL_COMMANDS = Object.freeze({
  name: 'txrfname',
  frequencyKhz: 'txrffreq',
  rfOn: 'txrfenable',
  power: 'txrfpwr',
  mute: 'txafmute',
  phaseInverted: 'txafphase',
  trimDb: 'txaftrim',
  inputType: 'txaftype',
  compat: 'txcompat',
  rolloff: 'txrolloff',
});

/** Settings the unit takes only for both channels at once, `name(*)={a,b}`. */
export const ARRAY_COMMANDS = Object.freeze({
  groupTuning: 'txgrptun',
  secondPilotBlock: 'txaltblock',
});

/** Unit-wide settings, `name=value`. */
export const DEVICE_COMMANDS = Object.freeze({
  description: 'desc',
  panelLock: 'fplock',
  lcdBrightness: 'fplcdbl',
  tone: 'tone',
  toneFrequency: 'tonefreq',
  toneLevel: 'tonelvl',
});
