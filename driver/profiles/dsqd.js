// The DSQD on the contract: its product, card, state and settings.

import * as dsqd from '../models/dsqd.js';
import { DsqdDevice } from '../models/dsqd-device.js';
import { FakeDsqd } from '../fake/fake-dsqd.js';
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
  shortMode,
} from './common.js';

const KEY = 'dsqd';
const MODE_LABELS = dsqd.COMPAT_MODES.map((m) => m.label);

function batteryWarning(f) {
  if (f.battTimerExpired) return 'Timer';
  if (f.battCritical) return 'Critical';
  if (f.battLow) return 'Low';
  return 'OK';
}

export function reportFast(emit, fast, rx) {
  const live = (i) => fast[i].link && (rx?.[i]?.powered ?? true);
  emit('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      fast.map((f, i) => [
        i + 1,
        live(i)
          ? { rf1: f.rfDbm, af: f.audioDb, afPeakLevel: f.audioPeakDb, div1: f.antennaA, div2: !f.antennaA, txOn: true, pllLocked: f.pllLock }
          : { rf1: f.rssiRaw > 0 ? f.rfDbm : -107, txOn: false, pllLocked: f.pllLock },
      ]),
    ),
  });
  emit('battery', { timestamp: Date.now(), channels: Object.fromEntries(fast.map((f, i) => [i + 1, live(i) ? { percent: f.batteryPercent } : {}])) });
  emit(X('link'), perChannel(fast, (f, i) => live(i)));
  emit(X('antenna'), perChannel(fast, (f, i) => (live(i) ? (f.antennaA ? 'A' : 'B') : '')));
  emit(X('txMute'), perChannel(fast, (f, i) => live(i) && f.txMute));
  emit(X('keysMatch'), perChannel(fast, (f) => f.keysMatch));
  emit(X('batteryVolts'), perChannel(fast, (f, i) => (live(i) ? f.batteryVolts.toFixed(2) : '')));
  emit(X('batteryTimer'), perChannel(fast, (f, i) => (live(i) ? hhmm(f.batteryTimerMin) : '')));
  emit(X('batteryWarning'), perChannel(fast, (f, i) => (live(i) ? batteryWarning(f) : '')));
  emit(X('talkbackActive'), perChannel(fast, (f) => f.talkbackActive));
  emit(X('scanning'), perChannel(fast, (f) => f.scanning));
}

/** The pair's mode, shown on both channels of the pair. */
function reportDiversity(emit, rx, hardware) {
  const labels = dsqd.diversityModes(hardware);
  emit(X('diversityMode'), perChannel(rx, (r, i) => labels[rx[dsqd.pairLeader(i + 1) - 1].diversity] ?? ''));
}

export function reportRx(emit, rx, hardware) {
  reportDiversity(emit, rx, hardware);
  emit('frequency', perChannel(rx, (r) => r.frequencyKhz / 1000));
  emit('channelName', perChannel(rx, (r) => r.name));
  emit('mute', perChannel(rx, (r) => r.mute));
  emit(X('mode'), perChannel(rx, (r) => dsqd.compatLabel(r.compat)));
  emit(X('modeShort'), perChannel(rx, (r) => shortMode(dsqd.compatLabel(r.compat))));
  emit(X('powered'), perChannel(rx, (r) => r.powered));
  emit(X('audioLevel'), perChannel(rx, (r) => r.audioLevel));
  emit(X('smartNr'), perChannel(rx, (r) => dsqd.SMART_NR[r.smartNr] ?? String(r.smartNr)));
  emit(X('phase'), perChannel(rx, (r) => (r.phaseInverted ? 'Inverted' : 'Normal')));
  emit(X('groupTuning'), perChannel(rx, (r) => dsqd.GROUP_TUNING[r.groupTuning] ?? String(r.groupTuning)));
  emit(X('talkback'), perChannel(rx, (r) => r.talkback));
}

export function reportTx(emit, tx, rx, fast) {
  emit(X('txName'), perChannel(tx, (t, i) => (fast?.[i]?.link ? t.live.name : t.staged.name)));
  emit(X('txBlock'), perChannel(tx, (t, i) => (rx && dsqd.isHybrid(rx[i].compat) ? t.staged.block : '')));
  emit(X('txType'), perChannel(tx, (t) => t.live.type));
}

