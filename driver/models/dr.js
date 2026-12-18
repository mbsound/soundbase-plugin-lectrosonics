// DR: the DSW digital receiver frame, six DRM receiver module slots,
// controlled over TCP.
//
// Every poll page starts with the same fast block (44 bytes per slot, all six
// slots), followed by the block for the poll that was asked for:
//
//   pollrx1 / pollrx2        receiver settings, slots 1-3 / 4-6     3 x 64 bytes
//   polltx1 / polltx2        the linked transmitter, slots 1-3 / 4-6 3 x 68 bytes
//   polltxset1 / polltxset2  the frame's staged transmitter settings 3 x 68 bytes
//   pollmf                   the frame itself                        80 bytes
//
// Multi-byte fields are little-endian except the transmitter key cookie,
// which is big-endian.
// Frequencies are carried as a 25 kHz step index from the start of the
// module's block.

import { HexReader } from '../lecnet/hex.js';

export const MODEL = 'DR';
export const IDS = Object.freeze(['DR']);
export const CHANNELS = 6;
/** Slots per rx / tx page. */
export const SLOTS_PER_PAGE = 3;

export const FAST_BYTES = 44;
export const RX_BYTES = 64;
export const TX_BYTES = 68;
export const MF_BYTES = 80;
/** The last bytes of pollmf are padding; a page that stops before them is still whole. */
export const MF_PADDING_BYTES = 2;
export const NAME_FIELD_BYTES = 17;
export const ID_FIELD_BYTES = 17;
export const VERSION_FIELD_BYTES = 9;
/** Names the unit holds: receiver and transmitter names. */
export const NAME_BYTES = 15;
export const DESC_BYTES = 30;

// ---------------------------------------------------------------------------
// Value tables
// ---------------------------------------------------------------------------

/** Tuning: 25 kHz steps from the block start, 1024 steps per block. */
export const STEP_KHZ = 25;
export const STEPS = 1024;
export const BLOCK_WIDTH_KHZ = STEPS * STEP_KHZ; // 25.6 MHz
/** The highest channel index a page can report (the unit's own clamp). */
export const MAX_REPORTED_INDEX = STEPS;

/** Module blocks: wire number -> first frequency, kHz. */
export const BLOCKS = Object.freeze([
  { block: 470, startKhz: 470_100 },
  ...[19, 20, 21, 22, 23, 24, 25, 26].map((n) => ({ block: n, startKhz: 486_400 + (n - 19) * BLOCK_WIDTH_KHZ })),
  { block: 606, startKhz: 606_000 },
]);

/** The tuning range of a block, or null for a block number not in the table. */
export function blockRange(block) {
  const b = BLOCKS.find((x) => x.block === block);
  if (!b) return null;
  return { minKhz: b.startKhz, maxKhz: b.startKhz + (STEPS - 1) * STEP_KHZ, stepKhz: STEP_KHZ };
}

/** kHz for a channel index in a block, or null when the block is unknown. */
export function indexToKhz(block, index) {
  const r = blockRange(block);
  return r ? r.minKhz + index * STEP_KHZ : null;
}

/** The channel index for a kHz value already on the block's grid. */
export function khzToIndex(block, khz) {
  const r = blockRange(block);
  return r ? Math.round((khz - r.minKhz) / STEP_KHZ) : null;
}

