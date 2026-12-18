// The DR frame on the contract: its product, card, state and settings.
// Six receiver module slots. The card shows each linked transmitter as it
// reports itself; the frame also holds a set of transmitter settings per slot,
// edited here and sent to a transmitter on the key cable with "Send settings".
// The modules' own spectrum scan is shown as a spectrum view.

import { HttpError } from '@soundbase/plugin-shell';
import * as dr from '../models/dr.js';
import { DrDevice } from '../models/dr-device.js';
import { FakeDr } from '../fake/fake-dr.js';
import {
  X,
  MANUFACTURER,
  COMMON_STATE_KEYS,
  COMMON_DEVICE_KEYS,
  channelKeys,
  deviceKeys,
  channelNameRule,
  deviceLayout,
  perChannel,
  hhmm,
  chProp,
  devProp,
  clamp,
  snapKhz,
  valueReader,
  productId,
} from './common.js';

const KEY = 'dr';
const READY = '—';
const clockTime = () => new Date().toTimeString().slice(0, 5);
const readOnly = (id, label, key, value, extra = {}) => ({ id, access: 'readOnly', label, stateBinding: { key }, value, ...extra });

const PHASE = Object.freeze(['Normal', 'Inverted']);
const ROLLOFF = dr.TX_ROLLOFF_HZ.map((hz) => `${hz} Hz`);
const SAMPLE_RATE_LABELS = Object.freeze(['48 kHz', '96 kHz']);
const BAUD_LABELS = dr.BAUD_RATES.map(String);
const TRANSFER_OPTIONS = [READY, ...Object.keys(dr.TRANSFERS)];
const PAIR_IDS = ['output12', 'output34', 'output56'];

/** Staged transmitter settings: property id -> record field, how it is shown, how a value is taken. */
const STAGED = Object.freeze({
  txSetGain: { field: 'gain', show: (t) => t.gain, take: (v) => clamp(Math.round(v.num()), dr.TX_GAIN.min, dr.TX_GAIN.max) },
  txSetSwitch: { field: 'buttonType', show: (t) => dr.TX_BUTTON_TYPES[t.buttonType] ?? String(t.buttonType), take: (v) => v.option(dr.TX_BUTTON_TYPES) },
  txSetRolloff: { field: 'rolloff', show: (t) => ROLLOFF[t.rolloff] ?? String(t.rolloff), take: (v) => v.option(ROLLOFF) },
  txSetPhase: { field: 'phaseInverted', show: (t) => PHASE[t.phaseInverted ? 1 : 0], take: (v) => v.option(PHASE) === 1 },
  txSetBattery: { field: 'batteryType', show: (t) => dr.TX_BATTERY_TYPES[t.batteryType] ?? String(t.batteryType), take: (v) => v.option(dr.TX_BATTERY_TYPES) },
  txSetBatteryAlarm: {
    field: 'batteryAlarmMin',
    show: (t) => t.batteryAlarmMin ?? 0,
    take: (v) => {
      const min = clamp(Math.round(v.num()), 0, dr.TX_BATTERY_ALARM_MAX_MIN);
      return min === 0 ? null : min;
    },
  },
  txSetBacklight: { field: 'backlight', show: (t) => dr.TX_BACKLIGHT[t.backlight] ?? String(t.backlight), take: (v) => v.option(dr.TX_BACKLIGHT) },
  txSetAutoOn: { field: 'autoOn', show: (t) => t.autoOn, take: (v) => v.bool() },
  txSetPanelLock: { field: 'panelLock', show: (t) => t.panelLock, take: (v) => v.bool() },
});

/** Every block the modules come in, as one range: the widest a property can offer. */
const ALL_BLOCKS = (() => {
  const ranges = dr.BLOCKS.map((b) => dr.blockRange(b.block));
  return { minKhz: Math.min(...ranges.map((r) => r.minKhz)), maxKhz: Math.max(...ranges.map((r) => r.maxKhz)), stepKhz: dr.STEP_KHZ };
})();

