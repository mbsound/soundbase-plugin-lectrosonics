// Venue 2 (VRM2WB): six-slot receiver frame for VRT2 modules, controlled over TCP.
//
// Every poll page starts with the same fast block (22 bytes per slot), followed
// by the block for the poll that was asked for:
//
//   pollrx   receiver settings      62 bytes per slot
//   polltx   transmitter settings   62 bytes per slot
//   pollfd   the frame itself       82 bytes
//   pollug   user groups U..X       4 x 32 frequencies (25 kHz units, big-endian) + 4 names
//
// The unit's pages have fixed lengths; a page of any other length is rejected.
// Multi-byte fields are little-endian except the user-group frequencies.
//
// A slot's tuned frequency travels as a 25 kHz step index counted from the
// start of the module's own wide block (`A1`, `B1`, ...), not as kHz.

import { HexReader } from '../lecnet/hex.js';

export const MODEL = 'Venue 2';
export const IDS = Object.freeze(['VRM2WB']);
export const CHANNELS = 6;

export const FAST_BYTES = 22;
export const RX_BYTES = 62;
export const TX_BYTES = 62;
export const FD_BYTES = 82;
export const UG_GROUPS = 4;
export const UG_SLOTS = 32;
export const UG_NAME_BYTES = 8;
/** Receiver name: a 17-byte field; the unit takes at most 15 characters. */
export const NAME_BYTES = 17;
export const NAME_MAX = 15;
/** Unit description: a 33-byte field; the unit takes at most 30 characters. */
export const DESC_BYTES = 33;
export const DESC_MAX = 30;
export const ID_BYTES = 17;
export const BLOCK_BYTES = 4;
export const VERSION_BYTES = 9;
export const UG_STEP_KHZ = 25;
/** rxchan counts 25 kHz steps from the module block's start. */
export const CHAN_STEP_KHZ = 25;

export const POLLS = Object.freeze({ rx: 'pollrx', tx: 'polltx', fd: 'pollfd', ug: 'pollug' });

/** Bytes after the fast block, per poll. */
export const BODY_BYTES = Object.freeze({
  pollrx: RX_BYTES * CHANNELS,
  polltx: TX_BYTES * CHANNELS,
  pollfd: FD_BYTES,
  pollug: UG_GROUPS * UG_SLOTS * 2 + UG_GROUPS * UG_NAME_BYTES,
});

export const pageBytes = (poll) => FAST_BYTES * CHANNELS + BODY_BYTES[poll];
/** The exact hex length of each page: 1008 / 1008 / 428 / 840. */
export const PAGE_HEX = Object.freeze(Object.fromEntries(Object.keys(BODY_BYTES).map((p) => [p, pageBytes(p) * 2])));

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** Compatibility modes: wire code (rxcompat) -> label. `talkback`: the mode can carry talkback. */
export const COMPAT_MODES = Object.freeze([
  { code: 1, label: '100 Series' },
  { code: 2, label: '200 Series' },
  { code: 3, label: 'Mode 3 (Sennheiser HiDyn Plus)' },
  { code: 4, label: 'Digital Hybrid', talkback: true },
  { code: 5, label: 'IFB Series' },
  { code: 6, label: 'Mode 6 (Shure UHF-R)' },
  { code: 7, label: 'Mode 7 (Audio Ltd 2020/2040 & Q5X)' },
  { code: 8, label: '300 Series' },
  { code: 9, label: 'European Hybrid', talkback: true },
  { code: 13, label: 'JA Digital Hybrid', talkback: true },
  { code: 14, label: 'JA Mode 3' },
  { code: 15, label: 'NU Digital Hybrid' },
]);
export const compatLabel = (code) => COMPAT_MODES.find((m) => m.code === code)?.label ?? `Mode ${code}`;
export const compatCode = (label) => COMPAT_MODES.find((m) => m.label === label)?.code;
export const isCompatCode = (code) => COMPAT_MODES.some((m) => m.code === code);

