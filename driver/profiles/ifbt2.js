// The IFBT2 on the contract: its product, card, state and settings.
//
// Each channel sends to one receiver. The unit holds that receiver's type and
// block (they set the channel's tuning range) and, for an M2R or M2RA, the
// settings it sends the receiver by IR. A scan a receiver sends the unit by IR
// is shown as a spectrum view.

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
  snapKhz,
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
  emit(X('receiverOwnName'), perChannel(channels, (c) => c.rx.name));
  emit(X('receiverUseTxName'), perChannel(channels, (c) => c.rx.useTxName));
  emit(X('receiverBalance'), perChannel(channels, (c) => c.rx.balance));
  emit(X('receiverHfCorner'), perChannel(channels, (c) => ifbt2.RX_BOOST_CORNER[c.rx.boostCorner] ?? ''));
  emit(X('receiverHfGain'), perChannel(channels, (c) => ifbt2.RX_BOOST_GAIN[c.rx.boostGain] ?? ''));
  emit(X('receiverPreGain'), perChannel(channels, (c) => ifbt2.RX_PRE_GAIN[c.rx.preGain] ?? ''));
  emit(X('receiverLimiter'), perChannel(channels, (c) => ifbt2.RX_LIMITER[c.rx.limiter + 1] ?? ''));
  emit(X('receiverMeterMode'), perChannel(channels, (c) => ifbt2.RX_METER[c.rx.meterMode] ?? ''));
  emit(X('receiverBacklight'), perChannel(channels, (c) => ifbt2.RX_BACKLIGHT[c.rx.backlight] ?? ''));
  emit(X('secondPilotBlock'), perChannel(channels, (c) => c.secondPilotBlock));

  emit('deviceName', frame.description);
  emit(X('ipAddress'), frame.ip);
  emit(X('macAddress'), frame.mac);
  emit(X('panelLock'), frame.panelLock);
  emit(X('lcdBrightness'), ifbt2.LCD_BRIGHTNESS[frame.backlight] ?? String(frame.backlight));
  emit(X('dhcp'), frame.dhcp);
  emit(X('netmask'), frame.netmask);
  emit(X('gateway'), frame.gateway);
  emit(X('tcpPort'), frame.tcpPort);
  emit(X('irScanStatus'), frame.scanCounter === 255 || frame.scanCounter == null ? 'No scan received' : 'A scan has been received: see the spectrum view');
  emit(X('testTones'), frame.tone.supported);
  emit(X('testToneEnabled'), frame.tone.on);
  emit(X('testToneFrequency'), frame.tone.supported ? `${frame.tone.frequencyHz} Hz` : '');
  emit(X('testToneLevel'), ifbt2.toneLevelLabel(frame.tone.level));
}

/**
 * Group tuning: groups U-X are lists of up to 32 frequencies stored in the
 * unit. The card shows the entry the channel is on, "U-03", or "U --" when
 * its frequency is not in the group.
 */
const groupOf = (ug, c) => (c && c.groupTuning > 0 ? ug?.[c.groupTuning - 1] ?? null : null);
const entryLabel = (n, khz) => `${String(n).padStart(2, '0')} · ${(khz / 1000).toFixed(3)} MHz`;
const groupEntries = (group) => (group?.frequencies ?? []).map((khz, i) => entryLabel(i + 1, khz));

export function reportGroups(emit, channels, ug) {
  if (!channels) return;
  emit(X('groupChannel'), perChannel(channels, (c) => {
    if (!c.groupTuning) return '';
    const letter = ifbt2.GROUP_TUNING[c.groupTuning] ?? '?';
    const at = groupOf(ug, c)?.frequencies.indexOf(c.frequencyKhz) ?? -1;
    return at >= 0 ? `${letter}-${String(at + 1).padStart(2, '0')}` : `${letter} --`;
  }));
  emit(X('groupEntry'), perChannel(channels, (c) => {
    const g = groupOf(ug, c);
    const at = g?.frequencies.indexOf(c.frequencyKhz) ?? -1;
    return at >= 0 ? entryLabel(at + 1, c.frequencyKhz) : '';
  }));
}

