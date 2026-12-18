// The OctoPack2 on the contract: its product, card, state and settings.
//
// Eight channels in four slots of two. A channel whose slot has no module
// reports slotPresent=false, no frequency (null) and no meters or battery.
// The unit has no output mute, so the card carries no mute control.

import { HttpError } from '@soundbase/plugin-shell';
import * as op from '../models/octopack2.js';
import { OctoPack2Device } from '../models/octopack2-device.js';
import { FakeOctoPack2 } from '../fake/fake-octopack2.js';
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

const KEY = 'octopack2';
const PHASE = ['Normal', 'Inverted'];
const READY = '—';
const SEND_TO_TX = 'Send settings to transmitter';
const IR_OPTIONS = [READY, SEND_TO_TX];
const TIMER_TYPES = op.BATTERY_TYPES.filter((_, i) => op.isTimerBattery(i));
const clockTime = () => new Date().toTimeString().slice(0, 5);
const readOnly = (id, label, key, value, extra = {}) => ({ id, access: 'readOnly', label, stateBinding: { key }, value, ...extra });
/** A 409 for what the channel's module cannot do as it stands. */
const refused = (msg) => new HttpError(409, 'not_offered', msg);

function batteryWarning(f) {
  if (f.battWorst) return 'Critical';
  if (f.battCritical) return 'Critical';
  if (f.battLow) return 'Low';
  return 'OK';
}

const live = (f) => f.present && f.powered && f.link;
const moduleRx = (rx, i) => rx?.[2 * Math.floor(i / 2)];

export function reportFast(emit, fast, tx) {
  emit('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      fast.map((f, i) => [
        i + 1,
        !f.present
          ? {}
          : live(f)
            ? { rf1: f.rfDbm, lqi: f.rssiPercent, af: f.audioDb, afPeak: f.audioClip, div1: f.diversity === 1, div2: f.diversity === 2, txOn: true, pllLocked: f.pllLock }
            : f.powered
              ? { rf1: f.rfDbm, lqi: f.rssiPercent, txOn: false, pllLocked: f.pllLock }
              : { txOn: false },
      ]),
    ),
  });
  emit('battery', { timestamp: Date.now(), channels: Object.fromEntries(fast.map((f, i) => [i + 1, live(f) ? { percent: f.batteryPercent } : {}])) });
  const timerType = (i) => op.isTimerBattery(tx?.[i]?.batteryType);
  emit(X('slotPresent'), perChannel(fast, (f) => f.present));
  emit(X('powered'), perChannel(fast, (f) => f.present && f.powered));
  emit(X('link'), perChannel(fast, (f) => live(f)));
  emit(X('antenna'), perChannel(fast, (f) => (live(f) ? (f.diversity === 1 ? 'A' : 'B') : '')));
  emit(X('pilotTone'), perChannel(fast, (f) => live(f) && f.pilotTone));
  emit(X('pilotSquelchBypass'), perChannel(fast, (f) => f.present && f.pilotBypass));
  emit(X('phase'), perChannel(fast, (f) => (f.present ? (f.phaseInverted ? 'Inverted' : 'Normal') : '')));
  emit(X('batteryVolts'), perChannel(fast, (f, i) => (live(f) && !timerType(i) ? f.batteryVolts.toFixed(2) : '')));
  emit(X('batteryTimer'), perChannel(fast, (f) => (live(f) ? hhmm(f.batteryTimerMin) : '')));
  emit(X('batteryWarning'), perChannel(fast, (f) => (live(f) ? batteryWarning(f) : '')));
  emit(X('talkbackActive'), perChannel(fast, (f) => live(f) && f.talkbackActive));
  emit(X('scanning'), perChannel(fast, (f) => f.present && f.scanning));
}

