// The IFBT2 on the contract: its product, card, state and settings.

import { HttpError } from '@soundbase/plugin-shell';
import * as ifbt2 from '../models/ifbt2.js';
import { Ifbt2Device } from '../models/ifbt2-device.js';
import { FakeIfbt2 } from '../fake/fake-ifbt2.js';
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
  chProp,
  devProp,
  clamp,
  valueReader,
  productId,
  shortMode,
} from './common.js';

const KEY = 'ifbt2';
const MODE_LABELS = ifbt2.COMPAT_MODES.map((m) => m.label);
const PHASES = ['Normal', 'Inverted'];
const TONE_FREQ_LABELS = ifbt2.TONE_FREQUENCIES.map((hz) => `${hz} Hz`);
const TONE_LEVEL_LABELS = ifbt2.TONE_LEVELS.map((l) => l.label);
/** Every band the unit can report, for the frequency descriptor when no unit is at hand. */
const ALL_BANDS = { minKhz: ifbt2.BLOCKS.VHF.start, maxKhz: ifbt2.BLOCKS['941'].start + ifbt2.BLOCKS['941'].width - 25 };

export function reportMain(emit, page) {
  const { channels, frame } = page;
  emit('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      channels.map((c, i) => [i + 1, { af: c.mute ? ifbt2.AUDIO_FLOOR_DB : c.audioDb, afPeak: c.clip && !c.mute, txOn: c.rfOn, rfPowerOn: c.rfOn, pllLocked: c.pllLocked }]),
    ),
  });
  emit('frequency', perChannel(channels, (c) => c.frequencyKhz / 1000));
  emit('channelName', perChannel(channels, (c) => c.name));
  emit('mute', perChannel(channels, (c) => c.mute));
  emit(X('mode'), perChannel(channels, (c) => ifbt2.compatLabel(c.compat)));
  emit(X('modeShort'), perChannel(channels, (c) => shortMode(ifbt2.compatLabel(c.compat))));
  emit(X('rfEnabled'), perChannel(channels, (c) => c.rfOn));
  emit(X('rfPower'), perChannel(channels, (c) => ifbt2.powerLabel(c.power)));
  emit(X('audioClip'), perChannel(channels, (c) => c.clip && !c.mute));
  emit(X('inputTrim'), perChannel(channels, (c) => c.trimDb));
  emit(X('inputType'), perChannel(channels, (c) => ifbt2.INPUT_TYPES[c.inputType] ?? `Input ${c.inputType}`));
  emit(X('rolloff'), perChannel(channels, (c) => ifbt2.rolloffLabel(c.rolloff)));
  emit(X('phase'), perChannel(channels, (c) => (c.phaseInverted ? 'Inverted' : 'Normal')));
  emit(X('groupTuning'), perChannel(channels, (c) => ifbt2.GROUP_TUNING[c.groupTuning] ?? String(c.groupTuning)));
  emit(X('receiverType'), perChannel(channels, (c) => ifbt2.RECEIVER_TYPES[c.rx.type] ?? `Type ${c.rx.type}`));
  emit(X('receiverBlock'), perChannel(channels, (c) => c.rx.block));
  emit(X('receiverName'), perChannel(channels, (c) => (c.rx.useTxName ? c.name : c.rx.name)));
  emit(X('receiverBattery'), perChannel(channels, (c) => ifbt2.RX_BATTERY[c.rx.battery] ?? ''));
  emit(X('receiverPanelLock'), perChannel(channels, (c) => c.rx.panelLock));

  emit('deviceName', frame.description);
  emit(X('ipAddress'), frame.ip);
  emit(X('macAddress'), frame.mac);
  emit(X('panelLock'), frame.panelLock);
  emit(X('testTones'), frame.tone.supported);
  emit(X('testToneEnabled'), frame.tone.on);
  emit(X('testToneFrequency'), frame.tone.supported ? `${frame.tone.frequencyHz} Hz` : '');
  emit(X('testToneLevel'), ifbt2.toneLevelLabel(frame.tone.level));
}

