// DSQD / DSQD-AES3: four-channel digital receiver, controlled over TCP.
//
// Every poll page starts with the same fast block (31 bytes per channel),
// followed by the block for the poll that was asked for:
//
//   pollrx   receiver settings      38 bytes per channel
//   polltx   transmitter settings   2 x 39 bytes per channel (live, staged)
//   pollmf   the frame itself       58 bytes
//   pollug   user groups U..X       4 x 32 frequencies (25 kHz units) + 4 names
//   polltt   test tones             1 byte (ERROR on firmware without them)
//
// All multi-byte fields are little-endian except the user-group frequencies.

import { HexReader } from '../lecnet/hex.js';

export const MODEL = 'DSQD';
export const IDS = Object.freeze(['DSQD', 'DSQD/AES3']);
/** Every channel leaves on its analog XLR and, at the same time, on the unit's digital output: Dante, or AES3 on the DSQD/AES3. */
export const outputsOf = (model) => (/AES3/i.test(String(model ?? '')) ? 'Analog + AES3' : 'Analog + Dante');
export const CHANNELS = 4;

export const FAST_BYTES = 31;
export const RX_BYTES = 38;
export const TX_SLOT_BYTES = 39;
export const MF_BYTES = 58;
export const UG_GROUPS = 4;
export const UG_SLOTS = 32;
export const UG_NAME_BYTES = 8;
export const NAME_BYTES = 15;
export const DESC_BYTES = 30;
export const BLOCK_BYTES = 4;
/** User-group entries are stored in 25 kHz units. */
export const UG_STEP_KHZ = 25;

/** RSSI arrives in quarter-dBuV steps; 0 dBuV is -107 dBm. */
export const rssiToDbm = (raw) => raw / 4 - 107;
/** Audio arrives in half-dB steps, 0 = full scale. */
export const halfDb = (raw) => raw / 2;

/** Compatibility (receiver) modes: wire code -> label. */
export const COMPAT_MODES = Object.freeze([
  { code: 0, label: 'D2 (Digital)' },
  { code: 1, label: 'Duet Ch 1' },
  { code: 2, label: 'Duet Ch 2' },
  { code: 3, label: 'NA Hybrid' },
  { code: 4, label: 'EU Hybrid' },
  { code: 5, label: 'NU Hybrid' },
  { code: 6, label: 'JA Hybrid' },
  { code: 9, label: 'DCHX Left' },
  { code: 10, label: 'DCHX Right' },
  { code: 11, label: 'HDM' },
]);
export const compatLabel = (code) => COMPAT_MODES.find((m) => m.code === code)?.label ?? `Mode ${code}`;
export const compatCode = (label) => COMPAT_MODES.find((m) => m.label === label)?.code;
/** Hybrid modes: the transmitter's narrow block matters and the tx block is sent with it. */
export const isHybrid = (code) => code >= 3 && code <= 6;

export const SMART_NR = Object.freeze(['Off', 'Normal', 'High']);

/**
 * Transmitter battery types. In a hybrid mode the receiver holds the type
 * (`txbatt`), because a hybrid transmitter does not report it and the level
 * is read from the voltage; in digital mode the transmitter reports its own.
 */
export const BATTERY_TYPES = Object.freeze(['AA Alkaline', 'AA Lithium', '9V Alkaline', '9V Lithium', 'LB-50 Lithium']);
/** The digital modes: D2, DCHX left and right, HDM. */
export const isDigital = (code) => [0, 9, 10, 11].includes(code);
/** Talkback is carried in the digital and hybrid modes (not in Duet). */
export const talkbackAvailable = (code) => isDigital(code) || isHybrid(code);

/**
 * Diversity modes, set for a pair of channels (1+2, 3+4) and held by the first
 * channel of the pair: 0 switched, 1 vector (ratio on first-generation
 * hardware, which reports hardware version DSQD-0), 2 frequency diversity.
 * In vector/ratio mode the two channels of the pair work as one receiver.
 */