export function reportRx(emit, rx, fast) {
  const fitted = (i) => !!fast?.[i]?.present && op.blockRange(rx[i].block) != null;
  emit('frequency', perChannel(rx, (r, i) => {
    if (!fitted(i)) return null;
    const khz = fast[i].scanning ? r.frequencyStoredKhz : r.frequencyKhz;
    return khz == null ? null : khz / 1000;
  }));
  emit('channelName', perChannel(rx, (r, i) => (fast?.[i]?.present ? r.name : '')));
  emit(X('mode'), perChannel(rx, (r, i) => (fitted(i) ? op.compatLabel(r.compat, r.block) : '')));
  emit(X('modeShort'), perChannel(rx, (r, i) => (fitted(i) ? shortMode(op.compatLabel(r.compat, r.block)) : '')));
  emit(X('moduleType'), perChannel(rx, (r, i) => (fast?.[i]?.present ? op.moduleType(r.block) : '')));
  emit(X('moduleBand'), perChannel(rx, (r, i) => (fast?.[i]?.present ? r.block : '')));
  emit(X('moduleId'), perChannel(rx, (r, i) => (fast?.[i]?.present ? r.moduleId : '')));
  emit(X('pilotBlock'), perChannel(rx, (r, i) => (fitted(i) ? String(fast[i].scanning ? r.pilotBlockStored : r.pilotBlock) : '')));
  emit(X('audioLevel'), perChannel(rx, (r) => r.audioLevel));
  emit(X('smartNr'), perChannel(rx, (r) => op.SMART_NR[r.smartNr] ?? String(r.smartNr)));
  emit(X('groupTuning'), perChannel(rx, (r, i) => (fitted(i) ? op.groupTuningLabel(r.groupTuning, r.block) : '')));
  emit(X('diversityMode'), perChannel(rx, (r, i) => op.DIVERSITY_MODES[moduleRx(rx, i).diversityMode] ?? ''));
  emit(X('mixMode'), perChannel(rx, (r) => op.MIX_MODES[r.mixMode] ?? String(r.mixMode)));
  emit(X('mixTrim'), perChannel(rx, (r) => (r.mixTrim ? -r.mixTrim : 0)));
  emit(X('modulePanelLock'), perChannel(rx, (r, i) => !!fast?.[i]?.present && r.panelLock));
  emit(X('moduleBacklight'), perChannel(rx, (r, i) => (fast?.[i]?.present ? (op.BACKLIGHT[r.backlight] ?? '') : '')));
  emit(X('talkbackEnable'), perChannel(rx, (r, i) => !!fast?.[i]?.present && !!moduleRx(rx, i).talkbackEnable));
  emit(X('batteryAlert'), perChannel(rx, (r) => r.batteryAlertMin));
}

/**
 * Group tuning. Factory groups A-D come from the module's band; user groups U
 * and V are read from the unit. The card shows the entry a channel is on,
 * "A-05", or "A --" when its frequency is not in the group.
 */
const GROUP_LETTERS = new Set(['A', 'B', 'C', 'D', 'U', 'V']);
const entryLabel = (n, khz) => `${String(n).padStart(2, '0')} · ${(khz / 1000).toFixed(3)} MHz`;
export const groupEntries = (freqs) => freqs.map((khz, i) => entryLabel(i + 1, khz));
const groupLetterOf = (r) => op.groupTuningLabel(r.groupTuning, r.block);

export function reportGroups(emit, rx, fast, ug) {
  if (!rx) return;
  const at = (r, i) => {
    const letter = groupLetterOf(r);
    if (!fast?.[i]?.present || !GROUP_LETTERS.has(letter)) return null;
    const freqs = op.groupFrequencies(r.block, letter, ug?.[Math.floor(i / 2)]);
    const khz = fast[i].scanning ? r.frequencyStoredKhz : r.frequencyKhz;
    return { letter, index: freqs.indexOf(khz), khz };
  };
  emit(X('groupChannel'), perChannel(rx, (r, i) => {
    const g = at(r, i);
    return g ? (g.index >= 0 ? `${g.letter}-${String(g.index + 1).padStart(2, '0')}` : `${g.letter} --`) : '';
  }));
  emit(X('groupEntry'), perChannel(rx, (r, i) => {
    const g = at(r, i);
    return g && g.index >= 0 ? entryLabel(g.index + 1, g.khz) : '';
  }));
}

export function reportTx(emit, tx, fast) {
  const present = (i) => fast?.[i]?.present ?? true;
  emit(X('txBlock'), perChannel(tx, (t, i) => (present(i) ? t.block : '')));
  emit(X('batteryType'), perChannel(tx, (t, i) => (present(i) ? (op.BATTERY_TYPES[t.batteryType] ?? String(t.batteryType)) : '')));
  emit(X('txStepSize'), perChannel(tx, (t, i) => (present(i) ? `${t.stepKhz} kHz` : '')));
  emit(X('block606'), perChannel(tx, (t, i) => present(i) && t.block === '606'));
}

