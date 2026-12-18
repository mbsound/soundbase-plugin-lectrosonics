// The DSQD on the contract: its product, card, state and settings.

import { HttpError } from '@soundbase/plugin-shell';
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
  // In vector (or ratio) diversity the two channels of a pair are one receiver:
  // the pair's first channel takes antenna A, its second antenna B, and both
  // cards show both levels. Audio comes from the first channel.
  const leaderOf = (i) => dsqd.pairLeader(i + 1) - 1;
  const paired = (i) => rx?.[leaderOf(i)]?.diversity === dsqd.DIVERSITY_COMBINED;
  const rf = (f) => (f.rssiRaw > 0 ? f.rfDbm : -107);
  emit('meters', {
    timestamp: Date.now(),
    channels: Object.fromEntries(
      fast.map((f, i) => {
        if (paired(i)) {
          const a = fast[leaderOf(i)];
          const b = fast[leaderOf(i) + 1];
          const on = live(leaderOf(i)) || live(leaderOf(i) + 1);
          return [
            i + 1,
            on
              ? { rf1: rf(a), rf2: rf(b), af: a.audioDb, afPeakLevel: a.audioPeakDb, txOn: true, pllLocked: a.pllLock && b.pllLock }
              : { rf1: rf(a), rf2: rf(b), txOn: false, pllLocked: a.pllLock && b.pllLock },
          ];
        }
        return [
          i + 1,
          live(i)
            ? { rf1: f.rfDbm, af: f.audioDb, afPeakLevel: f.audioPeakDb, div1: f.antennaA, div2: !f.antennaA, txOn: true, pllLocked: f.pllLock }
            : { rf1: rf(f), txOn: false, pllLocked: f.pllLock },
        ];
      }),
    ),
  });
  emit(X('diversityPaired'), perChannel(fast, (f, i) => paired(i)));
  emit(X('rfLabel'), perChannel(fast, (f, i) => (paired(i) ? 'Ant A' : 'RF')));
  // a paired receiver's transmitter battery is read on the pair's first channel
  const batteryOf = (i) => (paired(i) ? leaderOf(i) : i);
  emit('battery', { timestamp: Date.now(), channels: Object.fromEntries(fast.map((f, i) => [i + 1, live(batteryOf(i)) ? { percent: fast[batteryOf(i)].batteryPercent } : {}])) });
  emit(X('link'), perChannel(fast, (f, i) => live(i)));
  emit(X('antenna'), perChannel(fast, (f, i) => (paired(i) ? 'A+B' : live(i) ? (f.antennaA ? 'A' : 'B') : '')));
  emit(X('txMute'), perChannel(fast, (f, i) => live(i) && f.txMute));
  emit(X('keysMatch'), perChannel(fast, (f) => f.keysMatch));
  emit(X('batteryVolts'), perChannel(fast, (f, i) => (live(i) ? f.batteryVolts.toFixed(2) : '')));
  emit(X('batteryTimer'), perChannel(fast, (f, i) => (live(i) ? hhmm(f.batteryTimerMin) : '')));
  emit(X('batteryWarning'), perChannel(fast, (f, i) => (live(i) ? batteryWarning(f) : '')));
  emit(X('talkbackActive'), perChannel(fast, (f) => f.talkbackActive));
  // The channel whose output carries another channel's talkback: "TBO", lit
  // while that transmitter's talk switch is held. The rest of the time the
  // output carries its own channel's audio.
  if (rx) {
    const sources = (ch) => rx.map((r, i) => i).filter((i) => rx[i].talkback && rx[i].powered && rx[i].talkbackOutput === ch && i + 1 !== ch);
    emit(X('talkbackFrom'), perChannel(fast, (f, i) => sources(i + 1).map((s) => `Ch ${s + 1}`).join(', ')));
    emit(X('talkbackOutActive'), perChannel(fast, (f, i) => sources(i + 1).some((s) => fast[s].talkbackActive)));
  }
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
  emit(X('talkbackOutput'), perChannel(rx, (r) => outputLabel(r.talkbackOutput)));
}

export function reportTx(emit, tx, rx, fast) {
  emit(X('txName'), perChannel(tx, (t, i) => (fast?.[i]?.link ? t.live.name : t.staged.name)));
  emit(X('txBlock'), perChannel(tx, (t, i) => (rx && dsqd.isHybrid(rx[i].compat) ? t.staged.block : '')));
  emit(X('txType'), perChannel(tx, (t) => t.live.type));
  // digital: what the transmitter reports; hybrid: what the receiver holds for it; other modes have none
  emit(X('batteryType'), perChannel(tx, (t, i) => {
    const compat = rx?.[i]?.compat;
    const type = dsqd.isDigital(compat) ? (fast?.[i]?.link ? t.live.batteryType : null) : dsqd.isHybrid(compat) ? t.staged.batteryType : null;
    return type == null ? '' : (dsqd.BATTERY_TYPES[type] ?? `Type ${type}`);
  }));
}