export const SMART_NR = Object.freeze(['Off', 'Normal', 'Full']);
export const ANTENNA_POWER = Object.freeze(['Off', 'Antenna A', 'Antenna B', 'Both']);
export const OUTPUT_TYPES = Object.freeze(['Analog', 'AES']);
export const BACKLIGHT = Object.freeze({ 1: '25%', 2: '50%', 3: '75%', 4: '100%' });
export const TX_BATTERY_TYPES = Object.freeze(['Alkaline', 'Lithium']);
export const TX_BUTTON_TYPES = Object.freeze(['None', 'Mute', 'Power']);
export const TX_ROLLOFF_HZ = Object.freeze([35, 50, 70, 100, 120, 150]);
export const TX_BACKLIGHT = Object.freeze(['Always on', '30 s', '5 min']);
/** Battery alarm time arrives as minutes - 1; this value means no alarm. */
export const TX_BATTERY_ALARM_OFF = 599;
/** The longest battery alarm time, minutes (9:59). */
export const TX_BATTERY_ALARM_MAX_MIN = TX_BATTERY_ALARM_OFF;
/** Transmitter input gain, dB. */
export const TX_GAIN = Object.freeze({ min: 0, max: 55 });
/** Front panel lock: the frame's lock level. */
export const LOCK_LEVELS = Object.freeze(['Normal', 'Password']);
/** LCD backlight levels, in the order they are offered (wire value = 4 - index). */
export const BACKLIGHT_LEVELS = Object.freeze(['100%', '75%', '50%', '25%']);
export const backlightLabel = (v) => BACKLIGHT[v] ?? String(v);
export const backlightValue = (label) => 4 - BACKLIGHT_LEVELS.indexOf(label);
export const SAMPLE_RATES = Object.freeze([48_000, 96_000]);
export const CLOCK_SOURCES = Object.freeze(['Local', 'External']);
export const BAUD_RATES = Object.freeze([9600, 19200, 38400, 57600, 115200]);
/** The output pairs that share an output type: 1/2, 3/4, 5/6. */
export const OUTPUT_PAIRS = 3;
export const pairOf = (ch) => Math.floor((ch - 1) / 2) + 1;

/**
 * Audio levels. Two attenuators sit in series on each output: one in the
 * frame (0-30 dB) and one in the module (0-13 dB).
 *   main output, dBu = 8 - (frame + module)       -35..+8
 *   monitor, dBFS    = 0 - (frame + module)       -43..0
 */
export const FRAME_ATTN_MAX = 30;
export const MODULE_ATTN_MAX = 13;
export const MAIN_LEVEL = Object.freeze({ base: 8, min: -35, max: 8 });
export const MONITOR_LEVEL = Object.freeze({ base: 0, min: -43, max: 0 });

/** The level two attenuators give. */
export const attnToLevel = (scale, frame, module) => scale.base - (frame + module);

/** The attenuator pair for a level (already clamped): the frame takes up to 30 dB, the module the rest. */
export function levelToAttn(scale, level) {
  const total = scale.base - level;
  return total > FRAME_ATTN_MAX ? { frame: FRAME_ATTN_MAX, module: total - FRAME_ATTN_MAX } : { frame: total, module: 0 };
}

/** RSSI arrives as 0..600 in tenths of a dB; 0 is -107 dBm. */
export const RSSI_FULL_SCALE = 600;
export const rssiToDbm = (raw) => Math.max(0, Math.min(RSSI_FULL_SCALE, raw)) / 10 - 107;

/**
 * Spectrum scan, per module: 276 points 100 kHz apart, from 1 MHz below the
 * module's block start. A level byte is dBm = byte / 4 - 107.
 */
export const SCAN_STEP_KHZ = 100;
export const SCAN_POINTS = (BLOCK_WIDTH_KHZ + 2000) / SCAN_STEP_KHZ;
export const SCAN_FLOOR_DBM = -107;
export const scanLevelDbm = (b) => b / 4 + SCAN_FLOOR_DBM;
/** The points a module in `block` scans, or null for a block not in the table. */
export function scanRange(block) {
  const b = BLOCKS.find((x) => x.block === block);
  return b ? { startKhz: b.startKhz - 1000, stepKhz: SCAN_STEP_KHZ, points: SCAN_POINTS } : null;
}
/** One range covering several blocks' scans (all of them on the same 100 kHz grid). */
export function scanSpan(blocks) {
  const ranges = blocks.map(scanRange).filter(Boolean);
  if (!ranges.length) return null;
  const startKhz = Math.min(...ranges.map((r) => r.startKhz));
  const endKhz = Math.max(...ranges.map((r) => r.startKhz + (r.points - 1) * r.stepKhz));
  return { startKhz, stepKhz: SCAN_STEP_KHZ, points: (endKhz - startKhz) / SCAN_STEP_KHZ + 1 };
}