export const DIVERSITY_SWITCHED = 0;
export const DIVERSITY_COMBINED = 1;
export const DIVERSITY_FREQUENCY = 2;
export const vectorSupported = (hardware) => String(hardware ?? '').trim().toUpperCase() !== 'DSQD-0';
export const diversityModes = (hardware) => Object.freeze(['Switched', vectorSupported(hardware) ? 'Vector' : 'Ratio', 'Frequency']);
/** The first channel (1-based) of the pair that channel `ch` belongs to. */
export const pairLeader = (ch) => (Math.ceil(ch / 2) - 1) * 2 + 1;
export const GROUP_TUNING = Object.freeze(['Off', 'U', 'V', 'W', 'X']);
export const BATTERY_WARNING = Object.freeze(['OK', 'Low', 'Critical', 'Timer']);
export const PHANTOM_POWER = Object.freeze(['Off', 'Antenna A', 'Antenna B', 'Both']);

/** Receiver audio output level, dB. */
export const AUDIO_LEVEL = Object.freeze({ min: -35, max: 8 });
/** Tuning range and step, kHz (470.100-614.375 MHz). */
export const TUNING = Object.freeze({ minKhz: 470_100, maxKhz: 614_375, stepKhz: 25 });
/** The NA locale stops short of the 608-614 MHz radio astronomy band; EU tunes the whole range. */
export const tuningFor = (locale) => (String(locale ?? '').toUpperCase().startsWith('EU') ? TUNING : Object.freeze({ ...TUNING, maxKhz: 607_950 }));

/** Front panel. */
export const LCD_BRIGHTNESS = Object.freeze(['100%', '75%', '50%', '25%']);
export const LCD_TIMEOUT = Object.freeze(['Always on', '30 seconds', '5 minutes']);
/** Antenna bias (DC) power on the antenna inputs. */
export const ANTENNA_POWER = Object.freeze(['Off', 'Antenna A', 'Antenna B', 'Both']);
/** Encryption key types, least to most secure. Keys apply in the digital modes. */
export const KEY_TYPES = Object.freeze(['Universal', 'Shared', 'Standard', 'Volatile']);

/**
 * Transmitter battery timer alert, minutes. The unit holds minutes - 1; the
 * value for "off" is the timer's maximum, 100 hours on current firmware and
 * 10 hours before it.
 */
export const alertOffValue = (maxHours) => maxHours * 60 - 1;
export const alertToWire = (minutes) => minutes - 1;
export const alertFromWire = (wire, maxHours) => (wire >= alertOffValue(maxHours) ? null : wire + 1);

/** Infrared transfers to a transmitter held to the front-panel IR port. */
export const IR_ACTIONS = Object.freeze({
  'Send frequency': (ch) => `txsendfreq(${ch})`,
  'Send all': (ch) => `txsendset(${ch})`,
  'Get all': (ch) => `txgetset(${ch})`,
});
/** Send all and Get all need a digital transmitter: two-way IR. */
export const irActionsFor = (compat) => (isDigital(compat) ? Object.keys(IR_ACTIONS) : ['Send frequency']);

/** User groups: up to 32 frequencies each, written in 25 kHz units, big-endian, FFFF for an empty slot. */
export const UG_NAME_MAX = 8;
export const groupWire = (khzList) => {
  const out = Buffer.alloc(UG_SLOTS * 2, 0xff);
  khzList.slice(0, UG_SLOTS).forEach((khz, i) => out.writeUInt16BE(khz / UG_STEP_KHZ, i * 2));
  return out.toString('hex').toUpperCase();
};

export const POLLS = Object.freeze({
  tt: 'polltt',
  rx: 'pollrx',
  tx: 'polltx',
  mf: 'pollmf',
  ug: 'pollug',
});

