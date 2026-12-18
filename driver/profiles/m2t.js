// The M2T / M2T-X on the contract: its product, card, state and settings.
//
// Each channel is one RF carrier. Its two audio inputs are the card's two
// audio meters (left and right); the channel mute is both inputs muted. The
// beltpack settings the unit holds are shown as detail rows and not written.

import * as m2t from '../models/m2t.js';
import { M2tDevice } from '../models/m2t-device.js';
import { FakeM2t } from '../fake/fake-m2t.js';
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
  snapKhz,
  valueReader,
  productId,
} from './common.js';

const KEY = 'm2t';
const MODE_LABELS = m2t.COMPAT_MODES.map((m) => m.label);
/** Tuning shown before a unit is connected: the widest A1B1 range. */
const DEFAULT_TUNING = m2t.tuningOf('M2T/E01', 'A1B1');

const INPUT_KEYS = ['Name', 'Mute', 'Clip', 'Level', 'Trim', 'Type', 'Phase'].flatMap((k) => [`input1${k}`, `input2${k}`]);
const BELTPACK_KEYS = ['beltpackName', 'beltpackMixMode', 'beltpackPreGain', 'beltpackLimiter', 'beltpackBatteryType', 'beltpackLocked'];
const CHANNEL_KEYS = ['mode', 'rfEnabled', 'rfPower', 'pllLocked', 'audioClip', 'input1Label', 'input2Label', ...INPUT_KEYS, ...BELTPACK_KEYS];

const powerLabel = (levels, i) => levels[i] ?? `Level ${i}`;
/** The unit's four analog inputs: A1 and A2 feed channel 1, B1 and B2 channel 2. */
export const inputName = (ch, n) => `${'AB'[ch - 1] ?? '?'}${n}`;
const inputMeter = (input) => (input.mute ? m2t.METER_FLOOR_DB : input.meterDb);

export function reportChannels(emit, channels, powerLevels = m2t.POWER_LEVELS) {
  emit('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      channels.map((c, i) => [
        i + 1,
        {
          af: inputMeter(c.inputs[0]),
          afR: inputMeter(c.inputs[1]),
          afPeak: c.inputs[0].clip || c.inputs[1].clip,
          txOn: c.rfOn && c.pllLock,
          rfPowerOn: c.rfOn,
          pllLocked: c.pllLock,
        },
      ]),
    ),
  });
  emit('frequency', perChannel(channels, (c) => c.frequencyKhz / 1000));
  emit('channelName', perChannel(channels, (c) => c.name));
  emit('mute', perChannel(channels, (c) => c.inputs[0].mute && c.inputs[1].mute));
  emit(X('mode'), perChannel(channels, (c) => m2t.compatLabel(c.compat)));
  emit(X('rfEnabled'), perChannel(channels, (c) => c.rfOn));
  emit(X('rfPower'), perChannel(channels, (c) => powerLabel(powerLevels, c.powerIndex)));
  emit(X('pllLocked'), perChannel(channels, (c) => c.pllLock));
  emit(X('audioClip'), perChannel(channels, (c) => c.inputs.some((input) => input.clip && !input.mute)));
  for (const n of [1, 2]) {
    const at = (c) => c.inputs[n - 1];
    emit(X(`input${n}Label`), perChannel(channels, (c, i) => inputName(i + 1, n)));
    emit(X(`input${n}Name`), perChannel(channels, (c) => at(c).name));
    emit(X(`input${n}Mute`), perChannel(channels, (c) => at(c).mute));
    emit(X(`input${n}Clip`), perChannel(channels, (c) => at(c).clip));
    emit(X(`input${n}Level`), perChannel(channels, (c) => m2t.INPUT_LEVEL[at(c).level] ?? String(at(c).level)));
    emit(X(`input${n}Trim`), perChannel(channels, (c) => at(c).trim));
    emit(X(`input${n}Type`), perChannel(channels, (c) => m2t.INPUT_TYPE[at(c).type] ?? String(at(c).type)));
    emit(X(`input${n}Phase`), perChannel(channels, (c) => (at(c).phaseInverted ? 'Inverted' : 'Normal')));
  }
}

export function reportBeltpacks(emit, beltpacks) {
  emit(X('beltpackName'), perChannel(beltpacks, (p) => p.name));
  emit(X('beltpackMixMode'), perChannel(beltpacks, (p) => m2t.MIX_MODE[p.mixMode] ?? String(p.mixMode)));
  emit(X('beltpackPreGain'), perChannel(beltpacks, (p) => m2t.preGainDb(p.preGain)));
  emit(X('beltpackLimiter'), perChannel(beltpacks, (p) => m2t.limiterLabel(p.limiter)));
  emit(X('beltpackBatteryType'), perChannel(beltpacks, (p) => m2t.BATTERY_TYPE[p.batteryType] ?? String(p.batteryType)));
  emit(X('beltpackLocked'), perChannel(beltpacks, (p) => p.panelLock));
}