/** Audio: 18426 is 0 dB; above it the meter shows hot (+1) up to 26634, then clip (+5). Silence reads -40. */
export const AUDIO_REF = 18426;
export const AUDIO_CLIP = 26634;
export const AUDIO_FLOOR_DB = -40;
export function audioToDb(raw) {
  if (raw <= 0) return AUDIO_FLOOR_DB;
  if (raw <= AUDIO_REF) return Math.max(AUDIO_FLOOR_DB, Math.round(200 * Math.log10(raw / AUDIO_REF)) / 10);
  if (raw <= AUDIO_CLIP) return 1;
  return 5;
}

// ---------------------------------------------------------------------------
// Polls
// ---------------------------------------------------------------------------

export const POLLS = Object.freeze({
  rx: ['pollrx1', 'pollrx2'],
  tx: ['polltx1', 'polltx2'],
  txStaged: ['polltxset1', 'polltxset2'],
  mf: 'pollmf',
});

/** Bytes after the fast block, per poll. */
export const BODY_BYTES = Object.freeze({
  pollrx1: RX_BYTES * SLOTS_PER_PAGE,
  pollrx2: RX_BYTES * SLOTS_PER_PAGE,
  polltx1: TX_BYTES * SLOTS_PER_PAGE,
  polltx2: TX_BYTES * SLOTS_PER_PAGE,
  polltxset1: TX_BYTES * SLOTS_PER_PAGE,
  polltxset2: TX_BYTES * SLOTS_PER_PAGE,
  pollmf: MF_BYTES,
});

export const pageBytes = (poll) => FAST_BYTES * CHANNELS + BODY_BYTES[poll];

/** The rx page that holds a channel (1-based). */
export const rxPollFor = (ch) => POLLS.rx[ch <= SLOTS_PER_PAGE ? 0 : 1];
export const txPollFor = (ch) => POLLS.tx[ch <= SLOTS_PER_PAGE ? 0 : 1];
export const txStagedPollFor = (ch) => POLLS.txStaged[ch <= SLOTS_PER_PAGE ? 0 : 1];

/** A module's scan page: `pollscan(n)`, n = 1..6. */
export const scanPoll = (ch) => `pollscan(${ch})`;
export const SCAN_POLL_RE = /^pollscan\(([1-6])\)$/;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseFast(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const rssiRaw = r.s32le();
    r.skip(4);
    const audioRaw = r.s32le();
    const diversity = r.u8();
    r.skip(2);
    const timerH = r.u8();
    const timerM = r.u8();
    const timerS = r.u8();
    const battTenths = r.u8();
    const pllLock = !!r.u8();
    const link = !!r.u8();
    const rxHasKey = !!r.u8();
    const txHasKey = !!r.u8();
    const txMute = !!r.u8();
    r.skip(1);
    const txKeyStored = !!r.u8();
    const cookiesMatch = !!r.u8();
    const unsquelched = !!r.u8();
    const scanning = !!r.u8();
    const battWarn = r.u8();
    const batteryPercent = r.u8();
    r.pos = start + FAST_BYTES;
    out.push({
      rssiRaw,
      rfDbm: rssiToDbm(rssiRaw),
      audioRaw,
      audioDb: audioToDb(audioRaw),
      clip: audioRaw > AUDIO_CLIP,
      /** 1 = antenna A, 2 = antenna B, 0 = none. */
      diversity,
      batteryTimerMin: timerH * 60 + timerM,
      batteryTimerSec: timerS,
      batteryVolts: battTenths / 10,
      pllLock,
      link,
      rxHasKey,
      txHasKey,
      txMute,
      txKeyStored,
      cookiesMatch,
      keyValid: cookiesMatch && rxHasKey && txHasKey,
      unsquelched,
      scanning,
      battLow: !!(battWarn & 0x01),
      battCritical: !!(battWarn & 0x06),
      batteryPercent,
    });
  }
  return out;
}