/** Bytes after the fast block, per poll. */
export const BODY_BYTES = Object.freeze({
  polltt: 1,
  pollrx: RX_BYTES * CHANNELS,
  polltx: TX_SLOT_BYTES * 2 * CHANNELS,
  pollmf: MF_BYTES,
  pollug: UG_GROUPS * UG_SLOTS * 2 + UG_GROUPS * UG_NAME_BYTES,
});

export const pageBytes = (poll) => FAST_BYTES * CHANNELS + BODY_BYTES[poll];

/**
 * Scan. All four receivers scan together (none of them receives audio
 * meanwhile) across the whole band plus 1 MHz either side, one byte per
 * 100 kHz point, read back in four pages: `pollsd(offset,width)? $` returns
 * the fast block and `width` level bytes from `offset`. dBm = byte / 4 - 107.
 */
/** The A1B1 band the DSQD covers: 470.100 MHz and 144.3 MHz wide. */
export const BAND_WIDTH_KHZ = 144_300;
export const SCAN = Object.freeze({ startKhz: TUNING.minKhz - 1000, stepKhz: 100, points: (BAND_WIDTH_KHZ + 2000) / 100, pages: 4 });
export const scanPages = () => {
  const size = Math.ceil(SCAN.points / SCAN.pages);
  return Array.from({ length: SCAN.pages }, (_, i) => ({ offset: i * size, width: Math.min(size, SCAN.points - i * size) }));
};
export const scanLevelDbm = (byte) => byte / 4 - 107;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseFast(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const s1 = r.u8();
    const s2 = r.u8();
    r.skip(1);
    const rssi = r.u16le();
    const audioPeak = r.s8();
    const audio = r.s8();
    const battPct = r.u8();
    const battTenths = r.u8();
    const battTimerMin = r.u16le();
    const battMv = r.u8();
    const evm = r.u8();
    r.pos = start + FAST_BYTES;
    const warn = (s1 >> 5) & 7;
    out.push({
      pllLock: !!(s1 & 0x01),
      link: !!(s1 & 0x02),
      keysMatch: !!(s1 & 0x04),
      unsquelched: !!(s1 & 0x08),
      antennaA: !!(s1 & 0x10),
      battLow: !!(warn & 1),
      battCritical: !!(warn & 2),
      battTimerExpired: !!(warn & 4),
      talkbackActive: !!(s2 & 0x01),
      txMute: !!(s2 & 0x02),
      scanning: !!(s2 & 0x04),
      rssiRaw: rssi,
      rfDbm: rssiToDbm(rssi),
      audioPeakDb: halfDb(audioPeak),
      audioDb: halfDb(audio),
      batteryPercent: battPct,
      batteryVolts: Math.round(battTenths * 100 + battMv) / 1000,
      batteryTimerMin: battTimerMin,
      evm: !!(evm & 1),
    });
  }
  return out;
}

function parseRx(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const start = r.pos;
    const f = r.u8();
    const rx = {
      powered: !!(f & 0x01),
      phaseInverted: !!(f & 0x02),
      mute: !!(f & 0x04),
      talkback: !!(f & 0x08),
      talkbackOutput: ((f >> 4) & 3) + 1,
      groupTuning: r.u8(),
      name: r.str(NAME_BYTES),
      compat: r.u8(),
      frequencyKhz: r.s32le(),
      frequencyRtKhz: r.s32le(),
      audioLevel: r.s8(),
      smartNr: r.u8(),
      pilotBlock: r.u16le(),
      pilotBlockRt: r.u16le(),
      diversity: r.u8(),
    };
    r.pos = start + RX_BYTES;
    out.push(rx);
  }
  return out;
}

