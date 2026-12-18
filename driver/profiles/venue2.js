// The Venue 2 (VRM2WB) on the contract: its product, card, state and settings.
//
// Six slots, each a VRT2 module or empty. An empty slot reports no frequency,
// meters or battery, and `slotPresent` false.

import * as v2 from '../models/venue2.js';
import { Venue2Device } from '../models/venue2-device.js';
import { FakeVenue2 } from '../fake/fake-venue2.js';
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
  valueReader,
  productId,
  shortMode,
  snapKhz,
} from './common.js';
import { HttpError } from '@soundbase/plugin-shell';

const KEY = 'venue2';
const MODE_LABELS = v2.COMPAT_MODES.map((m) => m.label);
const PHASE = ['Normal', 'Inverted'];

function batteryWarning(f) {
  if (f.battWarn & 4) return 'Critical';
  if (f.battWarn & 2) return 'Very low';
  if (f.battWarn & 1) return 'Low';
  return 'OK';
}

const present = (fast, i) => !!fast?.[i]?.present;
const live = (fast, i) => present(fast, i) && fast[i].powered && fast[i].link;

// In Ratio diversity a slot pair (1+2, 3+4, 5+6) is one receiver: both cards
// show the pair's two signal levels, one per module, and the first slot's audio
// and transmitter.
const RATIO = v2.DIVERSITY.indexOf('Ratio');
const leaderOf = (i) => i - (i % 2);
const pairedIn = (fast, rx) => (i) => rx?.[leaderOf(i)]?.diversityMode === RATIO && present(fast, leaderOf(i)) && present(fast, leaderOf(i) + 1);

export function reportFast(emit, fast, rx) {
  const paired = pairedIn(fast, rx);
  const rfOf = (j) => (present(fast, j) && fast[j].powered ? fast[j].rfDbm : undefined);
  emit('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      fast.map((f, i) => {
        if (paired(i)) {
          const a = fast[leaderOf(i)];
          const pair = { rf1: rfOf(leaderOf(i)), rf2: rfOf(leaderOf(i) + 1) };
          if (!a.powered || !(live(fast, leaderOf(i)) || live(fast, leaderOf(i) + 1))) return [i + 1, { ...pair, txOn: false, pllLocked: a.pllLock }];
          return [i + 1, { ...pair, af: a.audioDb - 5, afPeak: a.audioRaw > v2.AUDIO_CLIP, txOn: true, pllLocked: a.pllLock }];
        }
        if (!present(fast, i) || !f.powered) return [i + 1, {}];
        if (!f.link) return [i + 1, { rf1: f.rfDbm, txOn: false, pllLocked: f.pllLock }];
        return [
          i + 1,
          {
            rf1: f.rfDbm,
            // the unit's meter clips at +5 on its own scale; that point is 0 dBFS here
            af: f.audioDb - 5,
            afPeak: f.audioRaw > v2.AUDIO_CLIP,
            div1: f.diversity === 1,
            div2: f.diversity === 2,
            txOn: true,
            pllLocked: f.pllLock,
          },
        ];
      }),
    ),
  });
  emit('battery', { timestamp: Date.now(), channels: Object.fromEntries(fast.map((f, i) => [i + 1, live(fast, i) ? { percent: f.batteryPercent, low: f.battWarn !== 0 } : {}])) });
  emit('mute', perChannel(fast, (f) => !!f.mute));
  emit(X('slotPresent'), perChannel(fast, (f) => !!f.present));
  emit(X('powered'), perChannel(fast, (f) => !!f.present && f.powered));
  emit(X('link'), perChannel(fast, (f, i) => live(fast, i)));
  emit(X('antenna'), perChannel(fast, (f, i) => (paired(i) ? 'Ratio' : live(fast, i) ? (f.diversity === 1 ? 'A' : 'B') : '')));
  emit(X('diversityPaired'), perChannel(fast, (f, i) => paired(i)));
  emit(X('rfLabel'), perChannel(fast, (f, i) => (paired(i) ? `Slot ${leaderOf(i) + 1}` : 'RF')));
  emit(X('rf2Label'), perChannel(fast, (f, i) => (paired(i) ? `Slot ${leaderOf(i) + 2}` : '')));
  emit(X('pilotTone'), perChannel(fast, (f, i) => live(fast, i) && f.pilotTone));
  emit(X('squelchBypass'), perChannel(fast, (f) => !!f.squelchBypass));
  emit(X('phase'), perChannel(fast, (f) => (f.phaseInverted ? 'Inverted' : 'Normal')));
  emit(X('batteryVolts'), perChannel(fast, (f, i) => (live(fast, i) ? f.batteryVolts.toFixed(1) : '')));
  emit(X('batteryTimer'), perChannel(fast, (f, i) => (live(fast, i) ? hhmm(f.batteryTimerMin) : '')));
  emit(X('batteryWarning'), perChannel(fast, (f, i) => (live(fast, i) ? batteryWarning(f) : '')));
  emit(X('talkbackActive'), perChannel(fast, (f) => !!f.talkbackActive));
  emit(X('scanning'), perChannel(fast, (f) => !!f.scanning));
  emit(X('inGroup'), perChannel(fast, (f) => !!f.inGroup));
}