export function reportFd(emit, fd) {
  emit('deviceName', fd.description);
  emit(X('ipAddress'), fd.ip);
  emit(X('macAddress'), fd.mac);
  emit(X('dhcp'), fd.dhcp);
  emit(X('netmask'), fd.netmask);
  emit(X('gateway'), fd.gateway);
  emit(X('tcpPort'), fd.tcpPort);
}

/** "512.125, 518.55 527.3" -> kHz on the 25 kHz grid of the module's band; throws on anything else. */
export function parseGroupList(text, block) {
  const tokens = String(text ?? '').split(/[,;\s]+/).filter(Boolean);
  if (tokens.length > op.UG_MAX_ENTRIES) throw new HttpError(400, 'bad_request', `a user group holds at most ${op.UG_MAX_ENTRIES} frequencies; ${tokens.length} were given`);
  const win = op.tuningWindow(block, 25);
  const out = [];
  for (const t of tokens) {
    const mhz = Number(t);
    if (!Number.isFinite(mhz)) throw new HttpError(400, 'bad_request', `"${t}" is not a frequency in MHz`);
    const khz = snapKhz(mhz * 1000, win);
    if (!out.includes(khz)) out.push(khz);
  }
  return out;
}

// User groups are held per module as group channel indexes; they are shown in
// MHz once the module's band is known.
export function reportUg(emit, ug, rx) {
  if (!rx) return;
  const text = (i, id) => {
    const block = moduleRx(rx, i)?.block;
    const list = ug[Math.floor(i / 2)]?.[id] ?? [];
    return list
      .map((idx) => op.groupIndexToKhz(idx, block))
      .filter((k) => k != null)
      .map((k) => (k / 1000).toFixed(3))
      .join(', ');
  };
  emit(X('userGroupU'), perChannel(rx, (r, i) => text(i, 'U')));
  emit(X('userGroupV'), perChannel(rx, (r, i) => text(i, 'V')));
}

export function reportAux(emit, aux) {
  emit(X('moduleFirmware'), perChannel(Array.from({ length: op.CHANNELS }), (_, i) => aux[Math.floor(i / 2)] ?? ''));
}

const CHANNEL_KEYS = ['modeShort', 
  'slotPresent',
  'moduleType',
  'moduleBand',
  'moduleId',
  'moduleFirmware',
  'mode',
  'link',
  'antenna',
  'powered',
  'pilotTone',
  'pilotSquelchBypass',
  'pilotBlock',
  'phase',
  'audioLevel',
  'smartNr',
  'groupTuning',
  'diversityMode',
  'mixMode',
  'modulePanelLock',
  'txBlock',
  'batteryType',
  'txStepSize',
  'batteryVolts',
  'batteryTimer',
  'batteryWarning',
  'talkbackActive',
  'scanning',
  'userGroupU',
  'userGroupV',
  'groupChannel',
  'groupEntry',
  'mixTrim',
  'moduleBacklight',
  'talkbackEnable',
  'batteryAlert',
  'block606',
  'irSync',
  'irSyncResult',
];
const DEVICE_KEYS = ['dhcp', 'netmask', 'gateway', 'tcpPort', 'allowScan'];

const fittedOnly = { bind: X('slotPresent') };