/** Module wide blocks: start and width in kHz, and the narrow transmitter blocks inside each. */
export const BLOCKS = Object.freeze({
  A1: { startKhz: 470_100, widthKhz: 67_500, narrow: ['470', '19', '20'] },
  B1: { startKhz: 537_600, widthKhz: 76_800, narrow: ['21', '22', '23', '606'] },
  C1: { startKhz: 614_400, widthKhz: 76_800, narrow: ['24', '25', '26', '606'] },
  D1: { startKhz: 691_200, widthKhz: 76_800, narrow: ['27', '28', '29'] },
  E1: { startKhz: 768_000, widthKhz: 76_800, narrow: ['30', '31', '32'] },
  F1: { startKhz: 844_800, widthKhz: 76_800, narrow: ['33', '34', '35'] },
  B2: { startKhz: 563_200, widthKhz: 76_800, narrow: ['22', '23', '24', '606'] },
  C2: { startKhz: 640_000, widthKhz: 76_800, narrow: ['25', '26', '27'] },
  941: { startKhz: 941_525, widthKhz: 18_325, narrow: [] },
});
export const blockInfo = (block) => BLOCKS[String(block ?? '').trim()] ?? null;
/** Lowest and highest tunable kHz across every module block (25 kHz steps). */
export const TUNING_SPAN = Object.freeze({ minKhz: 470_100, maxKhz: 959_825, stepKhz: 25 });

export const NARROW_WIDTH_KHZ = 25_600;

/** Start of a narrow (pilot / transmitter) block, kHz; null when it is not one. */
export function narrowBlockStart(block) {
  const b = String(block ?? '').trim();
  if (b === '470') return 470_100;
  if (b === '606') return 606_000;
  if (b === '941') return 941_525;
  if (/^\d+$/.test(b)) {
    const n = Number(b);
    if (n >= 19 && n <= 35) return (n - 19) * NARROW_WIDTH_KHZ + 486_400;
  }
  return null;
}

/** The pilot blocks a frequency (kHz) falls in, in order of preference. */
export function pilotBlocksForKhz(khz) {
  if (khz >= 941_525 && khz < 959_850) return ['941'];
  if (khz < 470_100) return [];
  const out = [];
  if (khz < 495_700) out.push('470');
  if (khz >= 486_400) out.push(String(Math.floor((khz - 486_400) / NARROW_WIDTH_KHZ) + 19));
  if (khz >= 606_000 && khz < 631_600) out.push('606');
  return out;
}

/** The pilot block for a wideband transmitter at `khz`: the previous one while it still fits, else the first. */
export function pilotBlockForKhz(khz, previous) {
  const list = pilotBlocksForKhz(khz);
  const prev = previous == null ? '' : String(previous);
  if (list.length === 0) return prev;
  if (list.length > 1 && list.includes(prev)) return prev;
  return list[0];
}

/** A transmitter block equal to the module block is a wideband transmitter; anything else is narrowband. */
export const isNarrowband = (rxBlock, txBlock) => !!txBlock && String(txBlock).trim() !== '' && String(txBlock).trim() !== String(rxBlock).trim();

/**
 * The frequencies one slot can tune, kHz: `{ minKhz, maxKhz, stepKhz, baseKhz }`.
 * The grid is counted from the module block's start. A narrowband transmitter
 * limits the range to its narrow block (within the module block). Null when
 * the module block is unknown.
 */
export function tuningRange(rxBlock, txBlock, stepKhz = 25) {
  const rx = blockInfo(rxBlock);
  if (!rx) return null;
  const step = stepKhz === 100 ? 100 : 25;
  let lo = rx.startKhz;
  let hi = rx.startKhz + rx.widthKhz; // exclusive
  if (isNarrowband(rxBlock, txBlock)) {
    const ns = narrowBlockStart(txBlock);
    if (ns != null) {
      lo = Math.max(lo, ns);
      hi = Math.min(hi, ns + NARROW_WIDTH_KHZ);
    }
  }
  const base = rx.startKhz;
  const minKhz = base + Math.ceil((lo - base) / step) * step;
  const maxKhz = base + Math.floor((hi - 1 - base) / step) * step;
  return { minKhz, maxKhz, stepKhz: step, baseKhz: base };
}