function parseRx(r) {
  const out = [];
  for (let i = 0; i < SLOTS_PER_PAGE; i++) {
    const start = r.pos;
    const block = r.s32le();
    const index = Math.max(0, Math.min(MAX_REPORTED_INDEX, r.s32le()));
    const storedIndex = r.s32le();
    r.skip(2);
    const rx = {
      block,
      index,
      storedIndex,
      frequencyKhz: indexToKhz(block, index),
      storedFrequencyKhz: indexToKhz(block, storedIndex),
      attnA: r.u8(),
      attnB: r.u8(),
      mute: !!r.u8(),
      monitorMute: !!r.u8(),
      phaseInverted: !!r.u8(),
      smartNr: r.u8(),
      name: r.str(NAME_FIELD_BYTES),
      moduleId: r.str(ID_FIELD_BYTES),
    };
    r.pos = start + RX_BYTES;
    out.push(rx);
  }
  return out;
}

function parseTx(r) {
  const out = [];
  for (let i = 0; i < SLOTS_PER_PAGE; i++) {
    const start = r.pos;
    const alarm = r.s32le();
    r.skip(8);
    const tx = {
      batteryAlarmMin: alarm >= TX_BATTERY_ALARM_OFF || alarm < 0 ? null : alarm + 1,
      batteryType: r.u8(),
      gain: r.u8(),
      buttonType: r.u8(),
      rolloff: r.u8(),
      phaseInverted: !!r.u8(),
      backlight: r.u8(),
      autoOn: !!r.u8(),
      panelLock: !!r.u8(),
      cookie: (((r.u8() << 24) | (r.u8() << 16) | (r.u8() << 8) | r.u8()) >>> 0),
      name: r.str(NAME_FIELD_BYTES),
      model: r.str(ID_FIELD_BYTES),
      version: r.str(VERSION_FIELD_BYTES),
    };
    r.pos = start + TX_BYTES;
    out.push(tx);
  }
  return out;
}

function parseMf(r) {
  const six = () => Array.from({ length: CHANNELS }, () => r.u8());
  const mf = {
    block: r.u8(),
    panelLock: !!r.u8(),
    lockLevel: r.u8() ? 'Password' : 'Normal',
    backlight: r.u8(),
    encryptLevel: !!r.u8(),
    present: six().map(Boolean),
    powered: six().map(Boolean),
    monitorAttn: six(),
    mainAttn: six(),
    antennaPower: r.u8() & 3,
    aesEnabled: !!r.u8(),
    sampleRate: r.u8() ? 96_000 : 48_000,
    outputTypes: [r.u8(), r.u8(), r.u8()].map((v) => (v ? 1 : 0)),
    localClock: !!r.u8(),
    clockTermination: !!r.u8(),
    externalClockPresent: !!r.u8(),
    monitorMode: r.u8(),
    transmitterDocked: !!r.u8(),
    baud: r.s32le(),
    ip: r.dotted(4),
    netmask: r.dotted(4),
    gateway: r.dotted(4),
    tcpPort: r.u16le(),
  };
  r.skip(2);
  mf.dhcp = r.s32le() !== 0;
  r.skip(4);
  mf.mac = r.hexBytes(6);
  return mf;
}

const BODY_PARSERS = {
  pollrx1: parseRx,
  pollrx2: parseRx,
  polltx1: parseTx,
  polltx2: parseTx,
  polltxset1: parseTx,
  polltxset2: parseTx,
  pollmf: parseMf,
};