export function reportRx(emit, rx, fast) {
  const freq = {};
  rx.forEach((r, i) => {
    if (!present(fast, i)) return;
    const khz = fast[i].scanning ? r.frequencyStoredKhz : r.frequencyKhz;
    if (khz != null) freq[i + 1] = khz / 1000;
  });
  emit('frequency', { channels: freq });
  emit('channelName', perChannel(rx, (r, i) => (present(fast, i) ? r.name : '')));
  emit(X('mode'), perChannel(rx, (r, i) => (present(fast, i) ? v2.compatLabel(r.compat) : '')));
  emit(X('modeShort'), perChannel(rx, (r, i) => (present(fast, i) ? shortMode(v2.compatLabel(r.compat)) : '')));
  emit(X('rxBlock'), perChannel(rx, (r, i) => (present(fast, i) ? r.block : '')));
  emit(X('pilotBlock'), perChannel(rx, (r, i) => (present(fast, i) ? (fast[i].scanning ? r.pilotBlockStored : r.pilotBlock) : '')));
  emit(X('audioLevel'), perChannel(rx, (r) => r.audioLevel));
  emit(X('smartNr'), perChannel(rx, (r) => v2.SMART_NR[r.smartNr] ?? String(r.smartNr)));
  emit(X('groupTuning'), perChannel(rx, (r) => v2.GROUP_TUNING[r.groupTuning] ?? String(r.groupTuning)));
  emit(X('diversityMode'), perChannel(rx, (r) => v2.DIVERSITY[r.diversityMode] ?? ''));
  emit(X('talkback'), perChannel(rx, (r) => r.talkback));
  emit(X('talkbackOutput'), perChannel(rx, (r) => outputLabel(r.talkbackOutput)));
}

export function reportTx(emit, tx, rx, fast) {
  emit(X('txName'), perChannel(tx, (t, i) => (present(fast, i) ? t.name : '')));
  emit(X('txBlock'), perChannel(tx, (t, i) => (present(fast, i) && rx && v2.isNarrowband(rx[i].block, t.block) ? t.block : '')));
  emit(X('txType'), perChannel(tx, (t) => t.type));
  emit(X('stepSize'), perChannel(tx, (t, i) => (present(fast, i) ? `${t.stepKhz} kHz` : '')));
  emit(X('txBlockSetting'), perChannel(tx, (t, i) => (present(fast, i) && rx ? (v2.isNarrowband(rx[i].block, t.block) ? t.block : WIDEBAND) : '')));
  emit(X('batteryType'), perChannel(tx, (t, i) => (present(fast, i) ? v2.BATTERY_TYPES[t.batteryType] ?? String(t.batteryType) : '')));
}

export function reportFd(emit, fd) {
  emit('deviceName', fd.description);
  emit(X('ipAddress'), fd.ip);
  emit(X('macAddress'), fd.mac);
  emit(X('panelLock'), fd.panelLock);
  emit(X('antennaPower'), v2.ANTENNA_POWER[fd.antennaPower] ?? String(fd.antennaPower));
  emit(X('backlight'), v2.BACKLIGHT[fd.backlight - 1] ?? String(fd.backlight));
  emit(X('dhcp'), fd.dhcp);
  emit(X('netmask'), fd.netmask);
  emit(X('gateway'), fd.gateway);
  emit(X('tcpPort'), fd.tcpPort);
  emit(X('baud'), fd.baud);
}