export function reportMf(emit, mf) {
  emit('deviceName', mf.description);
  emit(X('ipAddress'), mf.ip);
  emit(X('macAddress'), mf.mac);
  emit(X('panelLock'), mf.panelLock);
}

/**
 * Group tuning: groups U-X are lists of up to 32 frequencies stored in the
 * unit. With a group selected the receiver steps through that list; any
 * frequency can still be set. The card shows the entry the channel is on,
 * "U-03", or "U --" when its frequency is not in the group.
 */
const groupOf = (ug, r) => (r && r.groupTuning > 0 ? ug?.[r.groupTuning - 1] ?? null : null);
const entryLabel = (n, khz) => `${String(n).padStart(2, '0')} · ${(khz / 1000).toFixed(3)} MHz`;
export const groupEntries = (group) => (group?.frequencies ?? []).map((khz, i) => entryLabel(i + 1, khz));

export function reportGroups(emit, rx, ug) {
  if (!rx) return;
  emit(X('groupChannel'), perChannel(rx, (r) => {
    if (!r.groupTuning) return '';
    const letter = dsqd.GROUP_TUNING[r.groupTuning] ?? '?';
    const at = groupOf(ug, r)?.frequencies.indexOf(r.frequencyKhz) ?? -1;
    return at >= 0 ? `${letter}-${String(at + 1).padStart(2, '0')}` : `${letter} --`;
  }));
  emit(X('groupEntry'), perChannel(rx, (r) => {
    const g = groupOf(ug, r);
    const at = g?.frequencies.indexOf(r.frequencyKhz) ?? -1;
    return at >= 0 ? entryLabel(at + 1, r.frequencyKhz) : '';
  }));
}

/** Talkback leaves on another channel's output: "Ch 1" .. "Ch 4". */
const outputLabel = (n) => `Ch ${n}`;
const outputChoices = (ch) => Array.from({ length: dsqd.CHANNELS }, (_, i) => i + 1).filter((n) => n !== ch).map(outputLabel);

/**
 * Why channel `ch` cannot take talkback, or null. In frequency diversity a
 * pair's first channel can send its talkback out on the second channel; that
 * output then carries it, and the second channel's own talkback is off.
 */
function talkbackBlocked(rx, ch) {
  const r = rx[ch - 1];
  if (!dsqd.talkbackAvailable(r.compat)) return `channel ${ch} is in ${dsqd.compatLabel(r.compat)}, which carries no talkback`;
  const lead = rx[dsqd.pairLeader(ch) - 1];
  if (dsqd.pairLeader(ch) !== ch && lead.diversity === dsqd.DIVERSITY_FREQUENCY && lead.talkback && lead.talkbackOutput === ch) {
    return `channel ${ch} carries the talkback of channel ${dsqd.pairLeader(ch)}`;
  }
  return null;
}

const reportTt = (emit, tt) => emit(X('testTone'), perChannel(tt, (on) => on));