const CHANNEL_KEYS = ['modeShort', 'mode', 'rfEnabled', 'rfPower', 'audioClip', 'inputTrim', 'inputType', 'rolloff', 'phase', 'groupTuning', 'receiverType', 'receiverBlock', 'receiverName', 'receiverBattery', 'receiverPanelLock'];
const DEVICE_KEYS = ['testTones', 'band', 'testToneEnabled', 'testToneFrequency', 'testToneLevel'];

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: 'ifbt2', name: 'IFBT2', displayName: 'Lectrosonics IFBT2' },
  family: { id: 'lectrosonics-ifbt2', name: 'IFBT2' },
  capabilities: { meters: true, name: true, frequency: true, mute: true },
  traits: { isTransmitter: true, isIem: true, isRackDevice: true, channelCount: ifbt2.CHANNELS },
  channelName: channelNameRule(ifbt2.NAME_BYTES),
  layout: {
    meterStyle: 'bar',
    channel: [
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'Audio' },
      { type: 'value', bind: X('modeShort'), label: 'Mode', format: 'text' },
      { type: 'value', bind: X('rfPower'), label: 'RF power', format: 'text' },
      { type: 'indicator', bind: X('rfEnabled'), label: 'RF', tone: 'success' },
      { type: 'indicator', bind: X('audioClip'), label: 'Clip', tone: 'destructive' },
      { type: 'indicator', bind: 'mute', label: 'Mute', tone: 'warning' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz' },
      { type: 'value', bind: X('mode'), label: 'Compatibility mode', format: 'text', region: 'detail' },
      { type: 'value', bind: X('inputType'), label: 'Input', format: 'text', region: 'detail' },
      { type: 'value', bind: X('inputTrim'), label: 'Input trim', unit: 'dB', format: 'integer', region: 'detail' },
      { type: 'value', bind: X('rolloff'), label: 'Rolloff', format: 'text', region: 'detail' },
      { type: 'value', bind: X('phase'), label: 'Phase', format: 'text', region: 'detail' },
      { type: 'value', bind: X('groupTuning'), label: 'Group', format: 'text', region: 'detail' },
      { type: 'value', bind: X('receiverType'), label: 'Receiver', format: 'text', region: 'detail' },
      { type: 'value', bind: X('receiverBlock'), label: 'Receiver block', format: 'text', region: 'detail' },
      { type: 'value', bind: X('receiverName'), label: 'Receiver name', format: 'text', region: 'detail' },
      { type: 'value', bind: X('receiverBattery'), label: 'Receiver battery', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('receiverPanelLock'), label: 'Receiver locked', tone: 'warning', region: 'detail' },
    ],
    device: deviceLayout([
      { type: 'value', bind: X('band'), label: 'Band', format: 'text' },
      { type: 'indicator', bind: X('panelLock'), label: 'Panel locked', tone: 'warning' },
      { type: 'indicator', bind: X('testToneEnabled'), label: 'Test tone', tone: 'warning' },
    ]),
  },
};

/**
 * The widest range any channel of this unit can tune: its band, widened by
 * each channel's receiver block (block 606 reaches past the end of band B1).
 */
function frequencyRange(d) {
  const ranges = [ifbt2.tuning({ band: d.band })];
  for (const c of d.state?.main?.channels ?? []) ranges.push(ifbt2.tuning({ rxBlock: c.rx.block, rxType: c.rx.type, band: d.band }));
  return { minKhz: Math.min(...ranges.map((r) => r.minKhz)), maxKhz: Math.max(...ranges.map((r) => r.maxKhz)) };
}