const present = (mf, i) => mf?.present?.[i] ?? true;
const powered = (mf, i) => present(mf, i) && (mf?.powered?.[i] ?? true);
const live = (fast, mf, i) => powered(mf, i) && !!fast[i]?.link;
/** A linked transmitter that sends no battery reading reports 0 V: there is no level or warning to show. */
const metered = (fast, mf, i) => live(fast, mf, i) && fast[i].batteryVolts > 0;

function batteryWarning(f) {
  if (f.battCritical) return 'Critical';
  if (f.battLow) return 'Low';
  return 'OK';
}

/** The frequency a slot is tuned to: while it scans, the one it returns to. */
const tunedKhz = (rx, f) => (f?.scanning ? rx.storedFrequencyKhz : rx.frequencyKhz);

export function reportFast(emit, fast, mf, rx) {
  const now = Date.now();
  emit('meters', {
    timestamp: now,
    channels: Object.fromEntries(
      fast.map((f, i) => {
        if (!powered(mf, i)) return [i + 1, { txOn: false }];
        if (!live(fast, mf, i)) return [i + 1, { rf1: f.rfDbm, txOn: false, pllLocked: f.pllLock }];
        const muted = !!rx?.[i]?.mute;
        return [
          i + 1,
          {
            rf1: f.rfDbm,
            af: muted ? dr.AUDIO_FLOOR_DB : f.audioDb,
            afPeak: !muted && f.clip,
            div1: f.diversity === 1,
            div2: f.diversity === 2,
            txOn: true,
            pllLocked: f.pllLock,
          },
        ];
      }),
    ),
  });
  emit('battery', {
    timestamp: now,
    channels: Object.fromEntries(fast.map((f, i) => [i + 1, metered(fast, mf, i) ? { percent: f.batteryPercent, low: f.battLow || f.battCritical } : {}])),
  });
  emit(X('link'), perChannel(fast, (f, i) => live(fast, mf, i)));
  emit(X('antenna'), perChannel(fast, (f, i) => (live(fast, mf, i) ? ({ 1: 'A', 2: 'B' }[f.diversity] ?? '') : '')));
  emit(X('txMute'), perChannel(fast, (f, i) => live(fast, mf, i) && f.txMute));
  emit(X('keysMatch'), perChannel(fast, (f, i) => live(fast, mf, i) && f.keyValid));
  emit(X('batteryVolts'), perChannel(fast, (f, i) => (metered(fast, mf, i) ? f.batteryVolts.toFixed(1) : '')));
  emit(X('batteryTimer'), perChannel(fast, (f, i) => (live(fast, mf, i) ? hhmm(f.batteryTimerMin) : '')));
  emit(X('batteryWarning'), perChannel(fast, (f, i) => (metered(fast, mf, i) ? batteryWarning(f) : '')));
  emit(X('scanning'), perChannel(fast, (f) => f.scanning));
}

/** Receiver settings. Slots not read yet are left out of each map. */
export function reportRx(emit, rx, fast) {
  const slots = rx.map((r, i) => [i, r]).filter(([, r]) => r);
  const map = (fn) => ({ channels: Object.fromEntries(slots.map(([i, r]) => [i + 1, fn(r, i)])) });
  const tuned = slots.map(([i, r]) => [i + 1, tunedKhz(r, fast?.[i])]).filter(([, khz]) => khz != null);
  emit('frequency', { channels: Object.fromEntries(tuned.map(([ch, khz]) => [ch, khz / 1000])) });
  emit('channelName', map((r) => r.name));
  emit('mute', map((r) => r.mute));
  emit(X('block'), map((r) => (dr.blockRange(r.block) ? String(r.block) : '')));
  emit(X('smartNr'), map((r) => dr.SMART_NR[r.smartNr] ?? String(r.smartNr)));
  emit(X('phase'), map((r) => PHASE[r.phaseInverted ? 1 : 0]));
  emit(X('monitorMute'), map((r) => r.monitorMute));
}