/** The highest rxchan a module block takes. */
export const maxChannelIndex = (block) => {
  const b = blockInfo(block);
  return b ? b.widthKhz / CHAN_STEP_KHZ - 1 : -1;
};
export const indexToKhz = (index, block) => {
  const b = blockInfo(block);
  return b ? index * CHAN_STEP_KHZ + b.startKhz : null;
};
export const khzToIndex = (khz, block) => {
  const b = blockInfo(block);
  return b ? Math.round((khz - b.startKhz) / CHAN_STEP_KHZ) : null;
};

export const SMART_NR = Object.freeze(['Off', 'Normal', 'Full']);
export const GROUP_TUNING = Object.freeze(['Normal', 'U', 'V', 'W', 'X']);
export const DIVERSITY = Object.freeze(['Switched', 'Ratio']);
export const BATTERY_TYPES = Object.freeze(['AA Alkaline', 'AA Lithium', '9V Alkaline', '9V Lithium', 'LB-50 Lithium']);
/** Antenna DC power, `phantpwr`. */
export const ANTENNA_POWER = Object.freeze(['Off', 'Antenna A', 'Antenna B', 'Both']);
/** Main audio output level, dBu. */
export const AUDIO_LEVEL = Object.freeze({ min: -35, max: 8 });
/** Transmitter battery alarm value meaning "off" (the value is minutes - 1). */
export const BATTERY_ALERT_OFF = 599;

/** Slot pairs for ratio diversity: (1,2), (3,4), (5,6). `pairOf(ch)` is 1..3. */
export const pairOf = (ch) => Math.ceil(ch / 2);
export const PAIRS = CHANNELS / 2;

/** RSSI: tenths of a dB above -107 dBm (full scale 600 = -47 dBm). */
export const rssiToDbm = (raw) => Math.round(raw) / 10 - 107;

/** Audio meter: 0 dB at 18426, -40 floor, +1 above that, +5 at clip. */
export const AUDIO_REF = 18_426;
export const AUDIO_CLIP = 26_634;
export function audioDb(raw) {
  if (raw <= 0) return -40;
  if (raw <= AUDIO_REF) return Math.max(-40, Math.round(200 * Math.log10(raw / AUDIO_REF)) / 10);
  if (raw <= AUDIO_CLIP) return 1;
  return 5;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseFast(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const s = r.u16le();
    const flags2 = r.u8();
    const rssi = r.s16le();
    const audio = r.s16le();
    const battTimer = r.s16le();
    const battTenths = r.u8();
    const battPct = r.u8();
    r.pos = start + FAST_BYTES;
    const warn = (s >> 11) & 7;
    out.push({
      diversity: (s & 1) + 1,
      pllLock: !!(s & 0x0002),
      link: !!(s & 0x0004),
      unsquelched: !!(s & 0x0008),
      pilotTone: !!(s & 0x0010),
      squelchBypass: !!(s & 0x0020),
      phaseInverted: !!(s & 0x0040),
      present: !!(s & 0x0080),
      powered: !!(s & 0x0100),
      scanning: !!(s & 0x0200),
      detecting: !!(s & 0x0400),
      battWarn: warn,
      inGroup: !!(s & 0x4000),
      mute: !!(s & 0x8000),
      talkbackActive: !!(flags2 & 1),
      rssiRaw: rssi,
      rfDbm: rssiToDbm(Math.max(0, rssi)),
      audioRaw: audio,
      audioDb: audioDb(audio),
      batteryTimerMin: battTimer,
      batteryVolts: battTenths / 10,
      batteryPercent: battPct,
    });
  }
  return out;
}