/** The four user groups as editable text: name, and frequencies in MHz. */
export function reportGroupLists(emit, ug) {
  if (!ug) return;
  ug.forEach((g, i) => {
    const letter = ifbt2.GROUP_TUNING[i + 1];
    emit(X(`group${letter}Name`), g.name);
    emit(X(`group${letter}List`), g.frequencies.map((k) => (k / 1000).toFixed(3)).join(', '));
  });
}

/** "512.125, 518.55 527.3" -> kHz on the 25 kHz grid inside `range`; throws on anything else. */
function parseGroupList(text, range) {
  const tokens = String(text ?? '').split(/[,;\s]+/).filter(Boolean);
  if (tokens.length > ifbt2.UG_SLOTS) throw new HttpError(400, 'bad_request', `a group holds at most ${ifbt2.UG_SLOTS} frequencies; ${tokens.length} were given`);
  const out = [];
  for (const t of tokens) {
    const mhz = Number(t);
    if (!Number.isFinite(mhz)) throw new HttpError(400, 'bad_request', `"${t}" is not a frequency in MHz`);
    const khz = snapKhz(mhz * 1000, { ...range, stepKhz: ifbt2.UG_STEP_KHZ });
    if (!out.includes(khz)) out.push(khz);
  }
  return out;
}

/** Receiver settings sent to an M2R or M2RA by IR: property id -> the rx field, and how a value is taken. */
const RX_SETTINGS = Object.freeze({
  receiverOwnName: { key: 'name', take: (v) => v.text() },
  receiverUseTxName: { key: 'useTxName', take: (v) => v.bool() },
  receiverBalance: { key: 'balance', take: (v) => clamp(Math.round(v.num()), -100, 100) },
  receiverHfCorner: { key: 'boostCorner', take: (v) => v.option(ifbt2.RX_BOOST_CORNER) },
  receiverHfGain: { key: 'boostGain', take: (v) => v.option(ifbt2.RX_BOOST_GAIN) },
  receiverPreGain: { key: 'preGain', take: (v) => v.option(ifbt2.RX_PRE_GAIN) },
  receiverLimiter: { key: 'limiter', take: (v) => v.option(ifbt2.RX_LIMITER) - 1 },
  receiverMeterMode: { key: 'meterMode', take: (v) => v.option(ifbt2.RX_METER) },
  receiverBattery: { key: 'battery', take: (v) => v.option(ifbt2.RX_BATTERY) },
  receiverBacklight: { key: 'backlight', take: (v) => v.option(ifbt2.RX_BACKLIGHT) },
  receiverPanelLock: { key: 'panelLock', take: (v) => v.bool() },
});
const M2R_TYPES = ifbt2.RX_SETTINGS_TYPES.map((t) => ifbt2.RECEIVER_TYPES[t]);
const READY = '—';
const IR_OPTIONS = [READY, ...Object.keys(ifbt2.IR_ACTIONS)];
const clockTime = () => new Date().toTimeString().slice(0, 5);
const readOnly = (id, label, key, value, extra = {}) => ({ id, access: 'readOnly', label, stateBinding: { key }, value, ...extra });

const GROUP_LETTERS = ifbt2.GROUP_TUNING.slice(1);
const CHANNEL_KEYS = ['modeShort', 'mode', 'rfEnabled', 'rfPower', 'audioClip', 'inputTrim', 'inputType', 'rolloff', 'phase', 'groupTuning', 'receiverType', 'receiverBlock', 'receiverName', 'receiverBattery', 'receiverPanelLock',
  'receiverOwnName', 'receiverUseTxName', 'receiverBalance', 'receiverHfCorner', 'receiverHfGain', 'receiverPreGain', 'receiverLimiter', 'receiverMeterMode', 'receiverBacklight', 'secondPilotBlock',
  'groupChannel', 'groupEntry', 'irSync', 'irSyncResult'];