/** Levels and slot state need both the frame page and the receiver pages. */
export function reportFrameSlots(emit, mf, rx) {
  const six = Array.from({ length: dr.CHANNELS }, (_, i) => i);
  emit(X('modulePresent'), perChannel(six, (i) => mf.present[i]));
  emit(X('powered'), perChannel(six, (i) => mf.present[i] && mf.powered[i]));
  emit(X('outputType'), perChannel(six, (i) => dr.OUTPUT_TYPES[mf.outputTypes[Math.floor(i / 2)]]));
  if (!rx) return;
  const slots = six.filter((i) => rx[i]);
  const map = (fn) => ({ channels: Object.fromEntries(slots.map((i) => [i + 1, fn(rx[i], i)])) });
  emit(X('audioLevel'), map((r, i) => dr.attnToLevel(dr.MAIN_LEVEL, mf.mainAttn[i], r.attnA)));
  emit(X('monitorLevel'), map((r, i) => dr.attnToLevel(dr.MONITOR_LEVEL, mf.monitorAttn[i], r.attnB)));
}

export function reportTx(emit, tx, fast, mf) {
  const show = (i) => !!tx[i] && live(fast ?? [], mf, i);
  emit(X('txName'), perChannel(tx, (t, i) => (show(i) ? t.name : '')));
  emit(X('txModel'), perChannel(tx, (t, i) => (show(i) ? t.model : '')));
  emit(X('txFirmware'), perChannel(tx, (t, i) => (show(i) ? t.version : '')));
  emit(X('txGain'), perChannel(tx, (t, i) => (show(i) ? t.gain : null)));
}

/** The frame's staged transmitter settings. Slots not read yet are left out. */
export function reportTxStaged(emit, staged) {
  const slots = staged.map((t, i) => [i, t]).filter(([, t]) => t);
  const map = (fn) => ({ channels: Object.fromEntries(slots.map(([i, t]) => [i + 1, fn(t)])) });
  emit(X('txSetName'), map((t) => t.name));
  for (const [id, spec] of Object.entries(STAGED)) emit(X(id), map(spec.show));
}

export function reportMf(emit, mf) {
  emit(X('ipAddress'), mf.ip);
  emit(X('macAddress'), mf.mac);
  emit(X('panelLock'), mf.panelLock);
  emit(X('lockLevel'), mf.lockLevel);
  emit(X('lcdBacklight'), dr.backlightLabel(mf.backlight));
  emit(X('antennaPower'), dr.ANTENNA_POWER[mf.antennaPower]);
  emit(X('audioOutputs'), mf.outputTypes.map((t, k) => `${k * 2 + 1}/${k * 2 + 2} ${dr.OUTPUT_TYPES[t]}`).join(', '));
  PAIR_IDS.forEach((id, k) => emit(X(id), dr.OUTPUT_TYPES[mf.outputTypes[k]]));
  emit(X('aesSampleRate'), mf.sampleRate);
  emit(X('sampleRate'), SAMPLE_RATE_LABELS[mf.sampleRate === 96_000 ? 1 : 0]);
  emit(X('aesClock'), dr.CLOCK_SOURCES[mf.localClock ? 0 : 1]);
  emit(X('clockTermination'), mf.clockTermination);
  emit(X('externalClock'), mf.externalClockPresent);
  emit(X('txDocked'), mf.transmitterDocked);
  emit(X('baud'), String(mf.baud));
  emit(X('dhcp'), mf.dhcp);
  emit(X('netmask'), mf.netmask);
  emit(X('gateway'), mf.gateway);
  emit(X('tcpPort'), mf.tcpPort);
}

const reportDescription = (emit, text) => emit('deviceName', text ?? '');