function parseRx(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const batteryAlert = r.s16le();
    const audioLevel = r.s8();
    const divByte = r.u8();
    const smartNr = r.u8();
    const groupTuning = r.u8();
    const name = r.str(NAME_BYTES);
    const rxId = r.str(ID_BYTES);
    const block = r.str(BLOCK_BYTES).trim();
    const compat = r.u8();
    const tb = r.u8();
    // signed: a negative index reads as the block's first step, not its last
    const chan = r.s16le();
    const chanStored = r.s16le();
    const pilotBlock = r.u16le();
    const pilotBlockStored = r.u16le();
    r.pos = start + RX_BYTES;
    const top = maxChannelIndex(block);
    const index = top >= 0 ? Math.max(0, Math.min(chan, top)) : chan;
    const indexStored = top >= 0 ? Math.max(0, Math.min(chanStored, top)) : chanStored;
    out.push({
      batteryAlert,
      audioLevel,
      diversityMode: i % 2 === 0 ? divByte : null,
      smartNr,
      groupTuning,
      name,
      rxId,
      block,
      compat,
      talkback: !!(tb & 0x80),
      talkbackAvailable: !!(tb & 0x40),
      talkbackOutput: (tb & 0x3f) + 1,
      channelIndex: index,
      channelIndexStored: indexStored,
      frequencyKhz: indexToKhz(index, block),
      frequencyStoredKhz: indexToKhz(indexStored, block),
      pilotBlock: String(pilotBlock),
      pilotBlockStored: String(pilotBlockStored),
    });
  }
  // The diversity mode belongs to a pair; the second slot carries the first one's.
  for (let i = 1; i < CHANNELS; i += 2) out[i].diversityMode = out[i - 1].diversityMode;
  return out;
}

function parseTx(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const f = r.u8();
    r.skip(1);
    const tx = {
      phaseInverted: !!(f & 0x01),
      autoOn: !!(f & 0x02),
      panelLock: !!(f & 0x04),
      stepKhz: f & 0x08 ? 25 : 100,
      gain: r.u8(),
      buttonType: r.u8(),
      lowCut: r.u8(),
      backlight: r.u8(),
      name: r.str(NAME_BYTES),
      type: r.u8(),
      batteryType: r.u8(),
      block: r.str(BLOCK_BYTES).trim(),
    };
    r.pos = start + TX_BYTES;
    out.push(tx);
  }
  return out;
}

function parseFd(r) {
  const f = r.u8();
  r.skip(1);
  const fd = {
    panelLock: !!(f & 0x01),
    dhcp: !!(f & 0x02),
    description: r.str(DESC_BYTES),
    antennaPower: r.u8(),
    ip: r.dotted(4),
    netmask: r.dotted(4),
    gateway: r.dotted(4),
    tcpPort: r.u16le(),
    mac: r.hexBytes(6),
    baud: r.s32le(),
    firmware: r.str(VERSION_BYTES),
    hardware: r.str(VERSION_BYTES),
    backlight: r.u8(),
    groupCounter: r.s16le(),
  };
  r.skip(1);
  return fd;
}

function parseUg(r) {
  const groups = [];
  for (let g = 0; g < UG_GROUPS; g++) {
    const freqs = [];
    for (let k = 0; k < UG_SLOTS; k++) {
      const v = r.u16be();
      if (v !== 0xffff) freqs.push(v * UG_STEP_KHZ);
    }
    groups.push({ id: GROUP_TUNING[g + 1], frequencies: freqs });
  }
  for (let g = 0; g < UG_GROUPS; g++) groups[g].name = r.str(UG_NAME_BYTES);
  return groups;
}

const BODY_PARSERS = { pollrx: parseRx, polltx: parseTx, pollfd: parseFd, pollug: parseUg };

/**
 * Parse one page. Returns `{ fast, body }`. A page whose length is not exactly
 * its layout's throws: the unit's pages have fixed lengths.
 */