/** Talkback leaves on another slot's output: "Ch 1" .. "Ch 6". */
const outputLabel = (n) => `Ch ${n}`;
const outputChoices = (ch) => Array.from({ length: v2.CHANNELS }, (_, i) => i + 1).filter((n) => n !== ch).map(outputLabel);
/** A transmitter tuning the module's whole block; anything else is a narrowband block inside it. */
const WIDEBAND = 'Wideband';
const READY = '—';
const IR_OPTIONS = [READY, 'Send to the transmitter'];
const clockTime = () => new Date().toTimeString().slice(0, 5);
const readOnly = (id, label, key, value, extra = {}) => ({ id, access: 'readOnly', label, stateBinding: { key }, value, ...extra });
const moduleLabel = (n) => `Module ${n}`;
/** The slot a unit scans with: the one chosen, else the first fitted module. */
const scanSlotOf = (d) => d?.scanSlot ?? ((d?.state?.fast ?? []).findIndex((f) => f?.present) + 1 || 1);

/** The four user groups as editable text: name, and frequencies in MHz. */
export function reportGroupLists(emit, ug) {
  if (!ug) return;
  ug.forEach((g, i) => {
    const letter = v2.GROUP_TUNING[i + 1];
    emit(X(`group${letter}Name`), g.name);
    emit(X(`group${letter}List`), g.frequencies.map((k) => (k / 1000).toFixed(3)).join(', '));
  });
}

/** "614.4, 615 640.1" -> kHz on the 25 kHz grid inside the unit's bands; throws on anything else. */
function parseGroupList(text) {
  const tokens = String(text ?? '').split(/[,;\s]+/).filter(Boolean);
  if (tokens.length > v2.UG_SLOTS) throw new HttpError(400, 'bad_request', `a group holds at most ${v2.UG_SLOTS} frequencies; ${tokens.length} were given`);
  const range = { minKhz: v2.BLOCKS.A1.startKhz, maxKhz: v2.BLOCKS['941'].startKhz + v2.BLOCKS['941'].widthKhz - 25, stepKhz: v2.UG_STEP_KHZ };
  const out = [];
  for (const t of tokens) {
    const mhz = Number(t);
    if (!Number.isFinite(mhz)) throw new HttpError(400, 'bad_request', `"${t}" is not a frequency in MHz`);
    const khz = snapKhz(mhz * 1000, range);
    if (!out.includes(khz)) out.push(khz);
  }
  return out;
}

const reportScanModule = (emit, d) => emit(X('scanModule'), moduleLabel(scanSlotOf(d)));

/**
 * Group tuning: groups U-X are lists of up to 32 frequencies stored in the
 * unit. The card shows the entry a channel is on, "U-03", or "U --" when its
 * frequency is not in the group.
 */
const GROUP_LETTERS = v2.GROUP_TUNING.slice(1);
const groupOf = (ug, r) => (r && r.groupTuning > 0 ? ug?.[r.groupTuning - 1] ?? null : null);
const entryLabel = (n, khz) => `${String(n).padStart(2, '0')} · ${(khz / 1000).toFixed(3)} MHz`;
const groupEntries = (group) => (group?.frequencies ?? []).map((khz, i) => entryLabel(i + 1, khz));

export function reportGroups(emit, rx, ug) {
  if (!rx) return;
  emit(X('groupChannel'), perChannel(rx, (r) => {
    if (!r.groupTuning) return '';
    const letter = v2.GROUP_TUNING[r.groupTuning] ?? '?';
    const at = groupOf(ug, r)?.frequencies.indexOf(r.frequencyKhz) ?? -1;
    return at >= 0 ? `${letter}-${String(at + 1).padStart(2, '0')}` : `${letter} --`;
  }));
  emit(X('groupEntry'), perChannel(rx, (r) => {
    const g = groupOf(ug, r);
    const at = g?.frequencies.indexOf(r.frequencyKhz) ?? -1;
    return at >= 0 ? entryLabel(at + 1, r.frequencyKhz) : '';
  }));
}

const reportModules = (emit, modules) => emit(X('moduleHardware'), perChannel(modules, (m) => m));