const CHANNEL_KEYS = [
  'link', 'txName', 'batteryVolts', 'batteryTimer', 'batteryWarning', 'txMute', 'keysMatch', 'powered', 'audioLevel', 'smartNr', 'phase', 'antenna', 'scanning',
  'block', 'monitorLevel', 'monitorMute', 'modulePresent', 'outputType', 'txModel', 'txFirmware', 'txGain',
  'txSetName', ...Object.keys(STAGED), 'txTransfer', 'txTransferResult',
];
const DEVICE_KEYS = ['antennaPower', 'audioOutputs', 'aesSampleRate', 'aesClock', 'lockLevel', 'lcdBacklight', ...PAIR_IDS, 'sampleRate', 'clockTermination', 'externalClock',
  'txDocked', 'baud', 'dhcp', 'netmask', 'gateway', 'tcpPort', 'allowScan'];

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: KEY, name: 'DR', displayName: 'Lectrosonics DR' },
  family: { id: 'lectrosonics-dsw', name: 'DSW' },
  capabilities: { meters: true, name: true, frequency: true, mute: true, battery: true, spectrumAnalyzer: true },
  traits: { isReceiver: true, isRackDevice: true, channelCount: dr.CHANNELS },
  channelName: channelNameRule(dr.NAME_BYTES),
  layout: {
    meterStyle: 'bar',
    channel: [
      { type: 'meter', bind: 'meters.rf1', metric: 'RF_LEVEL', label: 'RF' },
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'Audio' },

      { type: 'indicator', bind: X('link'), label: 'Link', tone: 'success' },
      { type: 'value', bind: X('antenna'), label: 'Antenna', format: 'text' },
      { type: 'indicator', bind: 'mute', label: 'Mute', tone: 'warning' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz' },
      { type: 'battery', bind: 'battery', label: 'Battery' },
      { type: 'value', bind: X('txName'), label: 'Transmitter', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryVolts'), label: 'Battery voltage', unit: 'V', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryTimer'), label: 'Battery timer', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryWarning'), label: 'Battery', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('txMute'), label: 'Transmitter muted', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('keysMatch'), label: 'Keys match', tone: 'success', region: 'detail' },
      { type: 'value', bind: X('txModel'), label: 'Transmitter model', format: 'text', region: 'detail' },
      { type: 'value', bind: X('txFirmware'), label: 'Transmitter firmware', format: 'text', region: 'detail' },
      { type: 'value', bind: X('txGain'), label: 'Transmitter gain', unit: 'dB', format: 'integer', region: 'detail' },
      { type: 'value', bind: X('block'), label: 'Block', format: 'text', region: 'detail' },
      { type: 'value', bind: X('audioLevel'), label: 'Output level', unit: 'dBu', format: 'integer', region: 'detail' },
      { type: 'value', bind: X('outputType'), label: 'Output', format: 'text', region: 'detail' },
      { type: 'value', bind: X('monitorLevel'), label: 'Monitor level', unit: 'dB', format: 'integer', region: 'detail' },
      { type: 'indicator', bind: X('monitorMute'), label: 'Monitor muted', tone: 'warning', region: 'detail' },
      { type: 'value', bind: X('smartNr'), label: 'SmartNR', format: 'text', region: 'detail' },
      { type: 'value', bind: X('phase'), label: 'Phase', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('powered'), label: 'Module powered', tone: 'success', region: 'detail' },
      { type: 'indicator', bind: X('modulePresent'), label: 'Module fitted', tone: 'success', region: 'detail' },
      { type: 'indicator', bind: X('scanning'), label: 'Scanning', tone: 'warning', region: 'detail' },
    ],
    device: deviceLayout([
      { type: 'indicator', bind: X('panelLock'), label: 'Panel locked', tone: 'warning' },
      { type: 'value', bind: X('antennaPower'), label: 'Antenna power', format: 'text' },
      { type: 'value', bind: X('audioOutputs'), label: 'Outputs', format: 'text' },
    ]),
  },
};