const DEVICE_KEYS = ['testTones', 'band', 'testToneEnabled', 'testToneFrequency', 'testToneLevel', 'lcdBrightness', 'dhcp', 'netmask', 'gateway', 'tcpPort', 'irScanStatus',
  ...GROUP_LETTERS.flatMap((l) => [`group${l}Name`, `group${l}List`])];

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: 'ifbt2', name: 'IFBT2', displayName: 'Lectrosonics IFBT2' },
  family: { id: 'lectrosonics-ifbt2', name: 'IFBT2' },
  capabilities: { meters: true, name: true, frequency: true, mute: true, spectrumAnalyzer: true },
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
      { type: 'value', bind: X('groupChannel'), label: 'Group entry', format: 'text', region: 'detail', visibleWhen: { bind: X('groupChannel'), notEquals: '' } },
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

/** The receiver a channel sends to: its type and block, and the settings an M2R or M2RA takes. */
function receiverProps(d) {
  const band = d?.band ?? 'A1';
  const types = d ? ifbt2.receiverTypesFor(band).map((t) => ifbt2.RECEIVER_TYPES[t]) : [...ifbt2.RECEIVER_TYPES];
  const blocks = d ? [...new Set(ifbt2.receiverTypesFor(band).flatMap((t) => ifbt2.receiverBlocksFor(band, t)))] : Object.keys(ifbt2.BLOCKS);
  const at = { group: 'receiver' };
  const m2r = { ...at, visibleWhen: { property: 'receiverType', in: M2R_TYPES } };
  return [
    chProp('receiverType', 'Receiver type', { type: 'enum', options: types }, X('receiverType'), at),
    chProp('receiverBlock', 'Receiver block', { type: 'enum', options: blocks }, X('receiverBlock'), at),
    chProp('receiverOwnName', 'Receiver name', { type: 'string', maxLength: ifbt2.NAME_BYTES }, X('receiverOwnName'), m2r),
    chProp('receiverUseTxName', "Show the transmitter's name", { type: 'boolean' }, X('receiverUseTxName'), m2r),
    chProp('receiverBalance', 'Balance', { type: 'number', min: -100, max: 100, step: 1 }, X('receiverBalance'), m2r),
    chProp('receiverPreGain', 'Pre-gain', { type: 'enum', options: [...ifbt2.RX_PRE_GAIN] }, X('receiverPreGain'), m2r),
    chProp('receiverLimiter', 'Limiter threshold', { type: 'enum', options: [...ifbt2.RX_LIMITER] }, X('receiverLimiter'), m2r),
    chProp('receiverHfCorner', 'HF boost corner', { type: 'enum', options: [...ifbt2.RX_BOOST_CORNER] }, X('receiverHfCorner'), m2r),
    chProp('receiverHfGain', 'HF boost', { type: 'enum', options: [...ifbt2.RX_BOOST_GAIN] }, X('receiverHfGain'), m2r),
    chProp('receiverMeterMode', 'Meter', { type: 'enum', options: [...ifbt2.RX_METER] }, X('receiverMeterMode'), m2r),
    chProp('receiverBattery', 'Battery type', { type: 'enum', options: [...ifbt2.RX_BATTERY] }, X('receiverBattery'), m2r),
    chProp('receiverBacklight', 'LCD backlight', { type: 'enum', options: [...ifbt2.RX_BACKLIGHT] }, X('receiverBacklight'), m2r),
    chProp('receiverPanelLock', "Lock the receiver's front panel", { type: 'boolean' }, X('receiverPanelLock'), m2r),
  ];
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

  /** The last scan an M2R or M2RA sent the unit by IR ("Sync Scan" on the receiver). */
  scan: {
    passive: true,
    geometry: () => ({ startKhz: ifbt2.IR_SCAN.startKhz, stepKhz: ifbt2.IR_SCAN.stepKhz, points: ifbt2.IR_SCAN.points }),
    sweepTimeMs: 2000,
    emptyMessage: 'The IFBT2 holds no scan yet. Scan on an M2R or M2Ra, then send the scan to the IFBT2 by IR (Sync Scan); it appears here.',
    read: async (d) => {
      const got = await d.readIrScan();
      return got ? got.levels.map(ifbt2.scanLevelDbm) : null;
    },
  },

  createDevice: ({ host, port }) => new Ifbt2Device({ host, port }),
  createSimulator: () => new FakeIfbt2(),

  subscribe(d, emit) {
    d.on('main', (page) => {
      reportMain(emit, page);
      reportGroups(emit, page.channels, d.state.ug);
    });
    d.on('ug', (ug) => {
      reportGroupLists(emit, ug);
      reportGroups(emit, d.state.main?.channels, ug);
    });
  },

  reportAll(d, emit) {
    emit(X('band'), d.band ?? '');
    if (d.state?.main) reportMain(emit, d.state.main);
    reportGroupLists(emit, d.state?.ug);
    reportGroups(emit, d.state?.main?.channels, d.state?.ug);
    emit(X('irSync'), perChannel(Array.from({ length: ifbt2.CHANNELS }), () => READY));
    emit(X('irSyncResult'), perChannel(Array.from({ length: ifbt2.CHANNELS }), () => ''));
  },

  propertyGroups: [
    { id: 'transmitter', label: 'Transmitter', collapsed: true },
    { id: 'audio', label: 'Audio', collapsed: true },
    { id: 'receiver', label: 'Receiver', collapsed: true },
    { id: 'irSync', label: 'IR sync', collapsed: true },
    { id: 'tone', label: 'Test tone', collapsed: true },
    { id: 'groupEdit', label: 'Tuning groups', collapsed: true },
    { id: 'frontPanel', label: 'Front panel', collapsed: true },
    { id: 'network', label: 'Network', collapsed: true },
  ],

  properties(d) {
    const band = d ? frequencyRange(d) : ALL_BANDS;
    const power = (d?.powerLevels ?? ifbt2.powerLevels()).map((p) => p.label);
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: ifbt2.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Transmitter name', { type: 'string', maxLength: ifbt2.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: band.minKhz / 1000, max: band.maxKhz / 1000, step: 0.025, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute audio', { type: 'boolean' }, 'mute'),
      // after Mute audio, so it sits under Frequency in the two-column dialog
      { ...readOnly('groupPreset', 'Group preset', X('groupChannel'), { type: 'string' }), scope: 'channel', visibleWhen: { property: 'groupTuning', in: GROUP_LETTERS } },
      // Group tuning, then its list, first in the section so the two always share a row
      chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...ifbt2.GROUP_TUNING] }, X('groupTuning'), { group: 'transmitter' }),
      ...(d?.state?.ug ?? [])
        .map((g, i) => ({ g, letter: ifbt2.GROUP_TUNING[i + 1] }))
        .filter(({ g }) => g.frequencies.length > 0)
        .map(({ g, letter }) =>
          chProp(`groupEntry${letter}`, `Group ${letter}${g.name && g.name !== letter ? ` (${g.name})` : ''} frequency`, { type: 'enum', options: groupEntries(g) }, X('groupEntry'), {
            group: 'transmitter',
            visibleWhen: { property: 'groupTuning', in: [letter] },
          }),
        ),
      chProp('rfEnabled', 'RF on', { type: 'boolean' }, X('rfEnabled'), { group: 'transmitter' }),
      chProp('rfPower', 'RF power', { type: 'enum', options: power }, X('rfPower'), { group: 'transmitter' }),
      chProp('mode', 'Compatibility mode', { type: 'enum', options: MODE_LABELS }, X('mode'), { group: 'transmitter' }),
      chProp('secondPilotBlock', 'Use the second pilot block (where two blocks overlap)', { type: 'boolean' }, X('secondPilotBlock'), { group: 'transmitter', visibleWhen: { property: 'receiverType', in: ['Other'] } }),
      chProp('inputType', 'Audio input', { type: 'enum', options: [...ifbt2.INPUT_TYPES] }, X('inputType'), { group: 'audio' }),
      chProp('inputTrim', 'Input trim', { type: 'number', min: ifbt2.TRIM.min, max: ifbt2.TRIM.max, step: 1, unit: 'dB' }, X('inputTrim'), { group: 'audio' }),
      chProp('rolloff', 'Low-frequency rolloff', { type: 'enum', options: [...ifbt2.ROLLOFFS] }, X('rolloff'), { group: 'audio' }),
      chProp('phase', 'Audio phase', { type: 'enum', options: PHASES }, X('phase'), { group: 'audio' }),
      ...receiverProps(d),
      chProp('irSync', 'IR sync (hold the receiver to the IR port)', { type: 'enum', options: IR_OPTIONS }, X('irSync'), { group: 'irSync' }),
      { ...readOnly('irSyncResult', 'Last IR sync', X('irSyncResult'), { type: 'string' }), scope: 'channel', group: 'irSync' },
      { ...readOnly('irScanStatus', 'Scan from a receiver', X('irScanStatus'), { type: 'string' }), scope: 'device', group: 'irSync' },
      ...GROUP_LETTERS.flatMap((l) => [
        devProp(`group${l}Name`, `Group ${l} name`, { type: 'string', maxLength: ifbt2.UG_NAME_MAX }, X(`group${l}Name`), { group: 'groupEdit' }),
        devProp(`group${l}List`, `Group ${l} frequencies (MHz, comma-separated, up to ${ifbt2.UG_SLOTS})`, { type: 'string' }, X(`group${l}List`), { group: 'groupEdit' }),
      ]),
      devProp('panelLock', 'Front panel lock', { type: 'boolean' }, X('panelLock'), { group: 'frontPanel' }),
      devProp('lcdBrightness', 'LCD brightness', { type: 'enum', options: [...ifbt2.LCD_BRIGHTNESS] }, X('lcdBrightness'), { group: 'frontPanel' }),
      { ...readOnly('dhcp', 'DHCP', X('dhcp'), { type: 'boolean' }), scope: 'device', group: 'network' },
      { ...readOnly('ipAddress', 'IP address', X('ipAddress'), { type: 'string', format: 'ipv4' }), scope: 'device', group: 'network' },
      { ...readOnly('netmask', 'Netmask', X('netmask'), { type: 'string', format: 'subnetMask' }), scope: 'device', group: 'network' },
      { ...readOnly('gateway', 'Default gateway', X('gateway'), { type: 'string', format: 'ipv4' }), scope: 'device', group: 'network' },
      { ...readOnly('tcpPort', 'TCP port', X('tcpPort'), { type: 'number' }), scope: 'device', group: 'network' },
      { ...readOnly('macAddress', 'MAC address', X('macAddress'), { type: 'string' }), scope: 'device', group: 'network' },
      toneProp('testToneEnabled', 'Test tone', { type: 'boolean' }, X('testToneEnabled'), d),
      toneProp('testToneFrequency', 'Test tone frequency', { type: 'enum', options: TONE_FREQ_LABELS }, X('testToneFrequency'), d),
      toneProp('testToneLevel', 'Test tone level', { type: 'enum', options: TONE_LEVEL_LABELS }, X('testToneLevel'), d),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, ifbt2.CHANNELS);
    const report = (page) => {
      if (!page) return;
      reportMain(emit, page);
      reportGroups(emit, page.channels, d.state.ug);
    };
    const rx = RX_SETTINGS[command.propertyId];
    if (rx) {
      const ch = v.channel();
      const type = d.state.main?.channels[ch - 1]?.rx.type;
      if (!ifbt2.RX_SETTINGS_TYPES.includes(type)) {
        throw new HttpError(409, 'not_offered', `channel ${ch} sends to an ${ifbt2.RECEIVER_TYPES[type] ?? 'IFB'} receiver, which takes no settings by IR; these are for an M2R or M2RA`);
      }
      return report(await d.setReceiver(ch, rx.key, rx.take(v)));
    }
    const groupList = /^group([UVWX])(Name|List)$/.exec(command.propertyId ?? '');
    if (groupList) {
      const g = ifbt2.GROUP_TUNING.indexOf(groupList[1]);
      const range = { minKhz: ifbt2.BLOCKS.VHF.start, maxKhz: ifbt2.BLOCKS['944'].start + ifbt2.BLOCKS['944'].width - 25 };
      const ug = await d.setUserGroup(g, groupList[2] === 'Name' ? { name: v.text() } : { frequencies: parseGroupList(v.text(), range) });
      reportGroupLists(emit, ug);
      return reportGroups(emit, d.state.main?.channels, ug);
    }
    switch (command.propertyId) {
      case 'groupEntryU':
      case 'groupEntryV':
      case 'groupEntryW':
      case 'groupEntryX': {
        const ch = v.channel();
        const g = d.state.ug?.[ifbt2.GROUP_TUNING.indexOf(command.propertyId.slice(-1)) - 1];
        const khz = g?.frequencies[v.option(groupEntries(g))];
        return report(await d.setChannel(ch, 'frequencyKhz', khz));
      }
      case 'receiverType': {
        const ch = v.channel();
        return report(await d.setReceiverType(ch, ifbt2.RECEIVER_TYPES.indexOf(ifbt2.RECEIVER_TYPES[v.option([...ifbt2.RECEIVER_TYPES])])));
      }
      case 'receiverBlock': {
        const ch = v.channel();
        const block = String(command.value ?? '');
        const type = d.state.main?.channels[ch - 1]?.rx.type;
        const offered = ifbt2.receiverBlocksFor(d.band, type);
        if (!offered.includes(block)) throw new HttpError(409, 'not_offered', `a ${ifbt2.RECEIVER_TYPES[type] ?? ''} receiver on band ${d.band} uses block ${offered.join(', ') || 'none'}`);
        return report(await d.setReceiverBlock(ch, block));
      }
      case 'secondPilotBlock': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'secondPilotBlock', v.bool() ? 1 : 0));
      }
      case 'irSync': {
        const ch = v.channel();
        const action = IR_OPTIONS[v.option(IR_OPTIONS)];
        if (action === READY) return undefined;
        const type = d.state.main?.channels[ch - 1]?.rx.type;
        if (!ifbt2.irActionsFor(type).includes(action)) {
          throw new HttpError(409, 'not_offered', `${action} is not offered for an ${ifbt2.RECEIVER_TYPES[type] ?? ''} receiver${ifbt2.irActionsFor(type).length ? `; it takes ${ifbt2.irActionsFor(type).join(' and ')}` : ''}`);
        }
        const ok = await d.irChannel(ch, action);
        report(d.state.main);
        emit(X('irSync'), { channels: { [ch]: READY } });
        emit(X('irSyncResult'), { channels: { [ch]: `${action}: ${ok ? 'done' : 'failed'} ${clockTime()}` } });
        if (!ok) throw new HttpError(409, 'ir_failed', `${action} on channel ${ch} failed: hold the receiver's IR port close to the IFBT2's and try again`);
        return undefined;
      }
      case 'panelLock':
        return report(await d.setFrame('panelLock', v.bool()));
      case 'lcdBrightness':
        return report(await d.setFrame('lcdBrightness', v.option(ifbt2.LCD_BRIGHTNESS)));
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