/** The first channel (1-based) a page's body covers. */
export const firstChannel = (poll) => (/2$/.test(poll) ? SLOTS_PER_PAGE + 1 : 1);

/**
 * A scan page: the fast block, a big-endian 16-bit index into the module's
 * circular scan buffer, then level bytes from that index on, wrapping at the
 * end of the buffer. Returns `{ fast, start, levels }`.
 */
export function parseScanPage(hex) {
  const r = new HexReader(hex);
  const fast = parseFast(r);
  if (r.remaining < 2) return { fast, start: 0, levels: [] };
  const start = (r.u8() << 8) | r.u8();
  const levels = [];
  while (r.remaining > 0) levels.push(r.u8());
  return { fast, start: ((start << 16) >> 16), levels };
}

/**
 * Parse one page. Returns `{ fast, body, first }`: `fast` for all six slots,
 * `body` the poll's records (null when the page carries the fast block only),
 * `first` the channel the body's first record belongs to. A page shorter than
 * its layout throws.
 */
export function parsePage(poll, hex) {
  const r = new HexReader(hex);
  const fast = parseFast(r);
  const parser = BODY_PARSERS[poll];
  if (!parser || r.remaining === 0) return { fast, body: null, first: 1 };
  return { fast, body: parser(r), first: firstChannel(poll) };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Per-slot settings, `name(ch)=value`. */
export const CHANNEL_COMMANDS = Object.freeze({
  index: 'rxchan',
  mute: 'rxmute',
  powered: 'rxpwr',
  name: 'rxname',
  mainFrameAttn: 'rxmnattn',
  mainModuleAttn: 'rxatta',
  monitorMute: 'rxmonmute',
  phaseInverted: 'rxphase',
  smartNr: 'rxsmartnr',
  scanInit: 'rxscaninit',
  /** The staged transmitter name, `txname(n)="text"`. */
  txName: 'txname',
});

/** Settings the unit takes for all six slots at once, `name(*)={a,b,c,d,e,f}`. */
export const ARRAY_COMMANDS = Object.freeze({
  monitorFrameAttn: 'rxmonattn',
  monitorModuleAttn: 'rxattb',
  scan: 'rxscan',
});

/**
 * The frame's staged transmitter settings: always sent for all six slots,
 * `name(*)={a,b,c,d,e,f}`. They reach a transmitter with `txsendset(n)`.
 * Staged record field -> command.
 */
export const TX_STAGED_COMMANDS = Object.freeze({
  gain: 'txgain',
  phaseInverted: 'txphase',
  backlight: 'txbl',
  autoOn: 'txautoon',
  panelLock: 'txlock',
  buttonType: 'txbutton',
  rolloff: 'txrolloff',
  batteryType: 'txbatt',
  batteryAlarmMin: 'txbalert',
});

/** The wire value of a staged field. */
export function txStagedWire(field, value) {
  if (field === 'batteryAlarmMin') return value == null ? TX_BATTERY_ALARM_OFF : value - 1;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/** Transfers with the transmitter on the key cable (or, for getting settings, over the air): `name(n)`, no value. */
export const TRANSFERS = Object.freeze({
  'Send settings': 'txsendset',
  'Send frequency': 'txsendfreq',
  'Send key': 'txsendkey',
  'Get settings from transmitter': 'txsynch',
});

export const FRAME_COMMANDS = Object.freeze({
  description: 'desc',
  panelLock: 'lockstate',
  lockLevel: 'locklevel',
  backlight: 'lcdbl',
  antennaPower: 'phantpwr',
  /** `rxaudtype(pair)=0|1`, pair 1..3 for outputs 1/2, 3/4, 5/6. */
  outputType: 'rxaudtype',
  localClock: 'localmclk',
  clockTermination: 'mclkterm',
  sampleRate: 'samplerate',
  baud: 'baud',
});

/** Queried until it answers 0 at connect: the frame has finished finding its modules. */
export const DETECT_QUERY = 'detect';