const CHANNEL_KEYS = ['mode', 'modeShort', 'diversityMode', 'diversityPaired', 'rfLabel', 'groupChannel', 'groupEntry', 'batteryType', 'talkbackOutput', 'talkbackFrom', 'talkbackOutActive', 'link', 'txName', 'txBlock', 'txType', 'batteryVolts', 'batteryTimer', 'batteryWarning', 'txMute', 'keysMatch', 'powered', 'audioLevel', 'smartNr', 'phase', 'groupTuning', 'talkback', 'talkbackActive', 'testTone', 'antenna', 'scanning'];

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
      // one level normally; antennas A and B while the pair works as one receiver
      { type: 'meter', bind: 'meters.rf1', metric: 'RF_LEVEL', label: 'RF', labelFrom: { bind: X('rfLabel') } },
      { type: 'meter', bind: 'meters.rf2', metric: 'RF_LEVEL', label: 'Ant B', visibleWhen: { bind: X('diversityPaired') } },
      { type: 'meter', bind: 'meters.af', metric: 'AUDIO_LEVEL', label: 'Audio' },
      { type: 'value', bind: X('modeShort'), label: 'Mode', format: 'text' },
      { type: 'indicator', bind: X('link'), label: 'Link', tone: 'success' },
      { type: 'indicator', bind: X('talkbackOutActive'), label: 'TBO', tone: 'warning', visibleWhen: { bind: X('talkbackFrom') } },
      { type: 'value', bind: X('antenna'), label: 'Antenna', format: 'text' },
      { type: 'value', bind: X('groupChannel'), label: 'Group', format: 'text', visibleWhen: { bind: X('groupChannel') } },
      { type: 'indicator', bind: 'mute', label: 'Mute', tone: 'warning' },
      { type: 'value', bind: 'frequency', format: 'frequency', unit: 'MHz' },
      { type: 'battery', bind: 'battery', label: 'Battery' },
      { type: 'value', bind: X('batteryVolts'), label: 'Battery voltage', unit: 'V', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryTimer'), label: 'Battery timer', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryWarning'), label: 'Battery', format: 'text', region: 'detail' },
      { type: 'value', bind: X('batteryType'), label: 'Battery type', format: 'text', region: 'detail' },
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
      { type: 'value', bind: X('talkbackFrom'), label: 'Carries talkback of', format: 'text', region: 'detail', visibleWhen: { bind: X('talkbackFrom') } },
      { type: 'value', bind: X('talkbackOutput'), label: 'Talkback output', format: 'text', region: 'detail', visibleWhen: { bind: X('talkback') } },
      { type: 'indicator', bind: X('testTone'), label: 'Test tone', tone: 'warning', region: 'detail' },
      { type: 'indicator', bind: X('scanning'), label: 'Scanning', tone: 'warning', region: 'detail' },
    ],
    device: deviceLayout([
      { type: 'value', bind: X('audioOutputs'), label: 'Outputs', format: 'text' },
      { type: 'indicator', bind: X('panelLock'), label: 'Panel locked', tone: 'warning' },
    ]),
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
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys('testTones', 'audioOutputs')],
  },

  createDevice: ({ host, port }) => new DsqdDevice({ host, port }),
  createSimulator: () => new FakeDsqd(),

  subscribe(d, emit) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.rx));
    d.on('rx', (rx) => {
      reportRx(emit, rx, d.identity?.hardware);
      reportGroups(emit, rx, d.state.ug);
    });
    d.on('ug', (ug) => reportGroups(emit, d.state.rx, ug));
    d.on('tx', (tx) => reportTx(emit, tx, d.state.rx, d.state.fast));
    d.on('mf', (mf) => reportMf(emit, mf));
    d.on('tt', (tt) => reportTt(emit, tt));
  },

  reportAll(d, emit) {
    const { fast, rx, tx, mf, tt } = d.state;
    emit(X('testTones'), !!d.features.testTones);
    emit(X('audioOutputs'), dsqd.outputsOf(d.identity?.model));
    if (rx) reportRx(emit, rx, d.identity?.hardware);
    reportGroups(emit, rx, d.state.ug);
    if (fast) reportFast(emit, fast, rx);
    if (tx) reportTx(emit, tx, rx, fast);
    if (mf) reportMf(emit, mf);
    if (tt) reportTt(emit, tt);
  },

  propertyGroups: [
    { id: 'receiver', label: 'Receiver' },
    { id: 'talkback', label: 'Talkback' },
    { id: 'audio', label: 'Audio' },
  ],

  properties(d) {
    return [
      devProp('deviceName', 'Unit description', { type: 'string', maxLength: dsqd.DESC_BYTES }, 'deviceName'),
      chProp('channelName', 'Receiver name', { type: 'string', maxLength: dsqd.NAME_BYTES }, 'channelName'),
      chProp('frequency', 'Frequency', { type: 'number', min: dsqd.TUNING.minKhz / 1000, max: dsqd.TUNING.maxKhz / 1000, step: dsqd.TUNING.stepKhz / 1000, unit: 'MHz' }, 'frequency'),
      chProp('mute', 'Mute output', { type: 'boolean' }, 'mute'),
      // after Mute output, so it sits under Frequency in the two-column dialog
      {
        id: 'groupPreset',
        scope: 'channel',
        access: 'readOnly',
        label: 'Group preset',
        stateBinding: { key: X('groupChannel') },
        value: { type: 'string' },
        visibleWhen: { property: 'groupTuning', in: dsqd.GROUP_TUNING.slice(1) },
      },
      chProp('powered', 'Receiver powered', { type: 'boolean' }, X('powered'), { group: 'receiver' }),
      chProp('mode', 'Compatibility mode', { type: 'enum', options: MODE_LABELS }, X('mode'), { group: 'receiver' }),
      // Group tuning, then its list, so the two share a row
      chProp('groupTuning', 'Group tuning', { type: 'enum', options: [...dsqd.GROUP_TUNING] }, X('groupTuning'), { group: 'receiver' }),
      // one list per group, shown while that group is selected; a group with no entries offers none
      ...(d?.state?.ug ?? [])
        .map((g, i) => ({ g, letter: dsqd.GROUP_TUNING[i + 1] }))
        .filter(({ g }) => g.frequencies.length > 0)
        .map(({ g, letter }) =>
          chProp(`groupEntry${letter}`, `Group ${letter}${g.name && g.name !== letter ? ` (${g.name})` : ''} frequency`, { type: 'enum', options: groupEntries(g) }, X('groupEntry'), {
            group: 'receiver',
            visibleWhen: { property: 'groupTuning', in: [letter] },
          }),
        ),
      chProp('diversityMode', 'Diversity (sets both channels of the pair)', { type: 'enum', options: [...dsqd.diversityModes(d?.identity?.hardware)] }, X('diversityMode'), { group: 'receiver' }),
      // set here only in a hybrid mode; a digital transmitter is set on the transmitter itself
      chProp('batteryType', 'Transmitter battery type', { type: 'enum', options: [...dsqd.BATTERY_TYPES] }, X('batteryType'), {
        group: 'receiver',
        visibleWhen: { property: 'mode', in: dsqd.COMPAT_MODES.filter((m) => dsqd.isHybrid(m.code)).map((m) => m.label) },
      }),
      // Enable, then the output it leaves on, so the two share a row
      chProp('talkback', 'Talkback', { type: 'boolean' }, X('talkback'), {
        group: 'talkback',
        visibleWhen: { property: 'mode', in: dsqd.COMPAT_MODES.filter((m) => dsqd.talkbackAvailable(m.code)).map((m) => m.label) },
      }),
      ...Array.from({ length: dsqd.CHANNELS }, (_, i) =>
        chProp('talkbackOutput', 'Talkback output channel', { type: 'enum', options: outputChoices(i + 1) }, X('talkbackOutput'), {
          group: 'talkback',
          channelIndex: i + 1,
          visibleWhen: { property: 'talkback', in: [true] },
        }),
      ),
      chProp('audioLevel', 'Audio output level', { type: 'number', min: dsqd.AUDIO_LEVEL.min, max: dsqd.AUDIO_LEVEL.max, step: 1, unit: 'dB' }, X('audioLevel'), { group: 'audio' }),
      chProp('smartNr', 'Smart noise reduction', { type: 'enum', options: [...dsqd.SMART_NR] }, X('smartNr'), { group: 'audio' }),
      chProp('phase', 'Audio phase', { type: 'enum', options: ['Normal', 'Inverted'] }, X('phase'), { group: 'audio' }),
      chProp('testTone', 'Test tone', { type: 'boolean' }, X('testTone'), { group: 'audio' }),
    ];
  },

  async apply(d, command, emit) {
    const v = valueReader(command, dsqd.CHANNELS);
    const showRx = (rx) => {
      reportRx(emit, rx, d.identity?.hardware);
      reportGroups(emit, rx, d.state.ug);
    };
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
      case 'groupEntryU':
      case 'groupEntryV':
      case 'groupEntryW':
      case 'groupEntryX': {
        const ch = v.channel();
        const g = d.state.ug?.[dsqd.GROUP_TUNING.indexOf(command.propertyId.slice(-1)) - 1];
        const khz = g?.frequencies[v.option(groupEntries(g))];
        return showRx(await d.setChannel(ch, 'frequencyKhz', khz));
      }
      case 'batteryType': {
        const ch = v.channel();
        const type = v.option(dsqd.BATTERY_TYPES);
        if (!d.state.rx && !(await d.poll('pollrx'))) throw new Error('the DSQD did not answer pollrx; nothing was changed');
        const compat = d.state.rx[ch - 1].compat;
        if (!dsqd.isHybrid(compat)) {
          throw new HttpError(409, 'not_offered', `channel ${ch} is in ${dsqd.compatLabel(compat)}: the battery type is set on the transmitter itself in this mode`);
        }
        const tx = await d.setChannel(ch, 'txBatteryType', type);
        if (tx) reportTx(emit, tx, d.state.rx, d.state.fast);
        return undefined;
      }
      case 'talkback': {
        const ch = v.channel();
        const on = v.bool();
        if (!d.state.rx && !(await d.poll('pollrx'))) throw new Error('the DSQD did not answer pollrx; nothing was changed');
        const why = on ? talkbackBlocked(d.state.rx, ch) : null;
        if (why) throw new HttpError(409, 'not_offered', `talkback cannot be turned on: ${why}`);
        return showRx(await d.setArray(ch, 'talkback', on));
      }
      case 'talkbackOutput': {
        const ch = v.channel();
        const out = Number(outputChoices(ch)[v.option(outputChoices(ch))].slice(3));
        return showRx(await d.setArray(ch, 'talkbackOutput', out));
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