export function reportFrame(emit, frame) {
  emit('deviceName', frame.description);
  emit(X('ipAddress'), frame.ip);
  emit(X('macAddress'), frame.mac);
  emit(X('panelLock'), frame.panelLock);
  emit(X('keyPolicy'), frame.keyPolicy == null ? '' : (m2t.KEY_POLICY[frame.keyPolicy] ?? String(frame.keyPolicy)));
}

/** Report a whole page's events. */
function reportPage(emit, events, d) {
  if (!events) return;
  if (events.channels) reportChannels(emit, events.channels, d?.powerLevels);
  if (events.beltpacks) reportBeltpacks(emit, events.beltpacks);
  if (events.frame) reportFrame(emit, events.frame);
}

const detail = (node) => ({ ...node, region: 'detail' });
/** A detail row's label that names the input as this channel knows it: "Input A1 name" on channel 1, "Input B1 name" on channel 2. */
const named = (n, what) => ({ bind: X(`input${n}Label`), map: { [`A${n}`]: `Input A${n} ${what}`, [`B${n}`]: `Input B${n} ${what}` } });

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: 'm2t', name: 'M2T', displayName: 'Lectrosonics M2T' },
  family: { id: 'lectrosonics-m2t', name: 'M2T' },
  capabilities: { meters: true, name: true, frequency: true, mute: true },
  traits: { isTransmitter: true, isIem: true, isRackDevice: true, channelCount: m2t.CHANNELS },
  channelName: channelNameRule(m2t.NAME_BYTES),
  layout: {
    meterStyle: 'bar',
    channel: [
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'In 1', labelFrom: { bind: X('input1Label') } },
      { type: 'meter', bind: 'meters.afR', metric: 'AUDIO_LEVEL_RIGHT', label: 'In 2', labelFrom: { bind: X('input2Label') } },
      { type: 'value', bind: X('mode'), label: 'Mode', format: 'text' },
      { type: 'value', bind: X('rfPower'), label: 'Power', format: 'text' },
      { type: 'indicator', bind: X('rfEnabled'), label: 'RF', tone: 'success' },
      { type: 'indicator', bind: X('audioClip'), label: 'Clip', tone: 'destructive' },
      { type: 'indicator', bind: 'mute', label: 'Mute', tone: 'warning' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz' },
      ...[1, 2].flatMap((n) => [
        detail({ type: 'indicator', bind: X(`input${n}Clip`), label: `Input ${n} clip`, labelFrom: named(n, 'clip'), tone: 'destructive' }),
        detail({ type: 'value', bind: X(`input${n}Name`), label: `Input ${n} name`, labelFrom: named(n, 'name'), format: 'text' }),
        detail({ type: 'indicator', bind: X(`input${n}Mute`), label: `Input ${n} muted`, labelFrom: named(n, 'muted'), tone: 'warning' }),
        detail({ type: 'value', bind: X(`input${n}Type`), label: `Input ${n} type`, labelFrom: named(n, 'type'), format: 'text' }),
        detail({ type: 'value', bind: X(`input${n}Level`), label: `Input ${n} level`, labelFrom: named(n, 'level'), format: 'text' }),
        detail({ type: 'value', bind: X(`input${n}Trim`), label: `Input ${n} trim`, labelFrom: named(n, 'trim'), unit: 'dB', format: 'integer' }),
        detail({ type: 'value', bind: X(`input${n}Phase`), label: `Input ${n} phase`, labelFrom: named(n, 'phase'), format: 'text' }),
      ]),
      detail({ type: 'indicator', bind: X('pllLocked'), label: 'Locked', tone: 'success' }),
      detail({ type: 'value', bind: X('beltpackName'), label: 'Beltpack name', format: 'text' }),
      detail({ type: 'value', bind: X('beltpackMixMode'), label: 'Beltpack mix', format: 'text' }),
      detail({ type: 'value', bind: X('beltpackPreGain'), label: 'Beltpack gain', unit: 'dB', format: 'integer' }),
      detail({ type: 'value', bind: X('beltpackLimiter'), label: 'Beltpack limiter', format: 'text' }),
      detail({ type: 'value', bind: X('beltpackBatteryType'), label: 'Beltpack battery', format: 'text' }),
      detail({ type: 'indicator', bind: X('beltpackLocked'), label: 'Beltpack locked', tone: 'warning' }),
    ],
    device: deviceLayout([
      { type: 'value', bind: X('rfBand'), label: 'Band', format: 'text' },
      { type: 'value', bind: X('keyPolicy'), label: 'Key policy', format: 'text' },
      { type: 'indicator', bind: X('panelLock'), label: 'Panel locked', tone: 'warning' },
    ]),
  },
};