/** Report whatever the read-back of a write carried, from the device's latest pages. */
function reportEvents(emit, d, events) {
  if (!events) return;
  const { fast, rx, tx, fd } = d.state;
  if (events.fast || events.rx) reportFast(emit, fast, rx);
  if (events.rx) reportRx(emit, rx, fast);
  if (events.rx || events.ug) reportGroups(emit, rx, d.state.ug);
  if (events.tx || events.rx) if (tx) reportTx(emit, tx, rx, fast);
  if (events.fd) reportFd(emit, fd);
}

const CHANNEL_KEYS = ['modeShort', 
  'mode',
  'link',
  'txName',
  'txBlock',
  'txType',
  'batteryVolts',
  'batteryTimer',
  'batteryWarning',
  'powered',
  'audioLevel',
  'smartNr',
  'phase',
  'groupTuning',
  'groupChannel',
  'groupEntry',
  'talkback',
  'talkbackOutput',
  'txBlockSetting',
  'irSync',
  'irSyncResult',
  'resetBatteryTimer',
  'talkbackActive',
  'antenna',
  'scanning',
  'slotPresent',
  'squelchBypass',
  'diversityMode',
  'diversityPaired',
  'rfLabel',
  'rf2Label',
  'pilotTone',
  'pilotBlock',
  'rxBlock',
  'stepSize',
  'batteryType',
  'inGroup',
  'moduleHardware',
];

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: KEY, name: 'Venue 2', displayName: 'Lectrosonics Venue 2' },
  family: { id: 'lectrosonics-venue2', name: 'Venue 2' },
  capabilities: { meters: true, name: true, frequency: true, mute: true, battery: true, spectrumAnalyzer: true },
  traits: { isReceiver: true, isRackDevice: true, channelCount: v2.CHANNELS },
  channelName: channelNameRule(v2.NAME_MAX),
  layout: {
    meterStyle: 'bar',
    channel: [
      // one level per slot; in Ratio diversity both levels of the slot pair
      { type: 'meter', bind: 'meters.rf1', metric: 'RF_LEVEL', label: 'RF', labelFrom: { bind: X('rfLabel') } },
      { type: 'meter', bind: 'meters.rf2', metric: 'RF_LEVEL', label: 'RF 2', labelFrom: { bind: X('rf2Label') }, visibleWhen: { bind: X('diversityPaired') } },
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'Audio' },
      { type: 'value', bind: X('modeShort'), label: 'Mode', format: 'text' },
      { type: 'indicator', bind: X('link'), label: 'Link', tone: 'success' },
      { type: 'value', bind: X('antenna'), label: 'Antenna', format: 'text' },
      { type: 'indicator', bind: 'mute', label: 'Mute', tone: 'warning' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz' },
      { type: 'battery', bind: 'battery', label: 'Battery' },
      { type: 'value', bind: X('txName'), label: 'Transmitter', format: 'text', region: 'detail' },
      { type: 'value', bind: X('mode'), label: 'Compatibility mode', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('slotPresent'), label: 'Module fitted', tone: 'success', region: 'detail' },
      { type: 'value', bind: X('rxBlock'), label: 'Module block', format: 'text', region: 'detail' },
      { type: 'value', bind: X('pilotBlock'), label: 'Pilot block', format: 'text', region: 'detail' },
      { type: 'value', bind: X('txBlock'), label: 'Narrowband block', format: 'text', region: 'detail' },
      { type: 'value', bind: X('stepSize'), label: 'Step size', format: 'text', region: 'detail' },
      { type: 'value', bind: X('talkbackOutput'), label: 'Talkback output', format: 'text', region: 'detail', visibleWhen: { bind: X('talkback') } },
      { type: 'value', bind: X('batteryVolts'), label: 'Battery voltage', unit: 'V', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryTimer'), label: 'Battery timer', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryWarning'), label: 'Battery', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryType'), label: 'Battery type', format: 'text', region: 'detail' },
      { type: 'value', bind: X('audioLevel'), label: 'Output level', unit: 'dBu', format: 'integer', region: 'detail' },
      { type: 'value', bind: X('smartNr'), label: 'SmartNR', format: 'text', region: 'detail' },
      { type: 'value', bind: X('groupTuning'), label: 'Group', format: 'text', region: 'detail' },
      { type: 'value', bind: X('groupChannel'), label: 'Group entry', format: 'text', region: 'detail', visibleWhen: { bind: X('groupChannel'), notEquals: '' } },
      { type: 'value', bind: X('diversityMode'), label: 'Diversity', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('pilotTone'), label: 'Pilot tone', tone: 'success', region: 'detail' },
      { type: 'indicator', bind: X('squelchBypass'), label: 'Pilot squelch bypass', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('powered'), label: 'Module powered', tone: 'success', region: 'detail' },
      { type: 'indicator', bind: X('talkbackActive'), label: 'Talkback', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('scanning'), label: 'Scanning', tone: 'warning', region: 'detail' },
      { type: 'value', bind: X('moduleHardware'), label: 'Module', format: 'text', region: 'detail' },
    ],
    device: deviceLayout([
      { type: 'indicator', bind: X('panelLock'), label: 'Panel locked', tone: 'warning' },
      { type: 'value', bind: X('antennaPower'), label: 'Antenna power', format: 'text' },
    ]),
  },
};