const PRODUCT = {
  deviceTypeId: productId(KEY),
  manufacturer: MANUFACTURER,
  model: { id: KEY, name: 'OctoPack2', displayName: 'Lectrosonics OctoPack2' },
  family: { id: 'lectrosonics-octopack2', name: 'OctoPack2' },
  capabilities: { meters: true, name: true, frequency: true, battery: true, spectrumAnalyzer: true },
  traits: { isReceiver: true, isRackDevice: true, channelCount: op.CHANNELS },
  channelName: channelNameRule(op.NAME_MAX),
  layout: {
    meterStyle: 'bar',
    channel: [
      { type: 'meter', bind: 'meters.rf1', metric: 'RF_LEVEL', label: 'RF' },
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'Audio' },
      { type: 'value', bind: X('modeShort'), label: 'Mode', format: 'text', visibleWhen: fittedOnly },
      { type: 'value', bind: X('groupChannel'), label: 'Group', format: 'text', visibleWhen: { bind: X('groupChannel') } },
      { type: 'indicator', bind: X('link'), label: 'Link', tone: 'success', visibleWhen: fittedOnly },
      { type: 'value', bind: X('antenna'), label: 'Antenna', format: 'text', visibleWhen: fittedOnly },
      { type: 'value', bind: X('moduleType'), label: 'Module', format: 'text' },
      { type: 'value', bind: X('mode'), label: 'Compatibility mode', format: 'text', region: 'detail' },
      { type: 'indicator', bind: X('slotPresent'), label: 'Module fitted', tone: 'success', region: 'detail' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz', visibleWhen: fittedOnly },
      { type: 'battery', bind: 'battery', label: 'Battery', visibleWhen: fittedOnly },
      { type: 'value', bind: X('moduleBand'), label: 'Band', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('pilotBlock'), label: 'Pilot block', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('powered'), label: 'Module powered', tone: 'success', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('pilotTone'), label: 'Pilot tone', tone: 'success', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('pilotSquelchBypass'), label: 'Pilot squelch bypassed', tone: 'warning', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('batteryVolts'), label: 'Battery voltage', unit: 'V', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('batteryTimer'), label: 'Battery timer', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('batteryWarning'), label: 'Battery', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('batteryType'), label: 'Battery type', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('txBlock'), label: 'Transmitter block', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('txStepSize'), label: 'Transmitter step', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('audioLevel'), label: 'Output level', unit: 'dBu', format: 'integer', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('phase'), label: 'Phase', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('smartNr'), label: 'SmartNR', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('groupTuning'), label: 'Group', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('userGroupU'), label: 'User group U', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('userGroupV'), label: 'User group V', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('diversityMode'), label: 'Diversity', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('mixMode'), label: 'Mix', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('mixTrim'), label: 'Mix trim', unit: 'dB', format: 'integer', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('talkbackEnable'), label: 'Talkback enabled', tone: 'warning', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('block606'), label: 'Transmitter on block 606', tone: 'warning', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('talkbackActive'), label: 'Talkback', tone: 'warning', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('scanning'), label: 'Scanning', tone: 'warning', region: 'detail', visibleWhen: fittedOnly },
      { type: 'indicator', bind: X('modulePanelLock'), label: 'Module panel locked', tone: 'warning', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('moduleId'), label: 'Module hardware', format: 'text', region: 'detail', visibleWhen: fittedOnly },
      { type: 'value', bind: X('moduleFirmware'), label: 'Module firmware', format: 'text', region: 'detail', visibleWhen: fittedOnly },
    ],
    device: deviceLayout(),
  },
};