function parseTxSlot(r) {
  const start = r.pos;
  const f = r.u8();
  r.skip(1);
  const tx = {
    rfOn: !!(f & 0x01),
    phaseInverted: !!(f & 0x02),
    autoOn: !!(f & 0x04),
    panelLock: !!(f & 0x08),
    stepKhz: f & 0x10 ? 25 : 100,
    hasKey: !!(f & 0x20),
    keyStored: !!(f & 0x40),
    useRxName: !!(f & 0x80),
    name: r.str(NAME_BYTES),
    type: r.u8(),
    block: r.str(BLOCK_BYTES).trim(),
    batteryType: r.u8(),
    batteryAlertMin: r.u16le(),
    buttonType: r.u8(),
    gain: (() => {
      const g = r.u8();
      return g === 255 ? null : g > 192 ? g - 192 : g;
    })(),
    lowCut: r.u8(),
    backlight: r.u8(),
  };
  const ver = r.u8();
  const minor = r.u8();
  tx.version = ver & 1 ? `${String((ver >> 1) & 0x7f).padStart(2, '0')}.${String(minor).padStart(2, '0')}` : null;
  r.pos = start + TX_SLOT_BYTES;
  return tx;
}

function parseTx(r) {
  const out = [];
  for (let i = 0; i < CHANNELS; i++) {
    const live = parseTxSlot(r);
    const staged = parseTxSlot(r);
    if (live.version == null) delete live.version;
    delete staged.version;
    out.push({ live, staged });
  }
  return out;
}

function parseMf(r) {
  const f = r.u8();
  const mf = {
    panelLock: !!(f & 0x01),
    dhcp: !!(f & 0x02),
    rxHasKey: !!(f & 0x04),
    rxKeyStored: !!(f & 0x08),
    phantomPower: (f >> 4) & 3,
    testTonesAvailable: !!(f & 0x40),
    keyPolicy: r.u8(),
    description: r.str(DESC_BYTES),
    backlight: r.u8(),
    ip: r.dotted(4),
    netmask: r.dotted(4),
    gateway: r.dotted(4),
    mac: r.hexBytes(6),
    tcpPort: r.u16le(),
  };
  r.skip(2);
  mf.lcdTimeout = r.u8();
  mf.groupCounter = r.remaining >= 2 ? r.s16le() : null;
  return mf;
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

function parseTt(r) {
  const b = r.u8();
  return Array.from({ length: CHANNELS }, (_, i) => !!((b >> i) & 1));
}

const BODY_PARSERS = { pollrx: parseRx, polltx: parseTx, pollmf: parseMf, pollug: parseUg, polltt: parseTt };

/**
 * Parse one page. Returns `{ fast, body }`; `body` is null when the page has
 * the fast block only. A page shorter than its layout throws.
 */
export function parsePage(poll, hex) {
  const r = new HexReader(hex);
  const fast = parseFast(r);
  const parser = BODY_PARSERS[poll];
  if (!parser || r.remaining === 0) return { fast, body: null };
  return { fast, body: parser(r) };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Set commands this model accepts one channel at a time, `name(ch)=value`.
 * Settings the unit only takes for all channels at once (`name(*)={a,b,c,d}`)
 * are in ARRAY_COMMANDS; the caller fills the untouched channels with their
 * current values.
 */
export const CHANNEL_COMMANDS = Object.freeze({
  frequencyKhz: 'rxfreq',
  mute: 'rxmute',
  powered: 'rxpwr',
  phaseInverted: 'rxphase',
  smartNr: 'rxsmartnr',
  name: 'rxname',
  txName: 'txname',
  txBlock: 'txblock',
  txBatteryType: 'txbatt',
  testTone: 'rxtone',
});

export const ARRAY_COMMANDS = Object.freeze({
  audioLevel: 'rxalevel',
  compat: 'rxmode',
  groupTuning: 'rxgrptun',
  talkback: 'rxtben',
  talkbackOutput: 'rxtboutch',
  txStepKhz: 'txstepsize',
});

export const FRAME_COMMANDS = Object.freeze({
  description: 'desc',
  scan: 'scan',
});