/** The tuning range a frequency descriptor offers: the blocks of the fitted modules, else every block. */
function tuningRange(d) {
  const ranges = (d?.state?.rx ?? []).map((r, i) => (r && present(d.state.mf, i) ? dr.blockRange(r.block) : null)).filter(Boolean);
  if (!ranges.length) return ALL_BLOCKS;
  return { minKhz: Math.min(...ranges.map((r) => r.minKhz)), maxKhz: Math.max(...ranges.map((r) => r.maxKhz)), stepKhz: dr.STEP_KHZ };
}

/** Every block a module comes in: the scan range before a unit is known. */
const ALL_SCAN = dr.scanSpan(dr.BLOCKS.map((b) => b.block));

/** Refuse a transfer the frame cannot make now, with what to do about it. */
async function checkTransfer(d, ch, action) {
  const mf = await d.fresh(dr.POLLS.mf, 'mf');
  if (!mf.present[ch - 1]) throw new HttpError(409, 'not_offered', `slot ${ch} has no receiver module`);
  if (!mf.powered[ch - 1]) throw new HttpError(409, 'not_offered', `the module in slot ${ch} is powered off: power it first`);
  if (action === 'Get settings from transmitter') {
    if (!d.state.fast?.[ch - 1]?.link) throw new HttpError(409, 'not_offered', `no transmitter is linked to slot ${ch}: turn the transmitter fully on (RF on), tuned to this receiver`);
  } else if (!mf.transmitterDocked) {
    throw new HttpError(409, 'not_offered', `no transmitter is on the key cable: connect it to the KEY port on the front of the DR, then ${action.toLowerCase()} again`);
  }
}