const inputProps = (n) =>
  [1, 2].flatMap((ch) => {
    const name = inputName(ch, n);
    const group = `input${n}`;
    const at = { group, channelIndex: ch };
    return [
      chProp(`input${n}Name`, `Input ${name} name`, { type: 'string', maxLength: m2t.NAME_BYTES }, X(`input${n}Name`), at),
      chProp(`input${n}Mute`, `Input ${name} mute`, { type: 'boolean' }, X(`input${n}Mute`), at),
      chProp(`input${n}Type`, `Input ${name} type`, { type: 'enum', options: [...m2t.INPUT_TYPE] }, X(`input${n}Type`), at),
      // the level is the analog input's sensitivity: shown only while the input is analog
      chProp(`input${n}Level`, `Input ${name} level`, { type: 'enum', options: [...m2t.INPUT_LEVEL] }, X(`input${n}Level`), { ...at, visibleWhen: { property: `input${n}Type`, in: ['Analog'] } }),
      chProp(`input${n}Trim`, `Input ${name} trim`, { type: 'number', min: m2t.TRIM.min, max: m2t.TRIM.max, step: 1, unit: 'dB' }, X(`input${n}Trim`), at),
      chProp(`input${n}Phase`, `Input ${name} phase`, { type: 'enum', options: [...m2t.PHASE] }, X(`input${n}Phase`), at),
    ];
  });

const INPUT_PROP = /^input([12])(Name|Mute|Type|Level|Trim|Phase)$/;

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: m2t.IDS,
  model: m2t.MODEL,
  channels: m2t.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys('rfBand', 'keyPolicy')],
  },

  createDevice: ({ host, port }) => new M2tDevice({ host, port }),
  createSimulator: () => new FakeM2t(),

  subscribe(d, emit) {
    d.on('page', (poll, parsed) => reportPage(emit, parsed.events, d));
  },

  reportAll(d, emit) {
    emit(X('rfBand'), d.features.band ?? '');
    const { channels, beltpacks, frame } = d.state;
    reportPage(emit, { channels, beltpacks, frame }, d);
  },

  propertyGroups: [
    { id: 'transmitter', label: 'Transmitter' },
    { id: 'input1', label: 'First input (A1 on channel 1, B1 on channel 2)' },
    { id: 'input2', label: 'Second input (A2 on channel 1, B2 on channel 2)' },
  ],

  properties(d) {
    const tuning = d?.tuning ?? DEFAULT_TUNING;
    const powers = d?.powerLevels ?? m2t.POWER_LEVELS;
    const compat = d ? d.readable.compatBits : true;
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: m2t.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Channel name', { type: 'string', maxLength: m2t.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: tuning.minKhz / 1000, max: tuning.maxKhz / 1000, step: tuning.stepKhz / 1000, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute both inputs', { type: 'boolean' }, 'mute'),
      chProp('rfEnabled', 'RF on', { type: 'boolean' }, X('rfEnabled'), { group: 'transmitter' }),
      chProp('rfPower', 'RF power', { type: 'enum', options: [...powers] }, X('rfPower'), { group: 'transmitter' }),
      ...(compat ? [chProp('mode', 'Compatibility mode', { type: 'enum', options: MODE_LABELS }, X('mode'), { group: 'transmitter' })] : []),
      ...inputProps(1),
      ...inputProps(2),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, m2t.CHANNELS);
    const report = (events) => reportPage(emit, events, d);
    const id = command.propertyId;
    const input = INPUT_PROP.exec(String(id ?? ''));
    if (input) {
      const ch = v.channel();
      const n = Number(input[1]);
      switch (input[2]) {
        case 'Name':
          return report(await d.setInput(ch, n, 'name', v.text()));
        case 'Mute':
          return report(await d.setInput(ch, n, 'mute', v.bool()));
        case 'Type':
          return report(await d.setInput(ch, n, 'type', v.option(m2t.INPUT_TYPE)));
        case 'Level':
          return report(await d.setInput(ch, n, 'level', v.option(m2t.INPUT_LEVEL)));
        case 'Trim':
          return report(await d.setInput(ch, n, 'trim', clamp(Math.round(v.num()), m2t.TRIM.min, m2t.TRIM.max)));
        case 'Phase':
          return report(await d.setInput(ch, n, 'phaseInverted', v.option(m2t.PHASE) === 1));
        default:
          throw v.unknown();
      }
    }
    switch (id) {
      case 'deviceName':
        return report(await d.setDescription(v.text()));
      case 'channelName': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'name', v.text()));
      }
      case 'frequency': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'frequencyKhz', snapKhz(v.num() * 1000, d.tuning ?? DEFAULT_TUNING)));
      }
      case 'mute': {
        const ch = v.channel();
        return report(await d.setChannelMute(ch, v.bool()));
      }
      case 'rfEnabled': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'rfOn', v.bool()));
      }
      case 'rfPower': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'powerIndex', v.option(d.powerLevels ?? m2t.POWER_LEVELS)));
      }
      case 'mode': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'compat', m2t.COMPAT_MODES[v.option(MODE_LABELS)].code));
      }
      default:
        throw v.unknown();
    }
  },
};