/** The frequency range the descriptor offers: the blocks of the fitted modules, else every block. */
function frequencySpan(d) {
  const ranges = (d?.state?.rx ?? [])
    .map((r, i) => (d.state.fast?.[i]?.present ? v2.tuningRange(r.block, null, 25) : null))
    .filter(Boolean);
  if (!ranges.length) return v2.TUNING_SPAN;
  return { minKhz: Math.min(...ranges.map((r) => r.minKhz)), maxKhz: Math.max(...ranges.map((r) => r.maxKhz)), stepKhz: 25 };
}

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: v2.IDS,
  model: v2.MODEL,
  channels: v2.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys('antennaPower', 'backlight', 'dhcp', 'netmask', 'gateway', 'tcpPort', 'baud', 'scanModule', 'allowScan', ...v2.GROUP_TUNING.slice(1).flatMap((l) => [`group${l}Name`, `group${l}List`]))],
  },

  createDevice: ({ host, port }) => new Venue2Device({ host, port }),
  createSimulator: () => new FakeVenue2(),

  subscribe(d, emit) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.rx));
    d.on('ug', (ug) => {
      reportGroups(emit, d.state.rx, ug);
      reportGroupLists(emit, ug);
    });
    d.on('rx', (rx) => {
      reportRx(emit, rx, d.state.fast);
      if (d.state.fast) reportFast(emit, d.state.fast, rx);
      reportGroups(emit, rx, d.state.ug);
      if (d.state.tx) reportTx(emit, d.state.tx, rx, d.state.fast);
    });
    d.on('tx', (tx) => reportTx(emit, tx, d.state.rx, d.state.fast));
    d.on('fd', (fd) => reportFd(emit, fd));
    d.on('modules', (m) => reportModules(emit, m));
  },

  reportAll(d, emit) {
    const { fast, rx, tx, fd, modules } = d.state;
    if (fast) reportFast(emit, fast, rx);
    if (rx) reportRx(emit, rx, fast);
    reportGroups(emit, rx, d.state.ug);
    reportGroupLists(emit, d.state.ug);
    reportScanModule(emit, d);
    emit(X('irSync'), perChannel(Array.from({ length: v2.CHANNELS }), () => READY));
    emit(X('irSyncResult'), perChannel(Array.from({ length: v2.CHANNELS }), () => ''));
    emit(X('resetBatteryTimer'), perChannel(Array.from({ length: v2.CHANNELS }), () => false));
    if (tx) reportTx(emit, tx, rx, fast);
    if (fd) reportFd(emit, fd);
    if (modules) reportModules(emit, modules);
  },

  propertyGroups: [
    { id: 'receiver', label: 'Receiver', collapsed: true },
    { id: 'audio', label: 'Audio', collapsed: true },
    { id: 'talkback', label: 'Talkback', collapsed: true },
    { id: 'transmitter', label: 'Transmitter', collapsed: true },
    { id: 'groupEdit', label: 'Tuning groups', collapsed: true },
    { id: 'frame', label: 'Front panel', collapsed: true },
    { id: 'scan', label: 'Scan', collapsed: true },
    { id: 'network', label: 'Network', collapsed: true },
  ],

  /** A module's own spectrum scan; that module receives nothing while it scans. */
  scan: {
    geometry: (unit) => v2.scanGeometry(unit?.state?.rx?.[scanSlotOf(unit) - 1]?.block),
    sweepTimeMs: 4000,
    start: (d) => d.startScan(scanSlotOf(d)),
    stop: (d) => d.stopScan(),
    read: async (d) => (await d.readScan(scanSlotOf(d))).map(v2.scanLevelDbm),
  },

  properties(d) {
    const span = frequencySpan(d);
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: v2.DESC_MAX }, 'deviceName'),
      chProp('channelName', 'Receiver name', { type: 'string', maxLength: v2.NAME_MAX }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: span.minKhz / 1000, max: span.maxKhz / 1000, step: span.stepKhz / 1000, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute output', { type: 'boolean' }, 'mute'),
      // after Mute output, so it sits under Frequency in the two-column dialog
      {
        id: 'groupPreset',
        scope: 'channel',
        access: 'readOnly',
        label: 'Group preset',
        stateBinding: { key: X('groupChannel') },
        value: { type: 'string' },
        visibleWhen: { property: 'groupTuning', in: GROUP_LETTERS },
      },
      // Group tuning, then its list, first in the section so the two always share a row
      chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...v2.GROUP_TUNING] }, X('groupTuning'), { group: 'receiver' }),
      ...(d?.state?.ug ?? [])
        .map((g, i) => ({ g, letter: v2.GROUP_TUNING[i + 1] }))
        .filter(({ g }) => g.frequencies.length > 0)
        .map(({ g, letter }) =>
          chProp(`groupEntry${letter}`, `Group ${letter}${g.name && g.name !== letter ? ` (${g.name})` : ''} frequency`, { type: 'enum', options: groupEntries(g) }, X('groupEntry'), {
            group: 'receiver',
            visibleWhen: { property: 'groupTuning', in: [letter] },
          }),
        ),
      chProp('powered', 'Module powered', { type: 'boolean' }, X('powered'), { group: 'receiver' }),
      chProp('mode', 'Compatibility mode', { type: 'enum', options: MODE_LABELS }, X('mode'), { group: 'receiver' }),
      chProp('diversityMode', 'Diversity (slot pair)', { type: 'enum', options: [...v2.DIVERSITY] }, X('diversityMode'), { group: 'receiver' }),
      chProp('squelchBypass', 'Pilot tone squelch bypass', { type: 'boolean' }, X('squelchBypass'), { group: 'receiver' }),
      // Talkback, then the output it leaves on, so the two share a row
      chProp('talkback', 'Talkback', { type: 'boolean' }, X('talkback'), { group: 'talkback' }),
      ...(d?.state?.fast
        ? d.state.fast.flatMap((f, i) =>
            f?.present
              ? [chProp('talkbackOutput', 'Talkback output channel', { type: 'enum', options: outputChoices(i + 1) }, X('talkbackOutput'), { group: 'talkback', channelIndex: i + 1, visibleWhen: { property: 'talkback', in: [true] } })]
              : [],
          )
        : [chProp('talkbackOutput', 'Talkback output channel', { type: 'enum', options: Array.from({ length: v2.CHANNELS }, (_, i) => outputLabel(i + 1)) }, X('talkbackOutput'), { group: 'talkback', visibleWhen: { property: 'talkback', in: [true] } })]),
      // the transmitter: its tuning step and block, sent to it by IR
      chProp('stepSize', 'Step size', { type: 'enum', options: [...v2.STEP_SIZES] }, X('stepSize'), { group: 'transmitter' }),
      ...(d?.state?.rx && d?.state?.fast
        ? d.state.rx.flatMap((r, i) =>
            d.state.fast[i]?.present
              ? [chProp('txBlock', 'Transmitter block', { type: 'enum', options: [WIDEBAND, ...v2.txBlocksFor(r.block)] }, X('txBlockSetting'), { group: 'transmitter', channelIndex: i + 1 })]
              : [],
          )
        : [chProp('txBlock', 'Transmitter block', { type: 'enum', options: [WIDEBAND] }, X('txBlockSetting'), { group: 'transmitter' })]),
      chProp('irSync', 'IR (hold the transmitter to the IR port)', { type: 'enum', options: IR_OPTIONS }, X('irSync'), { group: 'transmitter' }),
      { ...readOnly('irSyncResult', 'Last IR send', X('irSyncResult'), { type: 'string' }), scope: 'channel', group: 'transmitter' },
      chProp('resetBatteryTimer', 'Reset battery timer', { type: 'boolean' }, X('resetBatteryTimer'), { group: 'transmitter' }),
      // tuning groups U-X: name and frequencies
      ...v2.GROUP_TUNING.slice(1).flatMap((l) => [
        devProp(`group${l}Name`, `Group ${l} name`, { type: 'string', maxLength: v2.UG_NAME_BYTES }, X(`group${l}Name`), { group: 'groupEdit' }),
        devProp(`group${l}List`, `Group ${l} frequencies (MHz, comma-separated, up to ${v2.UG_SLOTS})`, { type: 'string' }, X(`group${l}List`), { group: 'groupEdit' }),
      ]),
      chProp('audioLevel', 'Main audio level', { type: 'number', min: v2.AUDIO_LEVEL.min, max: v2.AUDIO_LEVEL.max, step: 1, unit: 'dBu' }, X('audioLevel'), { group: 'audio' }),
      chProp('smartNr', 'Smart noise reduction', { type: 'enum', options: [...v2.SMART_NR] }, X('smartNr'), { group: 'audio' }),
      chProp('phase', 'Audio phase', { type: 'enum', options: PHASE }, X('phase'), { group: 'audio' }),
      devProp('panelLock', 'Front panel locked', { type: 'boolean' }, X('panelLock'), { group: 'frame' }),
      devProp('antennaPower', 'Antenna power', { type: 'enum', options: [...v2.ANTENNA_POWER] }, X('antennaPower'), { group: 'frame' }),
      devProp('backlight', 'LCD backlight', { type: 'enum', options: [...v2.BACKLIGHT] }, X('backlight'), { group: 'frame' }),
      // scan: one module at a time, which receives nothing meanwhile
      devProp('allowScan', 'Allow scanning (the scanning module stops receiving while a scan runs)', { type: 'boolean' }, X('allowScan'), { group: 'scan' }),
      devProp('scanModule', 'Scan with', { type: 'enum', options: d?.state?.fast ? d.state.fast.flatMap((f, i) => (f?.present ? [moduleLabel(i + 1)] : [])) : Array.from({ length: v2.CHANNELS }, (_, i) => moduleLabel(i + 1)) }, X('scanModule'), { group: 'scan' }),
      // network: shown, not changed here
      { ...readOnly('dhcp', 'DHCP', X('dhcp'), { type: 'boolean' }), scope: 'device', group: 'network' },
      { ...readOnly('ipAddress', 'IP address', X('ipAddress'), { type: 'string', format: 'ipv4' }), scope: 'device', group: 'network' },
      { ...readOnly('netmask', 'Netmask', X('netmask'), { type: 'string', format: 'subnetMask' }), scope: 'device', group: 'network' },
      { ...readOnly('gateway', 'Default gateway', X('gateway'), { type: 'string', format: 'ipv4' }), scope: 'device', group: 'network' },
      { ...readOnly('tcpPort', 'TCP port', X('tcpPort'), { type: 'number' }), scope: 'device', group: 'network' },
      { ...readOnly('macAddress', 'MAC address', X('macAddress'), { type: 'string' }), scope: 'device', group: 'network' },
      { ...readOnly('baud', 'RS-232 baud rate', X('baud'), { type: 'number' }), scope: 'device', group: 'network' },
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, v2.CHANNELS);
    const report = (events) => reportEvents(emit, d, events);
    switch (command.propertyId) {
      case 'deviceName':
        return report(await d.setDescription(v.text()));
      case 'panelLock':
        return report(await d.setFrame('panelLock', v.bool()));
      case 'antennaPower':
        return report(await d.setFrame('antennaPower', v.option(v2.ANTENNA_POWER)));
      case 'backlight':
        return report(await d.setFrame('backlight', v.option(v2.BACKLIGHT) + 1));
      case 'talkbackOutput': {
        const ch = v.channel();
        const out = Number(String(command.value ?? '').replace(/^Ch\s*/i, ''));
        if (!(out >= 1 && out <= v2.CHANNELS) || out === ch) throw new HttpError(400, 'bad_request', `talkback from channel ${ch} leaves on another channel's output: ${outputChoices(ch).join(', ')}`);
        return report(await d.setArray(ch, 'talkbackOutput', out));
      }
      case 'stepSize': {
        const ch = v.channel();
        return report(await d.setStepSize(ch, v.option(v2.STEP_SIZES) === 0 ? 25 : 100));
      }
      case 'txBlock': {
        const ch = v.channel();
        const rxBlock = d.state.rx?.[ch - 1]?.block;
        const options = [WIDEBAND, ...v2.txBlocksFor(rxBlock)];
        const pick = options[v.option(options)];
        await d.setTxBlock(ch, pick === WIDEBAND ? rxBlock : pick);
        reportTx(emit, d.state.tx, d.state.rx, d.state.fast);
        return report({ rx: true, fast: true });
      }
      case 'irSync': {
        const ch = v.channel();
        const action = IR_OPTIONS[v.option(IR_OPTIONS)];
        if (action === READY) return undefined;
        const ok = await d.irSend(ch);
        emit(X('irSync'), { channels: { [ch]: READY } });
        emit(X('irSyncResult'), { channels: { [ch]: `Sent: ${ok ? 'done' : 'failed'} ${clockTime()}` } });
        if (!ok) throw new HttpError(409, 'ir_failed', 'the Venue 2 stayed busy with an earlier IR send; wait a moment and send again');
        return undefined;
      }
      case 'resetBatteryTimer': {
        const ch = v.channel();
        if (v.bool()) report(await d.resetBatteryTimer(ch));
        emit(X('resetBatteryTimer'), { channels: { [ch]: false } });
        return undefined;
      }
      case 'scanModule': {
        const options = (d.state.fast ?? []).flatMap((f, i) => (f?.present ? [moduleLabel(i + 1)] : []));
        const slot = Number(options[v.option(options)].replace('Module ', ''));
        if ((d.state.fast ?? []).some((f) => f?.scanning)) throw new HttpError(409, 'scan_running', 'a scan is running: stop it before choosing another module');
        d.scanSlot = slot;
        return reportScanModule(emit, d);
      }
      case 'groupUName':
      case 'groupVName':
      case 'groupWName':
      case 'groupXName':
      case 'groupUList':
      case 'groupVList':
      case 'groupWList':
      case 'groupXList': {
        const id = command.propertyId;
        const g = v2.GROUP_TUNING.indexOf(id[5]);
        const ug = await d.setUserGroup(g, id.endsWith('Name') ? { name: v.text() } : { frequencies: parseGroupList(v.text()) });
        reportGroupLists(emit, ug);
        return reportGroups(emit, d.state.rx, ug);
      }
      case 'channelName': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'name', v.text()));
      }
      case 'frequency': {
        const ch = v.channel();
        return report(await d.setFrequency(ch, v.num() * 1000));
      }
      case 'groupEntryU':
      case 'groupEntryV':
      case 'groupEntryW':
      case 'groupEntryX': {
        const ch = v.channel();
        const g = d.state.ug?.[v2.GROUP_TUNING.indexOf(command.propertyId.slice(-1)) - 1];
        const khz = g?.frequencies[v.option(groupEntries(g))];
        return report(await d.setFrequency(ch, khz));
      }
      case 'mute': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'mute', v.bool()));
      }
      case 'powered': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'powered', v.bool()));
      }
      case 'phase': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'phaseInverted', v.option(PHASE) === 1));
      }
      case 'smartNr': {
        const ch = v.channel();
        return report(await d.setChannel(ch, 'smartNr', v.option(v2.SMART_NR)));
      }
      case 'audioLevel': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'audioLevel', clamp(Math.round(v.num()), v2.AUDIO_LEVEL.min, v2.AUDIO_LEVEL.max)));
      }
      case 'squelchBypass': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'squelchBypass', v.bool()));
      }
      case 'groupTuning': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'groupTuning', v.option(v2.GROUP_TUNING)));
      }
      case 'mode': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'compat', v2.COMPAT_MODES[v.option(MODE_LABELS)].code));
      }
      case 'talkback': {
        const ch = v.channel();
        return report(await d.setArray(ch, 'talkback', v.bool()));
      }
      case 'diversityMode': {
        const ch = v.channel();
        return report(await d.setDiversity(ch, v.option(v2.DIVERSITY)));
      }
      default:
        throw v.unknown();
    }
  },
};
