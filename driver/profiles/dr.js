// The DR frame on the contract: its product, card, state and settings.
// Six receiver module slots; transmitter details are shown as the linked
// transmitter reports them and are not written from here.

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
  emit(X('phase'), map((r) => (r.phaseInverted ? 'Inverted' : 'Normal')));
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

export function reportMf(emit, mf) {
  emit(X('ipAddress'), mf.ip);
  emit(X('macAddress'), mf.mac);
  emit(X('panelLock'), mf.panelLock);
  emit(X('antennaPower'), dr.ANTENNA_POWER[mf.antennaPower]);
  emit(X('audioOutputs'), mf.outputTypes.map((t, k) => `${k * 2 + 1}/${k * 2 + 2} ${dr.OUTPUT_TYPES[t]}`).join(', '));
  emit(X('aesSampleRate'), mf.sampleRate);
  emit(X('aesClock'), mf.localClock ? 'Local' : 'External');
}

const reportDescription = (emit, text) => emit('deviceName', text ?? '');

const CHANNEL_KEYS = [
  'link', 'txName', 'batteryVolts', 'batteryTimer', 'batteryWarning', 'txMute', 'keysMatch', 'powered', 'audioLevel', 'smartNr', 'phase', 'antenna', 'scanning',
  'block', 'monitorLevel', 'monitorMute', 'modulePresent', 'outputType', 'txModel', 'txFirmware', 'txGain',
];
const DEVICE_KEYS = ['antennaPower', 'audioOutputs', 'aesSampleRate', 'aesClock'];

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: KEY, name: 'DR', displayName: 'Lectrosonics DR' },
  family: { id: 'lectrosonics-dsw', name: 'DSW' },
  capabilities: { meters: true, name: true, frequency: true, mute: true, battery: true },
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

  createDevice: ({ host, port }) => new DrDevice({ host, port }),
  createSimulator: () => new FakeDr(),

  subscribe(d, emit) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.mf, d.state.rx));
    d.on('rx', (rx) => {
      reportRx(emit, rx, d.state.fast);
      if (d.state.mf) reportFrameSlots(emit, d.state.mf, rx);
    });
    d.on('tx', (tx) => reportTx(emit, tx, d.state.fast, d.state.mf));
    d.on('mf', (mf) => {
      reportMf(emit, mf);
      reportFrameSlots(emit, mf, d.state.rx);
    });
    d.on('description', (text) => reportDescription(emit, text));
  },

  reportAll(d, emit) {
    const { fast, rx, tx, mf, description } = d.state;
    reportDescription(emit, description);
    if (rx) reportRx(emit, rx, fast);
    if (mf) {
      reportMf(emit, mf);
      reportFrameSlots(emit, mf, rx);
    }
    if (fast) reportFast(emit, fast, mf, rx);
    if (tx) reportTx(emit, tx, fast, mf);
  },

  propertyGroups: [
    { id: 'receiver', label: 'Receiver' },
    { id: 'audio', label: 'Audio' },
  ],

  properties(d) {
    const t = tuningRange(d);
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: dr.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Receiver name', { type: 'string', maxLength: dr.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: t.minKhz / 1000, max: t.maxKhz / 1000, step: dr.STEP_KHZ / 1000, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute output', { type: 'boolean' }, 'mute'),
      chProp('powered', 'Module powered', { type: 'boolean' }, X('powered'), { group: 'receiver' }),
      chProp('audioLevel', 'Output level', { type: 'number', min: dr.MAIN_LEVEL.min, max: dr.MAIN_LEVEL.max, step: 1, unit: 'dBu' }, X('audioLevel'), { group: 'audio' }),
      chProp('monitorLevel', 'Monitor level', { type: 'number', min: dr.MONITOR_LEVEL.min, max: dr.MONITOR_LEVEL.max, step: 1, unit: 'dB' }, X('monitorLevel'), { group: 'audio' }),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, dr.CHANNELS);
    switch (command.propertyId) {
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