/** A 400 for a value the channel's module does not offer. */
const notOffered = (msg) => new HttpError(400, 'bad_request', msg);

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: op.IDS,
  model: op.MODEL,
  channels: op.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys(...DEVICE_KEYS)],
  },

  /**
   * The unit's own scan: every powered module sweeps its band, and the
   * spectrum view shows them side by side on one 100 kHz grid. The scanning
   * modules' receivers carry no audio meanwhile.
   */
  scan: {
    geometry: (d) => (d ? d.scanGeometry() : op.SCAN_DEFAULT),
    sweepTimeMs: 3000,
    start: (d) => d.startScan(),
    stop: (d) => d.stopScan(),
    read: async (d) => (await d.readScan()).map(op.rssiToDbm),
  },

  createDevice: ({ host, port }) => new OctoPack2Device({ host, port }),
  createSimulator: () => new FakeOctoPack2(),

  subscribe(d, emit) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.tx));
    d.on('rx', (rx) => {
      reportRx(emit, rx, d.state.fast);
      if (d.state.ug) reportUg(emit, d.state.ug, rx);
      reportGroups(emit, rx, d.state.fast, d.state.ug);
    });
    d.on('tx', (tx) => reportTx(emit, tx, d.state.fast));
    d.on('fd', (fd) => reportFd(emit, fd));
    d.on('ug', (ug) => {
      reportUg(emit, ug, d.state.rx);
      reportGroups(emit, d.state.rx, d.state.fast, ug);
    });
    d.on('aux', (aux) => reportAux(emit, aux));
  },

  reportAll(d, emit) {
    const { fast, rx, tx, fd, ug, aux } = d.state;
    if (fast) reportFast(emit, fast, tx);
    if (rx) reportRx(emit, rx, fast);
    if (tx) reportTx(emit, tx, fast);
    if (fd) reportFd(emit, fd);
    if (ug) reportUg(emit, ug, rx);
    reportGroups(emit, rx, fast, ug);
    if (aux) reportAux(emit, aux);
    emit(X('irSync'), perChannel(Array.from({ length: op.CHANNELS }), () => READY));
    emit(X('irSyncResult'), perChannel(Array.from({ length: op.CHANNELS }), () => ''));
  },

  propertyGroups: [
    { id: 'receiver', label: 'Receiver', collapsed: true },
    { id: 'audio', label: 'Audio', collapsed: true },
    { id: 'transmitter', label: 'Transmitter', collapsed: true },
    { id: 'irSync', label: 'IR sync', collapsed: true },
    { id: 'groupEdit', label: 'Tuning groups', collapsed: true },
    { id: 'frontPanel', label: 'Front panel', collapsed: true },
    { id: 'scan', label: 'Scan', collapsed: true },
    { id: 'network', label: 'Network', collapsed: true },
  ],

  properties(d) {
    const rx = d?.state?.rx;
    const fast = d?.state?.fast;
    const fitted = (i) => !!fast?.[i]?.present && op.blockRange(rx?.[i]?.block) != null;
    // group tuning and its lists depend on each slot's module, so they are described per channel
    const groupProps = [];
    if (!rx || !fast) {
      groupProps.push(chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...op.SRB_GROUP_TUNING] }, X('groupTuning'), { group: 'receiver' }));
    } else {
      rx.forEach((r, i) => {
        if (!fitted(i)) return;
        const at = { group: 'receiver', channelIndex: i + 1 };
        groupProps.push(chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...op.groupTuningList(r.block)] }, X('groupTuning'), at));
        for (const letter of GROUP_LETTERS) {
          const freqs = op.groupFrequencies(r.block, letter, d.state.ug?.[Math.floor(i / 2)]);
          if (!freqs.length) continue;
          groupProps.push(
            chProp(`groupEntry${letter}`, `Group ${letter} frequency`, { type: 'enum', options: groupEntries(freqs) }, X('groupEntry'), {
              ...at,
              visibleWhen: { property: 'groupTuning', in: [letter] },
            }),
          );
        }
      });
    }
    const srcOnly = { property: 'moduleType', in: [op.MODULE_TYPES.SRC] };
    const ch = (id, label, value, key, group, extra = {}) => chProp(id, label, value, key, { group, ...extra });
    const ro = (id, label, key, value, scope, group, extra = {}) => ({ ...readOnly(id, label, key, value), scope, group, ...extra });
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: op.DESC_MAX }, 'deviceName'),
      chProp('channelName', 'Receiver name', { type: 'string', maxLength: op.NAME_MAX }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: op.TUNING_LIMITS.minKhz / 1000, max: op.TUNING_LIMITS.maxKhz / 1000, step: 0.025, unit: 'MHz' }, 'frequency'),
      { ...readOnly('groupPreset', 'Group preset', X('groupChannel'), { type: 'string' }), scope: 'channel', visibleWhen: { property: 'groupTuning', in: [...GROUP_LETTERS] } },
      // Group tuning, then its list, first in the section so the two always share a row
      ...groupProps,
      ro('moduleType', 'Module', X('moduleType'), { type: 'string' }, 'channel', 'receiver'),
      ro('moduleBand', 'Band', X('moduleBand'), { type: 'string' }, 'channel', 'receiver'),
      ch('powered', 'Module powered (both channels of the slot)', { type: 'boolean' }, X('powered'), 'receiver'),
      ch('mode', 'Compatibility mode', { type: 'enum', options: [...op.COMPAT_LABELS] }, X('mode'), 'receiver'),
      ch('pilotSquelchBypass', 'Pilot squelch bypass', { type: 'boolean' }, X('pilotSquelchBypass'), 'receiver'),
      ch('diversityMode', 'Diversity (Ratio joins the slot\'s two channels)', { type: 'enum', options: [...op.DIVERSITY_MODES] }, X('diversityMode'), 'receiver'),
      ch('talkbackEnable', 'Talkback (Digital Hybrid; the slot\'s second channel carries it)', { type: 'boolean' }, X('talkbackEnable'), 'receiver', { visibleWhen: srcOnly }),
      ch('audioLevel', 'Audio output level', { type: 'number', min: op.AUDIO_LEVEL.min, max: op.AUDIO_LEVEL.max, step: 1, unit: 'dBu' }, X('audioLevel'), 'audio'),
      ch('smartNr', 'Smart noise reduction', { type: 'enum', options: [...op.SMART_NR] }, X('smartNr'), 'audio'),
      ch('phase', 'Audio phase', { type: 'enum', options: PHASE }, X('phase'), 'audio'),
      ch('mixMode', 'Output mix (both channels of the slot)', { type: 'enum', options: [...op.MIX_MODES] }, X('mixMode'), 'audio'),
      ch('mixTrim', 'Mix trim', { type: 'number', min: op.MIX_TRIM.min, max: op.MIX_TRIM.max, step: 1, unit: 'dB' }, X('mixTrim'), 'audio'),
      ch('batteryType', 'Transmitter battery', { type: 'enum', options: [...op.BATTERY_TYPES] }, X('batteryType'), 'transmitter'),
      ch('batteryAlert', 'Battery timer alert', { type: 'number', min: 0, max: op.BATTERY_ALERT_MAX_MIN, step: 1, unit: 'min' }, X('batteryAlert'), 'transmitter', {
        visibleWhen: { property: 'batteryType', in: TIMER_TYPES },
      }),
      ch('txStepSize', 'Transmitter step size', { type: 'enum', options: [...op.TX_STEPS] }, X('txStepSize'), 'transmitter', { visibleWhen: srcOnly }),
      ch('block606', 'Transmitter on block 606 (both channels of the slot)', { type: 'boolean' }, X('block606'), 'transmitter', {
        visibleWhen: { property: 'moduleBand', in: [...op.BLOCK606_BANDS] },
      }),
      ch('irSync', "IR sync (hold the transmitter to the module's IR port)", { type: 'enum', options: IR_OPTIONS }, X('irSync'), 'irSync', { visibleWhen: srcOnly }),
      ro('irSyncResult', 'Last IR sync', X('irSyncResult'), { type: 'string' }, 'channel', 'irSync', { visibleWhen: srcOnly }),
      ch('userGroupU', `Group U frequencies (MHz, comma-separated, up to ${op.UG_MAX_ENTRIES}; both channels of the slot)`, { type: 'string' }, X('userGroupU'), 'groupEdit'),
      ch('userGroupV', `Group V frequencies (MHz, comma-separated, up to ${op.UG_MAX_ENTRIES}; both channels of the slot)`, { type: 'string' }, X('userGroupV'), 'groupEdit'),
      ch('modulePanelLock', "Lock the module's front panel", { type: 'boolean' }, X('modulePanelLock'), 'frontPanel'),
      ch('backlight', 'Module backlight', { type: 'enum', options: [...op.BACKLIGHT] }, X('moduleBacklight'), 'frontPanel'),
      devProp('allowScan', 'Allow scanning (every powered module stops receiving while a scan runs)', { type: 'boolean' }, X('allowScan'), { group: 'scan' }),
      // network: shown, not changed here (a change needs a restart and can take the unit off the network)
      ro('dhcp', 'DHCP', X('dhcp'), { type: 'boolean' }, 'device', 'network'),
      ro('ipAddress', 'IP address', X('ipAddress'), { type: 'string', format: 'ipv4' }, 'device', 'network'),
      ro('netmask', 'Netmask', X('netmask'), { type: 'string', format: 'subnetMask' }, 'device', 'network'),
      ro('gateway', 'Default gateway', X('gateway'), { type: 'string', format: 'ipv4' }, 'device', 'network'),
      ro('tcpPort', 'TCP port', X('tcpPort'), { type: 'number' }, 'device', 'network'),
      ro('macAddress', 'MAC address', X('macAddress'), { type: 'string' }, 'device', 'network'),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, op.CHANNELS);
    const report = (rx) => {
      if (!rx) return;
      reportRx(emit, rx, d.state.fast);
      reportGroups(emit, rx, d.state.fast, d.state.ug);
      if (d.state.fast) reportFast(emit, d.state.fast, d.state.tx);
    };
    const reportT = (tx) => {
      if (tx) reportTx(emit, tx, d.state.fast);
    };
    // the channel's module must be an SRc for these
    const needSrc = async (ch, what) => {
      const rx = await d.fitted(ch);
      if (op.moduleType(rx.block) !== op.MODULE_TYPES.SRC) throw refused(`${what} is for an SRc module; slot ${op.moduleOf(ch)} holds an ${op.moduleType(rx.block)} on block ${rx.block}`);
      return rx;
    };
    // after a coarser step, a frequency off the 100 kHz grid moves down onto it, as the unit's panel does
    const onto100 = async (ch) => {
      const r = d.state.rx[ch - 1];
      const khz = d.state.fast[ch - 1].scanning ? r.frequencyStoredKhz : r.frequencyKhz;
      if (khz != null && khz % 100 !== 0) return d.setFrequency(ch, Math.floor(khz / 100) * 100);
      return d.state.rx;
    };
    switch (command.propertyId) {
      case 'deviceName': {
        const fd = await d.setDescription(v.text());
        if (fd) reportFd(emit, fd);
        return undefined;
      }
      case 'channelName': {
        const ch = v.channel();
        return report(await d.setName(ch, v.text()));
      }
      case 'frequency': {
        const ch = v.channel();
        const mhz = v.num();
        const rx = await d.fitted(ch);
        const tx = d.state.tx?.[ch - 1];
        const step = op.tuningStepKhz(rx.block, rx.groupTuning, tx?.stepKhz);
        const khz = snapKhz(mhz * 1000, op.tuningWindow(rx.block, step, tx?.block));
        return report(await d.setFrequency(ch, khz));
      }
      case 'powered': {
        const ch = v.channel();
        return report(await d.setPowered(ch, v.bool()));
      }
      case 'mode': {
        const ch = v.channel();
        const label = op.COMPAT_LABELS[v.option(op.COMPAT_LABELS)];
        const rx = await d.fitted(ch);
        const code = op.compatCodeFor(label, rx.block, ch);
        if (code == null) throw notOffered(`${label} is not a mode of the ${op.moduleType(rx.block)} module on channel ${ch}`);
        return report(await d.setVector(ch, 'compat', code));
      }
      case 'groupTuning': {
        const ch = v.channel();
        const rx = await d.fitted(ch);
        const list = op.groupTuningList(rx.block);
        if (!list.includes(command.value)) {
          v.option(op.SRB_GROUP_TUNING);
          throw notOffered(`${command.value} is not a group of the ${op.moduleType(rx.block)} module on channel ${ch}`);
        }
        const code = list.indexOf(command.value);
        const after = await d.setVector(ch, 'groupTuning', code);
        // an SRb leaving Fine Tune is back on 100 kHz steps
        if (op.moduleType(rx.block) === op.MODULE_TYPES.SRB && code !== 1) return report(await onto100(ch));
        return report(after);
      }
      case 'groupEntryA':
      case 'groupEntryB':
      case 'groupEntryC':
      case 'groupEntryD':
      case 'groupEntryU':
      case 'groupEntryV': {
        const ch = v.channel();
        const rx = await d.fitted(ch);
        const freqs = op.groupFrequencies(rx.block, command.propertyId.slice(-1), d.state.ug?.[Math.floor((ch - 1) / 2)]);
        return report(await d.setFrequency(ch, freqs[v.option(groupEntries(freqs))]));
      }
      case 'pilotSquelchBypass': {
        const ch = v.channel();
        return report(await d.setVector(ch, 'pilotBypass', v.bool() ? 1 : 0));
      }
      case 'diversityMode': {
        const ch = v.channel();
        const mode = v.option(op.DIVERSITY_MODES);
        await d.fitted(ch);
        if (d.state.fast[ch - 1].scanning) throw refused(`slot ${op.moduleOf(ch)} is scanning; stop the scan before changing its diversity`);
        return report(await d.setModule(ch, 'diversity', mode));
      }
      case 'talkbackEnable': {
        const ch = v.channel();
        const on = v.bool();
        await needSrc(ch, 'Talkback enable');
        const first = d.state.rx[2 * (op.moduleOf(ch) - 1)];
        if (on && !first.talkbackAvailable) {
          throw refused(`talkback needs Digital Hybrid mode on channel ${2 * op.moduleOf(ch) - 1}; it is in ${op.compatLabel(first.compat, first.block)}`);
        }
        return report(await d.setModule(ch, 'talkback', on ? 1 : 0));
      }
      case 'audioLevel': {
        const ch = v.channel();
        return report(await d.setVector(ch, 'audioLevel', clamp(Math.round(v.num()), op.AUDIO_LEVEL.min, op.AUDIO_LEVEL.max)));
      }
      case 'smartNr': {
        const ch = v.channel();
        return report(await d.setVector(ch, 'smartNr', v.option(op.SMART_NR)));
      }
      case 'phase': {
        const ch = v.channel();
        return report(await d.setVector(ch, 'phase', v.option(PHASE)));
      }
      case 'mixMode': {
        const ch = v.channel();
        return report(await d.setModule(ch, 'mixMode', v.option(op.MIX_MODES)));
      }
      case 'mixTrim': {
        const ch = v.channel();
        return report(await d.setVector(ch, 'mixTrim', -clamp(Math.round(v.num()), op.MIX_TRIM.min, op.MIX_TRIM.max)));
      }
      case 'batteryType': {
        const ch = v.channel();
        return reportT(await d.setVector(ch, 'batteryType', v.option(op.BATTERY_TYPES)));
      }
      case 'batteryAlert': {
        const ch = v.channel();
        return report(await d.setVector(ch, 'batteryAlert', clamp(Math.round(v.num()), 0, op.BATTERY_ALERT_MAX_MIN)));
      }
      case 'txStepSize': {
        const ch = v.channel();
        const khz = v.option(op.TX_STEPS) === 0 ? 25 : 100;
        await needSrc(ch, 'Transmitter step size');
        reportT(await d.setVector(ch, 'txStep', op.txStepWire(khz)));
        if (khz === 100) return report(await onto100(ch));
        return undefined;
      }
      case 'block606': {
        const ch = v.channel();
        const on = v.bool();
        const rx = await needSrc(ch, 'Block 606');
        if (!op.offersBlock606(rx.block)) throw refused(`block 606 is offered on bands ${op.BLOCK606_BANDS.join(', ')}; slot ${op.moduleOf(ch)} is on ${rx.block}`);
        const out = await d.setBlock606(ch, on);
        reportT(d.state.tx);
        return report(out);
      }
      case 'irSync': {
        const ch = v.channel();
        const action = IR_OPTIONS[v.option(IR_OPTIONS)];
        if (action === READY) return undefined;
        await needSrc(ch, 'Sending settings to the transmitter');
        if (!d.state.fast[ch - 1].powered) throw refused(`slot ${op.moduleOf(ch)} is powered off; power it on to send settings`);
        const ok = await d.sendToTransmitter(ch);
        emit(X('irSync'), { channels: { [ch]: READY } });
        emit(X('irSyncResult'), { channels: { [ch]: `${action}: ${ok ? 'done' : 'failed'} ${clockTime()}` } });
        if (!ok) throw new HttpError(409, 'ir_failed', `${action} on channel ${ch} failed: hold the transmitter's IR port close to the module's and try again`);
        return undefined;
      }
      case 'userGroupU':
      case 'userGroupV': {
        const ch = v.channel();
        const rx = await d.fitted(ch);
        const ug = await d.setUserGroup(ch, command.propertyId.slice(-1), parseGroupList(v.text(), rx.block));
        reportUg(emit, ug, d.state.rx);
        reportGroups(emit, d.state.rx, d.state.fast, ug);
        return undefined;
      }
      case 'modulePanelLock': {
        const ch = v.channel();
        return report(await d.setModule(ch, 'panelLock', v.bool() ? 1 : 0));
      }
      case 'backlight': {
        const ch = v.channel();
        return report(await d.setModule(ch, 'backlight', v.option(op.BACKLIGHT)));
      }
      default:
        throw v.unknown();
    }
  },
};