export function reportMf(emit, mf) {
  emit('deviceName', mf.description);
  emit(X('ipAddress'), mf.ip);
  emit(X('macAddress'), mf.mac);
  emit(X('panelLock'), mf.panelLock);
}

const reportTt = (emit, tt) => emit(X('testTone'), perChannel(tt, (on) => on));

const CHANNEL_KEYS = ['mode', 'modeShort', 'diversityMode', 'link', 'txName', 'txBlock', 'txType', 'batteryVolts', 'batteryTimer', 'batteryWarning', 'txMute', 'keysMatch', 'powered', 'audioLevel', 'smartNr', 'phase', 'groupTuning', 'talkback', 'talkbackActive', 'testTone', 'antenna', 'scanning'];

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: 'dsqd', name: 'DSQD', displayName: 'Lectrosonics DSQD' },
  family: { id: 'lectrosonics-dsqd', name: 'DSQD' },
  capabilities: { meters: true, name: true, frequency: true, mute: true, battery: true },
  traits: { isReceiver: true, isRackDevice: true, channelCount: dsqd.CHANNELS },
  channelName: channelNameRule(dsqd.NAME_BYTES),
  layout: {
    meterStyle: 'bar',
    channel: [
      { type: 'meter', bind: 'meters.rf1', metric: 'RF_LEVEL', label: 'RF' },
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'Audio' },
      { type: 'value', bind: X('modeShort'), label: 'Mode', format: 'text' },
      { type: 'indicator', bind: X('link'), label: 'Link', tone: 'success' },
      { type: 'value', bind: X('antenna'), label: 'Antenna', format: 'text' },
      { type: 'indicator', bind: 'mute', label: 'Mute', tone: 'warning' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz' },
      { type: 'battery', bind: 'battery', label: 'Battery' },
      { type: 'value', bind: X('batteryVolts'), label: 'Battery voltage', unit: 'V', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryTimer'), label: 'Battery timer', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryWarning'), label: 'Battery', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('txMute'), label: 'Transmitter muted', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('keysMatch'), label: 'Keys match', tone: 'success', region: 'detail' },
      { type: 'value', bind: X('txBlock'), label: 'Transmitter block', format: 'text', region: 'detail' },
      { type: 'value', bind: X('audioLevel'), label: 'Output level', unit: 'dB', format: 'integer', region: 'detail' },
      { type: 'value', bind: X('txName'), label: 'Transmitter', format: 'text', region: 'detail' },
      { type: 'value', bind: X('mode'), label: 'Compatibility mode', format: 'text', region: 'detail' },
      { type: 'value', bind: X('diversityMode'), label: 'Diversity', format: 'text', region: 'detail' },
      { type: 'value', bind: X('smartNr'), label: 'SmartNR', format: 'text', region: 'detail' },
      { type: 'value', bind: X('groupTuning'), label: 'Group', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('talkbackActive'), label: 'Talkback', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('testTone'), label: 'Test tone', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('scanning'), label: 'Scanning', tone: 'warning', region: 'detail' },
    ],
    device: deviceLayout([{ type: 'indicator', bind: X('panelLock'), label: 'Panel locked', tone: 'warning' }]),
  },
};

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: dsqd.IDS,
  model: dsqd.MODEL,
  channels: dsqd.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys('testTones')],
  },

  createDevice: ({ host, port }) => new DsqdDevice({ host, port }),
  createSimulator: () => new FakeDsqd(),

  subscribe(d, emit) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.rx));
    d.on('rx', (rx) => reportRx(emit, rx, d.identity?.hardware));
    d.on('tx', (tx) => reportTx(emit, tx, d.state.rx, d.state.fast));
    d.on('mf', (mf) => reportMf(emit, mf));
    d.on('tt', (tt) => reportTt(emit, tt));
  },

  reportAll(d, emit) {
    const { fast, rx, tx, mf, tt } = d.state;
    emit(X('testTones'), !!d.features.testTones);
    if (rx) reportRx(emit, rx, d.identity?.hardware);
    if (fast) reportFast(emit, fast, rx);
    if (tx) reportTx(emit, tx, rx, fast);
    if (mf) reportMf(emit, mf);
    if (tt) reportTt(emit, tt);
  },

  propertyGroups: [
    { id: 'receiver', label: 'Receiver' },
    { id: 'audio', label: 'Audio' },
  ],

  properties(d) {
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: dsqd.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Receiver name', { type: 'string', maxLength: dsqd.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: dsqd.TUNING.minKhz / 1000, max: dsqd.TUNING.maxKhz / 1000, step: dsqd.TUNING.stepKhz / 1000, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute output', { type: 'boolean' }, 'mute'),
      chProp('powered', 'Receiver powered', { type: 'boolean' }, X('powered'), { group: 'receiver' }),
      chProp('mode', 'Compatibility mode', { type: 'enum', options: MODE_LABELS }, X('mode'), { group: 'receiver' }),
      chProp('diversityMode', 'Diversity (sets both channels of the pair)', { type: 'enum', options: [...dsqd.diversityModes(d?.identity?.hardware)] }, X('diversityMode'), { group: 'receiver' }),
      chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...dsqd.GROUP_TUNING] }, X('groupTuning'), { group: 'receiver' }),
      chProp('audioLevel', 'Audio output level', { type: 'number', min: dsqd.AUDIO_LEVEL.min, max: dsqd.AUDIO_LEVEL.max, step: 1, unit: 'dB' }, X('audioLevel'), { group: 'audio' }),
      chProp('smartNr', 'Smart noise reduction', { type: 'enum', options: [...dsqd.SMART_NR] }, X('smartNr'), { group: 'audio' }),
      chProp('phase', 'Audio phase', { type: 'enum', options: ['Normal', 'Inverted'] }, X('phase'), { group: 'audio' }),
      chProp('testTone', 'Test tone', { type: 'boolean' }, X('testTone'), { group: 'audio' }),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, dsqd.CHANNELS);
    const showRx = (rx) => reportRx(emit, rx, d.identity?.hardware);
    switch (command.propertyId) {
      case 'deviceName':
        return reportMf(emit, await d.setDescription(v.text()));
      case 'channelName': {
        const ch = v.channel();
        return showRx(await d.setChannel(ch, 'name', v.text()));
      }
      case 'frequency': {
        const ch = v.channel();
        return showRx(await d.setChannel(ch, 'frequencyKhz', snapKhz(v.num() * 1000, dsqd.TUNING)));
      }
      case 'mute': {
        const ch = v.channel();
        return showRx(await d.setChannel(ch, 'mute', v.bool()));
      }
      case 'powered': {
        const ch = v.channel();
        return showRx(await d.setChannel(ch, 'powered', v.bool()));
      }
      case 'phase': {
        const ch = v.channel();
        return showRx(await d.setChannel(ch, 'phaseInverted', v.option(['Normal', 'Inverted']) === 1));
      }
      case 'smartNr': {
        const ch = v.channel();
        return showRx(await d.setChannel(ch, 'smartNr', v.option(dsqd.SMART_NR)));
      }
      case 'audioLevel': {
        const ch = v.channel();
        return showRx(await d.setArray(ch, 'audioLevel', clamp(Math.round(v.num()), dsqd.AUDIO_LEVEL.min, dsqd.AUDIO_LEVEL.max)));
      }
      case 'mode': {
        const ch = v.channel();
        return showRx(await d.setArray(ch, 'compat', dsqd.COMPAT_MODES[v.option(MODE_LABELS)].code));
      }
      case 'groupTuning': {
        const ch = v.channel();
        return showRx(await d.setArray(ch, 'groupTuning', v.option(dsqd.GROUP_TUNING)));
      }
      case 'diversityMode': {
        const ch = v.channel();
        return showRx(await d.setDiversity(ch, v.option(dsqd.diversityModes(d.identity?.hardware))));
      }
      case 'testTone': {
        const ch = v.channel();
        const tt = await d.setChannel(ch, 'testTone', v.bool());
        if (tt) reportTt(emit, tt);
        return undefined;
      }
      default:
        throw v.unknown();
    }
  },
};