function reportLevels(emit, d, { mf, rx }) {
  reportMf(emit, mf);
  reportFrameSlots(emit, mf, rx);
  reportRx(emit, rx, d.state.fast);
}

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: dr.IDS,
  model: dr.MODEL,
  channels: dr.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys(...DEVICE_KEYS)],
  },

  /** The modules' own scan: every powered module sweeps its block and is off air meanwhile. */
  scan: {
    geometry: (unit) => unit?.scanGeometry?.() ?? ALL_SCAN,
    sweepTimeMs: 20_000,
    start: async (d) => {
      if (!d.scanSlots().length) throw new HttpError(409, 'not_offered', 'no module of the DR can scan: fit and power a receiver module first');
      await d.startScan();
    },
    stop: (d) => d.stopScan(),
    read: (d) => d.readScan(),
  },

  createDevice: ({ host, port }) => new DrDevice({ host, port }),
  createSimulator: () => new FakeDr(),

  subscribe(d, emit) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.mf, d.state.rx));
    d.on('rx', (rx) => {
      reportRx(emit, rx, d.state.fast);
      if (d.state.mf) reportFrameSlots(emit, d.state.mf, rx);
    });
    d.on('tx', (tx) => reportTx(emit, tx, d.state.fast, d.state.mf));
    d.on('txStaged', (staged) => reportTxStaged(emit, staged));
    d.on('mf', (mf) => {
      reportMf(emit, mf);
      reportFrameSlots(emit, mf, d.state.rx);
    });
    d.on('description', (text) => reportDescription(emit, text));
  },

  reportAll(d, emit) {
    const { fast, rx, tx, txStaged, mf, description } = d.state;
    reportDescription(emit, description);
    if (rx) reportRx(emit, rx, fast);
    if (mf) {
      reportMf(emit, mf);
      reportFrameSlots(emit, mf, rx);
    }
    if (fast) reportFast(emit, fast, mf, rx);
    if (tx) reportTx(emit, tx, fast, mf);
    if (txStaged) reportTxStaged(emit, txStaged);
    emit(X('txTransfer'), perChannel(Array.from({ length: dr.CHANNELS }), () => READY));
    emit(X('txTransferResult'), perChannel(Array.from({ length: dr.CHANNELS }), () => ''));
  },

  propertyGroups: [
    { id: 'receiver', label: 'Receiver', collapsed: true },
    { id: 'audio', label: 'Audio', collapsed: true },
    { id: 'transmitter', label: 'Transmitter settings (sent with Send settings)', collapsed: true },
    { id: 'transfer', label: 'Transmitter transfer', collapsed: true },
    { id: 'outputs', label: 'Outputs', collapsed: true },
    { id: 'scan', label: 'Scan', collapsed: true },
    { id: 'frontPanel', label: 'Front panel', collapsed: true },
    { id: 'frame', label: 'Frame', collapsed: true },
    { id: 'network', label: 'Network', collapsed: true },
  ],

  properties(d) {
    const t = tuningRange(d);
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: dr.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Receiver name', { type: 'string', maxLength: dr.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: t.minKhz / 1000, max: t.maxKhz / 1000, step: dr.STEP_KHZ / 1000, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute output', { type: 'boolean' }, 'mute'),
      chProp('powered', 'Module powered', { type: 'boolean' }, X('powered'), { group: 'receiver' }),
      chProp('smartNr', 'SmartNR', { type: 'enum', options: [...dr.SMART_NR] }, X('smartNr'), { group: 'receiver' }),
      chProp('phase', 'Output phase', { type: 'enum', options: [...PHASE] }, X('phase'), { group: 'receiver' }),
      chProp('audioLevel', 'Output level', { type: 'number', min: dr.MAIN_LEVEL.min, max: dr.MAIN_LEVEL.max, step: 1, unit: 'dBu' }, X('audioLevel'), { group: 'audio' }),
      chProp('monitorLevel', 'Headphone level', { type: 'number', min: dr.MONITOR_LEVEL.min, max: dr.MONITOR_LEVEL.max, step: 1, unit: 'dB' }, X('monitorLevel'), { group: 'audio' }),
      chProp('monitorMute', 'Mute in headphones', { type: 'boolean' }, X('monitorMute'), { group: 'audio' }),
      // the settings the frame holds for this slot's transmitter
      chProp('txSetName', 'Transmitter name', { type: 'string', maxLength: dr.NAME_BYTES }, X('txSetName'), { group: 'transmitter' }),
      chProp('txSetGain', 'Input gain', { type: 'number', min: dr.TX_GAIN.min, max: dr.TX_GAIN.max, step: 1, unit: 'dB' }, X('txSetGain'), { group: 'transmitter' }),
      chProp('txSetSwitch', 'Programmable switch', { type: 'enum', options: [...dr.TX_BUTTON_TYPES] }, X('txSetSwitch'), { group: 'transmitter' }),
      chProp('txSetRolloff', 'Low-frequency rolloff', { type: 'enum', options: ROLLOFF }, X('txSetRolloff'), { group: 'transmitter' }),
      chProp('txSetPhase', 'Audio phase', { type: 'enum', options: [...PHASE] }, X('txSetPhase'), { group: 'transmitter' }),
      chProp('txSetBattery', 'Battery type', { type: 'enum', options: [...dr.TX_BATTERY_TYPES] }, X('txSetBattery'), { group: 'transmitter' }),
      chProp('txSetBatteryAlarm', 'Battery timer alarm (0 = off)', { type: 'number', min: 0, max: dr.TX_BATTERY_ALARM_MAX_MIN, step: 1, unit: 'min' }, X('txSetBatteryAlarm'), { group: 'transmitter' }),
      chProp('txSetBacklight', 'Backlight', { type: 'enum', options: [...dr.TX_BACKLIGHT] }, X('txSetBacklight'), { group: 'transmitter' }),
      chProp('txSetAutoOn', 'Auto on', { type: 'boolean' }, X('txSetAutoOn'), { group: 'transmitter' }),
      chProp('txSetPanelLock', 'Lock the keypad', { type: 'boolean' }, X('txSetPanelLock'), { group: 'transmitter' }),
      // transfers with this slot's transmitter
      chProp('txTransfer', 'Transfer (key cable to the KEY port)', { type: 'enum', options: TRANSFER_OPTIONS }, X('txTransfer'), { group: 'transfer' }),
      { ...readOnly('txTransferResult', 'Last transfer', X('txTransferResult'), { type: 'string' }), scope: 'channel', group: 'transfer' },
      { ...readOnly('txDocked', 'Transmitter on the key cable', X('txDocked'), { type: 'boolean' }), scope: 'device', group: 'transfer' },
      // outputs
      ...PAIR_IDS.map((id, k) => devProp(id, `Outputs ${k * 2 + 1}/${k * 2 + 2}`, { type: 'enum', options: [...dr.OUTPUT_TYPES] }, X(id), { group: 'outputs' })),
      devProp('sampleRate', 'AES sample rate', { type: 'enum', options: [...SAMPLE_RATE_LABELS] }, X('sampleRate'), { group: 'outputs' }),
      devProp('aesClock', 'Word clock', { type: 'enum', options: [...dr.CLOCK_SOURCES] }, X('aesClock'), { group: 'outputs' }),
      devProp('clockTermination', 'Terminate the word clock input', { type: 'boolean' }, X('clockTermination'), { group: 'outputs' }),
      { ...readOnly('externalClock', 'External clock present', X('externalClock'), { type: 'boolean' }), scope: 'device', group: 'outputs' },
      // scan: the modules' own spectrum scan, which takes them off air
      devProp('allowScan', 'Allow scanning (every powered module stops receiving while a scan runs)', { type: 'boolean' }, X('allowScan'), { group: 'scan' }),
      // front panel
      devProp('panelLock', 'Front panel lock', { type: 'boolean' }, X('panelLock'), { group: 'frontPanel' }),
      devProp('lockLevel', 'Lock type', { type: 'enum', options: [...dr.LOCK_LEVELS] }, X('lockLevel'), { group: 'frontPanel' }),
      devProp('lcdBacklight', 'LCD backlight', { type: 'enum', options: [...dr.BACKLIGHT_LEVELS] }, X('lcdBacklight'), { group: 'frontPanel' }),
      // the frame
      devProp('antennaPower', 'Antenna power', { type: 'enum', options: [...dr.ANTENNA_POWER] }, X('antennaPower'), { group: 'frame' }),
      devProp('baud', 'RS-232 baud rate', { type: 'enum', options: BAUD_LABELS }, X('baud'), { group: 'frame' }),
      // network: shown, not changed here
      { ...readOnly('dhcp', 'DHCP', X('dhcp'), { type: 'boolean' }), scope: 'device', group: 'network' },
      { ...readOnly('ipAddress', 'IP address', X('ipAddress'), { type: 'string', format: 'ipv4' }), scope: 'device', group: 'network' },
      { ...readOnly('netmask', 'Netmask', X('netmask'), { type: 'string', format: 'subnetMask' }), scope: 'device', group: 'network' },
      { ...readOnly('gateway', 'Default gateway', X('gateway'), { type: 'string', format: 'ipv4' }), scope: 'device', group: 'network' },
      { ...readOnly('tcpPort', 'TCP port', X('tcpPort'), { type: 'number' }), scope: 'device', group: 'network' },
      { ...readOnly('macAddress', 'MAC address', X('macAddress'), { type: 'string' }), scope: 'device', group: 'network' },
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, dr.CHANNELS);
    const frame = async (field, value, index) => {
      const mf = await d.setFrame(field, value, index);
      reportMf(emit, mf);
      reportFrameSlots(emit, mf, d.state.rx);
    };
    const staged = STAGED[command.propertyId];
    if (staged) {
      const ch = v.channel();
      return reportTxStaged(emit, await d.setTxStaged(ch, staged.field, staged.take(v)));
    }
    const pair = PAIR_IDS.indexOf(command.propertyId);
    if (pair >= 0) return frame('outputType', v.option(dr.OUTPUT_TYPES), pair + 1);
    switch (command.propertyId) {
      case 'smartNr': {
        const ch = v.channel();
        return reportRx(emit, await d.setRx(ch, 'smartNr', v.option(dr.SMART_NR)), d.state.fast);
      }
      case 'phase': {
        const ch = v.channel();
        return reportRx(emit, await d.setRx(ch, 'phaseInverted', v.option(PHASE) === 1), d.state.fast);
      }
      case 'monitorMute': {
        const ch = v.channel();
        return reportRx(emit, await d.setRx(ch, 'monitorMute', v.bool()), d.state.fast);
      }
      case 'txSetName': {
        const ch = v.channel();
        return reportTxStaged(emit, await d.setTxName(ch, v.text()));
      }
      case 'txTransfer': {
        const ch = v.channel();
        const action = TRANSFER_OPTIONS[v.option(TRANSFER_OPTIONS)];
        if (action === READY) return undefined;
        await checkTransfer(d, ch, action);
        const ok = await d.transfer(ch, action);
        if (d.state.txStaged) reportTxStaged(emit, d.state.txStaged);
        if (d.state.tx) reportTx(emit, d.state.tx, d.state.fast, d.state.mf);
        emit(X('txTransfer'), { channels: { [ch]: READY } });
        emit(X('txTransferResult'), { channels: { [ch]: `${action}: ${ok ? 'done' : 'failed'} ${clockTime()}` } });
        if (!ok) {
          const how = action === 'Get settings from transmitter' ? 'keep the transmitter on and linked' : 'check the key cable at both ends';
          throw new HttpError(409, 'transfer_failed', `${action} on slot ${ch} failed: ${how} and try again`);
        }
        return undefined;
      }
      case 'sampleRate':
        return frame('sampleRate', dr.SAMPLE_RATES[v.option(SAMPLE_RATE_LABELS)]);
      case 'aesClock':
        return frame('localClock', v.option(dr.CLOCK_SOURCES) === 0);
      case 'clockTermination':
        return frame('clockTermination', v.bool());
      case 'panelLock':
        return frame('panelLock', v.bool());
      case 'lockLevel':
        return frame('lockLevel', v.option(dr.LOCK_LEVELS));
      case 'lcdBacklight':
        return frame('backlight', dr.backlightValue(dr.BACKLIGHT_LEVELS[v.option(dr.BACKLIGHT_LEVELS)]));
      case 'antennaPower':
        return frame('antennaPower', v.option(dr.ANTENNA_POWER));
      case 'baud':
        return frame('baud', dr.BAUD_RATES[v.option(BAUD_LABELS)]);
      case 'deviceName':
        return reportDescription(emit, await d.setDescription(v.text()));
      case 'channelName': {
        const ch = v.channel();
        return reportRx(emit, await d.setName(ch, v.text()), d.state.fast);
      }
      case 'frequency': {
        const ch = v.channel();
        const mhz = v.num();
        const rx = await d.rxOf(ch);
        const range = dr.blockRange(rx.block) ?? ALL_BLOCKS;
        return reportRx(emit, await d.setFrequency(ch, snapKhz(mhz * 1000, range)), d.state.fast);
      }
      case 'mute': {
        const ch = v.channel();
        return reportRx(emit, await d.setMute(ch, v.bool()), d.state.fast);
      }
      case 'powered': {
        const ch = v.channel();
        const mf = await d.setPowered(ch, v.bool());
        reportMf(emit, mf);
        return reportFrameSlots(emit, mf, d.state.rx);
      }
      case 'audioLevel': {
        const ch = v.channel();
        const level = clamp(Math.round(v.num()), dr.MAIN_LEVEL.min, dr.MAIN_LEVEL.max);
        return reportLevels(emit, d, await d.setMainLevel(ch, level));
      }
      case 'monitorLevel': {
        const ch = v.channel();
        const level = clamp(Math.round(v.num()), dr.MONITOR_LEVEL.min, dr.MONITOR_LEVEL.max);
        return reportLevels(emit, d, await d.setMonitorLevel(ch, level));
      }
      default:
        throw v.unknown();
    }
  },
};