export function parsePage(poll, hex) {
  const parser = BODY_PARSERS[poll];
  if (!parser) throw new RangeError(`no layout for ${poll}`);
  if (typeof hex !== 'string' || hex.length !== PAGE_HEX[poll]) {
    throw new RangeError(`a ${poll} page is ${PAGE_HEX[poll]} hex characters, not ${hex?.length ?? 0}`);
  }
  const r = new HexReader(hex);
  const fast = parseFast(r);
  return { fast, body: parser(r) };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Set commands sent one slot at a time, `name(n)=value`. */
export const CHANNEL_COMMANDS = Object.freeze({
  frequencyIndex: 'rxchan',
  mute: 'rxmute',
  powered: 'rxpwr',
  phaseInverted: 'rxphase',
  smartNr: 'rxsmartnr',
  name: 'rxname',
});

/** Set commands sent for all six slots at once, `name(*)={a,b,c,d,e,f}`. */
export const ARRAY_COMMANDS = Object.freeze({
  talkbackOutput: 'rxtboutch',
  stepSize: 'txstepsize',
  scan: 'rxscan',
  audioLevel: 'rxalevel',
  squelchBypass: 'rxsqbp',
  groupTuning: 'rxgrptun',
  compat: 'rxcompat',
  talkback: 'rxtben',
  pilotBlock: 'rxpilotblk',
});

/** Diversity: one value per slot pair, `rxdivmode(*)={p1,p2,p3}`. */
export const DIVERSITY_COMMAND = 'rxdivmode';

export const FRAME_COMMANDS = Object.freeze({
  description: 'desc',
  backlight: 'lcdbl',
  panelLock: 'lockstate',
  antennaPower: 'phantpwr',
});

/** LCD backlight, `lcdbl=n`: 1 (dimmest) .. 4 (brightest). */
export const BACKLIGHT = Object.freeze(['25%', '50%', '75%', '100%']);
/** Tuning step per slot, `txstepsize(*)={..}` in kHz; the page carries it with the transmitter settings. */
export const STEP_SIZES = Object.freeze(['25 kHz', '100 kHz']);

/** The narrow blocks a transmitter can use inside a module's block (a narrowband transmitter), `txblock(ch)="19"`. */
export function txBlocksFor(rxBlock) {
  const narrow = {
    A1: ['470', '19', '20'],
    B1: ['21', '22', '23', '606'],
    C1: ['24', '25', '26', '606'],
    D1: ['27', '28', '29'],
    E1: ['30', '31', '32'],
    F1: ['33', '34', '35'],
    A2: ['20'],
    B2: ['22', '23', '24', '606'],
    C2: ['25', '26', '27'],
  };
  return narrow[rxBlock] ?? [];
}

/**
 * IR send to a transmitter: `txsendset(ch)="irblk=B;channel=N;compat=C;tuning=S;#K"`,
 * where B is the pilot block, N the frequency in 25 kHz steps from that
 * block's start, C the mode's IR code, S 1 for 25 kHz steps (0 for 100), and K
 * the low byte of the two's complement of the text's byte sum, in hex. Before
 * firmware 1.0.1 the unit takes a bare `txsendset(ch)`. The unit answers
 * `txsendset ?` with 0 when it is free to send.
 */
const IR_COMPAT_CODES = Object.freeze({ 13: 11, 14: 12, 15: 13 });
export const irCompatCode = (code) => IR_COMPAT_CODES[code] ?? code;
export function irSendText({ pilotBlock, frequencyKhz, compat, stepKhz }) {
  const start = narrowBlockStart(String(pilotBlock)) ?? BLOCKS[pilotBlock]?.startKhz;
  if (start == null) throw new RangeError(`no block ${pilotBlock}`);
  const text = `irblk=${pilotBlock};channel=${Math.round((frequencyKhz - start) / 25)};compat=${irCompatCode(compat)};tuning=${stepKhz === 25 ? 1 : 0};`;
  const sum = [...Buffer.from(text, 'utf8')].reduce((a, b) => a + b, 0);
  return `${text}#${((~sum + 1) & 0xff).toString(16).toUpperCase()}`;
}

/**
 * A module's scan, `pollsd(slot)? $`: the fast block, a big-endian start
 * offset, then level bytes from there, wrapping at the end of the module's
 * points. Points are 100 kHz apart from 1 MHz below the module's block to
 * 1 MHz above it. One module scans at a time, `rxscan(*)={..}`; it receives
 * nothing meanwhile. `rxscaninit(slot)=1` clears its stored scan.
 * dBm = byte / 4 - 107.
 */
export function scanGeometry(rxBlock) {
  const b = BLOCKS[rxBlock] ?? BLOCKS.B1;
  return { startKhz: b.startKhz - 1000, stepKhz: 100, points: (b.widthKhz + 2000) / 100 };
}
export const scanLevelDbm = (byte) => byte / 4 - 107;

/** Module detection status: `detect ?` answers 0 once every slot is known. */
export const DETECT_QUERY = 'detect';
/** Per-slot module hardware id, `rxhver(n) ?`. */
export const MODULE_HARDWARE_QUERY = 'rxhver';