function toneProp(id, label, value, key, d) {
  const extra = { group: 'tone' };
  if (d?.state?.main && !d.state.main.frame.tone.supported) extra.availability = { state: 'unsupported', reason: { code: 'noTestTone' } };
  return devProp(id, label, value, key, extra);
}

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: ifbt2.IDS,
  model: ifbt2.MODEL,
  channels: ifbt2.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys(...DEVICE_KEYS)],
  },

  createDevice: ({ host, port }) => new Ifbt2Device({ host, port }),
  createSimulator: () => new FakeIfbt2(),

  subscribe(d, emit) {
    d.on('main', (page) => reportMain(emit, page));
  },

  reportAll(d, emit) {
    emit(X('band'), d.band ?? '');
    if (d.state?.main) reportMain(emit, d.state.main);
  },

  propertyGroups: [
    { id: 'transmitter', label: 'Transmitter' },
    { id: 'audio', label: 'Audio' },
    { id: 'tone', label: 'Test tone' },
  ],

  properties(d) {
    const band = d ? frequencyRange(d) : ALL_BANDS;
    const power = (d?.powerLevels ?? ifbt2.powerLevels()).map((p) => p.label);
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: ifbt2.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Transmitter name', { type: 'string', maxLength: ifbt2.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: band.minKhz / 1000, max: band.maxKhz / 1000, step: 0.025, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute audio', { type: 'boolean' }, 'mute'),
      chProp('rfEnabled', 'RF on', { type: 'boolean' }, X('rfEnabled'), { group: 'transmitter' }),
      chProp('rfPower', 'RF power', { type: 'enum', options: power }, X('rfPower'), { group: 'transmitter' }),
      chProp('mode', 'Compatibility mode', { type: 'enum', options: MODE_LABELS }, X('mode'), { group: 'transmitter' }),
      chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...ifbt2.GROUP_TUNING] }, X('groupTuning'), { group: 'transmitter' }),
      chProp('inputType', 'Audio input', { type: 'enum', options: [...ifbt2.INPUT_TYPES] }, X('inputType'), { group: 'audio' }),
      chProp('inputTrim', 'Input trim', { type: 'number', min: ifbt2.TRIM.min, max: ifbt2.TRIM.max, step: 1, unit: 'dB' }, X('inputTrim'), { group: 'audio' }),
      chProp('rolloff', 'Low-frequency rolloff', { type: 'enum', options: [...ifbt2.ROLLOFFS] }, X('rolloff'), { group: 'audio' }),
      chProp('phase', 'Audio phase', { type: 'enum', options: PHASES }, X('phase'), { group: 'audio' }),
      toneProp('testToneEnabled', 'Test tone', { type: 'boolean' }, X('testToneEnabled'), d),
      toneProp('testToneFrequency', 'Test tone frequency', { type: 'enum', options: TONE_FREQ_LABELS }, X('testToneFrequency'), d),
      toneProp('testToneLevel', 'Test tone level', { type: 'enum', options: TONE_LEVEL_LABELS }, X('testToneLevel'), d),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, ifbt2.CHANNELS);
    const report = (page) => page && reportMain(emit, page);
    switch (command.propertyId) {
      case 'deviceName':
        return report(await d.setDescription(v.text()));
      case 'channelName': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'name', v.text()));
      }
      case 'frequency': {
        const ch = v.channel();
        const khz = ifbt2.snapFrequency(Math.round(v.num() * 1000), d.tuning(ch));
        return report(await d.setChannel(ch, 'frequencyKhz', khz));
      }
      case 'mute': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'mute', v.bool()));
      }
      case 'rfEnabled': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'rfOn', v.bool()));
      }
      case 'rfPower': {
        const ch = v.channel();
        const levels = d.powerLevels;
        return report(await d.setChannel(ch, 'power', levels[v.option(levels.map((p) => p.label))].code));
      }
      case 'mode': {
        const ch = v.channel();
        const code = ifbt2.COMPAT_MODES[v.option(MODE_LABELS)].code;
        const rxType = d.state.main?.channels[ch - 1]?.rx.type;
        if (code !== 1 && rxType !== ifbt2.RX_OTHER) {
          throw new HttpError(409, 'refused', `channel ${ch} sends to an ${ifbt2.RECEIVER_TYPES[rxType] ?? 'IFB'} receiver, which takes IFB mode only`);
        }
        return report(await d.setChannel(ch, 'compat', code));
      }
      case 'groupTuning': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'groupTuning', v.option(ifbt2.GROUP_TUNING)));
      }
      case 'inputType': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'inputType', v.option(ifbt2.INPUT_TYPES)));
      }
      case 'inputTrim': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'trimDb', clamp(Math.round(v.num()), ifbt2.TRIM.min, ifbt2.TRIM.max)));
      }
      case 'rolloff': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'rolloff', v.option(ifbt2.ROLLOFFS) + 1));
      }
      case 'phase': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'phaseInverted', v.option(PHASES) === 1));
      }
      case 'testToneEnabled':
        return report(await d.setTone('tone', v.bool()));
      case 'testToneFrequency':
        return report(await d.setTone('toneFrequency', ifbt2.TONE_FREQUENCIES[v.option(TONE_FREQ_LABELS)]));
      case 'testToneLevel':
        return report(await d.setTone('toneLevel', ifbt2.TONE_LEVELS[v.option(TONE_LEVEL_LABELS)].code));
      default:
        throw v.unknown();
    }
  },
};
