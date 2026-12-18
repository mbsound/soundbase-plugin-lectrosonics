// The M2T / M2T-X on the contract: its product, card, state and settings.
//
// Each channel is one RF carrier. Its two audio inputs are the card's two
// audio meters (left and right); the channel mute is both inputs muted. Each
// channel also holds the settings it sends its beltpack by IR; they are set
// here and reach the beltpack with the next IR "Send all". A scan a receiver
// sends the unit by IR is shown as a spectrum view.

import { HttpError } from '@soundbase/plugin-shell';
import * as m2t from '../models/m2t.js';
import * as flex from '../models/flexlist.js';
import { getList, setList } from '../flexlist-store.js';
import { UNQUOTABLE } from '../lecnet/reply.js';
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
/** Beltpack settings: property id -> the page field, how it is shown, and how a value goes back on the wire. */
const BELTPACK = Object.freeze({
  beltpackName: { field: 'name', show: (p) => p.name, wire: (v) => v.text() },
  beltpackUseTxName: { field: 'useTxName', show: (p) => p.useTxName, wire: (v) => v.bool() },
  beltpackMixMode: { field: 'mixMode', show: (p) => m2t.MIX_MODE[p.mixMode] ?? String(p.mixMode), wire: (v) => v.option(m2t.MIX_MODE) },
  beltpackMeterMode: { field: 'meterMode', show: (p) => m2t.METER_MODE[p.meterMode] ?? String(p.meterMode), wire: (v) => v.option(m2t.METER_MODE) },
  beltpackPreGain: { field: 'preGain', show: (p) => m2t.preGainLabel(p.preGain), wire: (v, d) => m2t.preGainFromLabel(m2t.preGainOptions(firmwareOf(d))[v.option(m2t.preGainOptions(firmwareOf(d)))]) },
  beltpackLimiter: { field: 'limiter', show: (p) => m2t.limiterLabel(p.limiter), wire: (v, d) => m2t.limiterFromLabel(m2t.limiterOptions(firmwareOf(d))[v.option(m2t.limiterOptions(firmwareOf(d)))]) },
  beltpackWidth: { field: 'width', show: (p) => p.width, wire: (v) => clamp(Math.round(v.num()), m2t.PERCENT.min, m2t.PERCENT.max) },
  beltpackBalance: { field: 'balance', show: (p) => p.balance, wire: (v) => clamp(Math.round(v.num()), m2t.BALANCE.min, m2t.BALANCE.max) },
  beltpackHfCorner: { field: 'hfCorner', show: (p) => m2t.HF_CORNER[p.hfCorner] ?? String(p.hfCorner), wire: (v) => v.option(m2t.HF_CORNER) },
  beltpackHfGain: { field: 'hfGain', show: (p) => m2t.HF_GAIN[p.hfGain] ?? String(p.hfGain), wire: (v) => v.option(m2t.HF_GAIN) },
  beltpackBatteryType: { field: 'batteryType', show: (p) => m2t.BATTERY_TYPE[p.batteryType] ?? String(p.batteryType), wire: (v) => v.option(m2t.BATTERY_TYPE) },
  beltpackBatteryAlert: { field: 'batteryAlert', show: (p) => p.batteryAlert ?? false, wire: (v) => v.bool() },
  beltpackLcdTimeout: { field: 'lcdTimeout', show: (p) => m2t.BP_LCD_TIMEOUT[p.lcdTimeout] ?? String(p.lcdTimeout), wire: (v) => v.option(m2t.BP_LCD_TIMEOUT) },
  beltpackLedMode: { field: 'ledMode', show: (p) => m2t.LED_MODE[p.ledMode] ?? '', wire: (v) => v.option(m2t.LED_MODE) },
  beltpackLocked: { field: 'panelLock', show: (p) => p.panelLock, wire: (v) => v.bool() },
  beltpackVolumeLock: { field: 'volumeLock', show: (p) => p.volumeLock ?? false, wire: (v) => v.bool() },
  beltpackMasterVolume: { field: 'masterVolume', show: (p) => p.masterVolume ?? 0, wire: (v) => clamp(Math.round(v.num()), m2t.PERCENT.min, m2t.PERCENT.max) },
  beltpackTaper: { field: 'taperLinear', show: (p) => (p.taperLinear == null ? '' : m2t.TAPER[p.taperLinear ? 1 : 0]), wire: (v) => v.option(m2t.TAPER) === 1 },
  beltpackEarpiece: { field: 'earpieceMono', show: (p) => (p.earpieceMono == null ? '' : m2t.EARPIECE[p.earpieceMono ? 1 : 0]), wire: (v) => v.option(m2t.EARPIECE) === 1 },
});
const BELTPACK_KEYS = [...Object.keys(BELTPACK), 'beltpackVolume1', 'beltpackVolume2'];
const CHANNEL_KEYS = ['mode', 'rfEnabled', 'rfPower', 'pllLocked', 'audioClip', 'input1Label', 'input2Label', 'irSync', 'irSyncResult', ...INPUT_KEYS, ...BELTPACK_KEYS];
/** FlexList entry fields: property id -> the entry field, how it is shown, and how a value is taken. */
const FLEX_FIELDS = Object.freeze({
  flexName: { field: 'name', show: (e) => e.name, take: (v) => v.text() },
  flexFrequency: { field: 'frequencyKhz', show: (e) => (e.frequencyKhz ? e.frequencyKhz / 1000 : null), take: (v) => flex.snapKhz(v.num() * 1000) },
  flexCompat: { field: 'compat', show: (e) => flex.COMPAT_LABELS.find((l) => flex.COMPAT[l] === e.compat) ?? e.compat, take: (v) => flex.COMPAT[flex.COMPAT_LABELS[v.option(flex.COMPAT_LABELS)]] },
  flexMixMode: { field: 'mixMode', show: (e) => flex.MIX_MODES[e.mixMode], take: (v) => v.option(flex.MIX_MODES) },
  flexPreGain: { field: 'preGain', show: (e) => flex.PRE_GAINS[e.preGain + 2], take: (v) => v.option(flex.PRE_GAINS) - 2 },
  flexLimiter: { field: 'limiter', show: (e) => flex.LIMITERS[e.limiter + 1], take: (v) => v.option(flex.LIMITERS) - 1 },
  flexHfCorner: { field: 'hfCorner', show: (e) => flex.HF_CORNERS[e.hfCorner], take: (v) => v.option(flex.HF_CORNERS) },
  flexHfGain: { field: 'hfGain', show: (e) => flex.HF_GAINS[e.hfGain], take: (v) => v.option(flex.HF_GAINS) },
  flexBalance: { field: 'balance', show: (e) => e.balance, take: (v) => clamp(Math.round(v.num()), -100, 100) },
  flexWidth: { field: 'width', show: (e) => e.width, take: (v) => clamp(Math.round(v.num()), 0, 100) },
  flexMeterMode: { field: 'meterMode', show: (e) => flex.METER_MODES[e.meterMode], take: (v) => v.option(flex.METER_MODES) },
  flexTaper: { field: 'taperLinear', show: (e) => flex.TAPERS[e.taperLinear ? 1 : 0], take: (v) => v.option(flex.TAPERS) === 1 },
});
const FLEX_ACTIONS = ['—', "Add this M2T's channels", 'Remove this entry', 'Clear the list', 'Send to the beltpack at the IR port'];
const DEVICE_KEYS = ['rfBand', 'keyPolicy', 'keyStatus', 'keyAction', 'keyResult', 'lcdBrightness', 'dhcp', 'netmask', 'gateway', 'tcpPort', 'irScanStatus',
  'flexSlot', 'flexEntryStatus', 'flexAction', 'flexSummary', 'flexResult', ...Object.keys(FLEX_FIELDS)];

/** Which unit a FlexList belongs to: its serial number, else its address. */
const unitKey = (d) => (d.identity?.serial ? `serial:${d.identity.serial}` : `host:${d.host}:${d.port}`);
const slotOf = (d) => d.flexSlot ?? 1;

/** Report the FlexList: the selected entry's fields, where it stands, and the whole list. */
export function reportFlex(emit, d) {
  const list = getList(unitKey(d));
  const slot = Math.min(slotOf(d), list.length + 1, flex.LIMIT);
  d.flexSlot = slot;
  const e = list[slot - 1] ?? flex.normalize();
  emit(X('flexSlot'), slot);
  for (const [id, spec] of Object.entries(FLEX_FIELDS)) emit(X(id), spec.show(e));
  emit(X('flexEntryStatus'), slot <= list.length ? `Entry ${slot} of ${list.length}${flex.isComplete(e) ? '' : ': needs a name and a frequency'}` : `New entry ${slot}: give it a name and a frequency`);
  emit(X('flexSummary'), `${list.length} of ${flex.LIMIT}: ${flex.summary(list)}`);
}

const READY = '—';
const KEY_ACTIONS = [READY, 'Create key', 'Wipe key'];
const clockTime = () => new Date().toTimeString().slice(0, 5);
const firmwareOf = (d) => d?.identity?.firmware ?? '';
const readOnly = (id, label, key, value, extra = {}) => ({ id, access: 'readOnly', label, stateBinding: { key }, value, ...extra });
const irOptions = (d) => [READY, ...Object.keys(m2t.IR_ACTIONS).filter((a) => a !== 'Send key' || !d || d.readable.keyPolicy)];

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
  for (const [id, spec] of Object.entries(BELTPACK)) emit(X(id), perChannel(beltpacks, spec.show));
  emit(X('beltpackVolume1'), perChannel(beltpacks, (p) => p.mixVolume[0]));
  emit(X('beltpackVolume2'), perChannel(beltpacks, (p) => p.mixVolume[1]));
}

const UNIVERSAL = m2t.KEY_POLICY.indexOf('Universal');
const VOLATILE = m2t.KEY_POLICY.indexOf('Volatile');
export const keyStatus = (frame) =>
  frame.keyPolicy == null ? '' : frame.keyPolicy === UNIVERSAL ? 'Universal key' : !frame.rxHasKey ? 'No key: create one' : frame.keyPolicy === VOLATILE ? 'Key held until power-off' : 'Key stored';

export function reportFrame(emit, frame) {
  emit('deviceName', frame.description);
  emit(X('ipAddress'), frame.ip);
  emit(X('macAddress'), frame.mac);
  emit(X('panelLock'), frame.panelLock);
  emit(X('keyPolicy'), frame.keyPolicy == null ? '' : (m2t.KEY_POLICY[frame.keyPolicy] ?? String(frame.keyPolicy)));
  emit(X('keyStatus'), keyStatus(frame));
  emit(X('lcdBrightness'), m2t.LCD_BRIGHTNESS[frame.backlight] ?? String(frame.backlight));
  emit(X('dhcp'), frame.dhcp);
  emit(X('netmask'), frame.netmask);
  emit(X('gateway'), frame.gateway);
  emit(X('tcpPort'), frame.tcpPort);
  emit(X('irScanStatus'), frame.scanCounter === 255 || frame.scanCounter == null ? 'No scan received' : 'A scan has been received: see the spectrum view');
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
  capabilities: { meters: true, name: true, frequency: true, mute: true, spectrumAnalyzer: true },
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
      detail({ type: 'value', bind: X('beltpackPreGain'), label: 'Beltpack gain', format: 'text' }),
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

function flexProps() {
  const at = { group: 'flexlist' };
  const dev = (id, label, value) => devProp(id, label, value, X(id), at);
  const ro = (id, label, type) => ({ ...readOnly(id, label, X(id), { type }), scope: 'device', ...at });
  return [
    ro('flexSummary', 'List', 'string'),
    dev('flexAction', 'List action', { type: 'enum', options: FLEX_ACTIONS }),
    ro('flexResult', 'Last list action', 'string'),
    dev('flexSlot', 'Entry', { type: 'number', min: 1, max: flex.LIMIT, step: 1 }),
    ro('flexEntryStatus', 'This entry', 'string'),
    dev('flexName', 'Name', { type: 'string', maxLength: flex.NAME_BYTES }),
    dev('flexFrequency', 'Frequency', { type: 'number', min: flex.FREQ.minKhz / 1000, max: flex.FREQ.maxKhz / 1000, step: flex.FREQ.stepKhz / 1000, unit: 'MHz' }),
    dev('flexCompat', 'Compatibility mode', { type: 'enum', options: [...flex.COMPAT_LABELS] }),
    dev('flexMixMode', 'Mix mode', { type: 'enum', options: [...flex.MIX_MODES] }),
    dev('flexPreGain', 'Pre-gain', { type: 'enum', options: [...flex.PRE_GAINS] }),
    dev('flexLimiter', 'Limiter threshold', { type: 'enum', options: [...flex.LIMITERS] }),
    dev('flexHfCorner', 'HF boost corner', { type: 'enum', options: [...flex.HF_CORNERS] }),
    dev('flexHfGain', 'HF boost', { type: 'enum', options: [...flex.HF_GAINS] }),
    dev('flexBalance', 'Balance', { type: 'number', min: -100, max: 100, step: 1 }),
    dev('flexWidth', 'Stereo width', { type: 'number', min: 0, max: 100, step: 1, unit: '%' }),
    dev('flexMeterMode', 'Meter', { type: 'enum', options: [...flex.METER_MODES] }),
    dev('flexTaper', 'Volume taper', { type: 'enum', options: [...flex.TAPERS] }),
  ];
}

/** Change the FlexList: the selected entry's fields, the selection, or the list as a whole. */
async function applyFlex(d, id, v, emit) {
  const key = unitKey(d);
  const list = getList(key);
  const slot = Math.min(slotOf(d), list.length + 1, flex.LIMIT);
  const done = (msg) => {
    emit(X('flexAction'), READY);
    emit(X('flexResult'), `${msg} ${clockTime()}`);
  };
  if (id === 'flexSlot') {
    const want = Math.round(v.num());
    d.flexSlot = clamp(want, 1, Math.min(list.length + 1, flex.LIMIT));
    return reportFlex(emit, d);
  }
  const spec = FLEX_FIELDS[id];
  if (spec) {
    if (slot > list.length && list.length >= flex.LIMIT) throw new HttpError(409, 'list_full', `a FlexList holds at most ${flex.LIMIT} entries`);
    const value = spec.take(v);
    if (spec.field === 'name') {
      if (UNQUOTABLE.test(value)) throw new HttpError(400, 'bad_request', 'a FlexList name cannot contain quotes or backslashes');
      if (list.some((e, i) => i !== slot - 1 && e.name === value.slice(0, flex.NAME_BYTES))) throw new HttpError(409, 'duplicate_name', `entry names must differ; "${value}" is already in the list`);
    }
    const entry = { ...(list[slot - 1] ?? flex.normalize()), [spec.field]: value };
    list[slot - 1] = flex.normalize(entry);
    setList(key, list);
    return reportFlex(emit, d);
  }
  // flexAction
  const action = FLEX_ACTIONS[v.option(FLEX_ACTIONS)];
  switch (action) {
    case READY:
      return undefined;
    case "Add this M2T's channels": {
      const add = flex.fromChannels(d.state.channels ?? [], d.state.beltpacks ?? []).filter((e) => !list.some((x) => x.name === e.name));
      if (list.length + add.length > flex.LIMIT) throw new HttpError(409, 'list_full', `a FlexList holds at most ${flex.LIMIT} entries; ${list.length} are in it`);
      setList(key, [...list, ...add]);
      done(`Added ${add.length} ${add.length === 1 ? 'entry' : 'entries'}:`);
      return reportFlex(emit, d);
    }
    case 'Remove this entry': {
      if (slot > list.length) throw new HttpError(409, 'not_offered', `entry ${slot} is not in the list yet`);
      list.splice(slot - 1, 1);
      setList(key, list);
      done(`Removed entry ${slot}:`);
      return reportFlex(emit, d);
    }
    case 'Clear the list':
      setList(key, []);
      d.flexSlot = 1;
      done('Cleared:');
      return reportFlex(emit, d);
    default: {
      if (!list.length) throw new HttpError(409, 'not_offered', 'the FlexList is empty: add entries first');
      const missing = list.findIndex((e) => !flex.isComplete(e));
      if (missing >= 0) throw new HttpError(409, 'not_offered', `entry ${missing + 1} needs a name and a frequency before the list can be sent`);
      const ok = await d.sendFlexList(list);
      done(`Sent ${list.length} ${list.length === 1 ? 'entry' : 'entries'}: ${ok ? 'done' : 'failed'}`);
      if (!ok) throw new HttpError(409, 'ir_failed', 'the FlexList did not reach the beltpack: put the beltpack in Sync Flex mode, hold its IR port close to the M2T\'s and send again');
      return undefined;
    }
  }
}

/** The beltpack settings a unit offers: an M2T-X lacks the volume and earpiece ones; older firmware lacks some values. */
function beltpackProps(d) {
  const r = d?.readable;
  const x = r?.x ?? false;
  const fw = firmwareOf(d);
  const flagsE = d?.state?.frame?.layout?.flagsE ?? true;
  const at = { group: 'beltpack' };
  const pct = { type: 'number', min: m2t.PERCENT.min, max: m2t.PERCENT.max, step: 1, unit: '%' };
  return [
    chProp('beltpackName', 'Beltpack name', { type: 'string', maxLength: m2t.NAME_BYTES }, X('beltpackName'), at),
    chProp('beltpackUseTxName', "Show the transmitter's name", { type: 'boolean' }, X('beltpackUseTxName'), at),
    chProp('beltpackMixMode', 'Mix mode', { type: 'enum', options: [...m2t.MIX_MODE] }, X('beltpackMixMode'), at),
    chProp('beltpackVolume1', 'Custom mix: volume 1', pct, X('beltpackVolume1'), { ...at, visibleWhen: { property: 'beltpackMixMode', in: ['Custom'] } }),
    chProp('beltpackVolume2', 'Custom mix: volume 2', pct, X('beltpackVolume2'), { ...at, visibleWhen: { property: 'beltpackMixMode', in: ['Custom'] } }),
    chProp('beltpackBalance', 'Balance', { type: 'number', min: m2t.BALANCE.min, max: m2t.BALANCE.max, step: 1 }, X('beltpackBalance'), at),
    chProp('beltpackWidth', 'Stereo width', pct, X('beltpackWidth'), at),
    chProp('beltpackPreGain', 'Pre-gain', { type: 'enum', options: m2t.preGainOptions(fw) }, X('beltpackPreGain'), at),
    chProp('beltpackLimiter', 'Limiter threshold', { type: 'enum', options: m2t.limiterOptions(fw) }, X('beltpackLimiter'), at),
    chProp('beltpackHfCorner', 'HF boost corner', { type: 'enum', options: [...m2t.HF_CORNER] }, X('beltpackHfCorner'), at),
    chProp('beltpackHfGain', 'HF boost', { type: 'enum', options: [...m2t.HF_GAIN] }, X('beltpackHfGain'), at),
    chProp('beltpackMeterMode', 'Meter', { type: 'enum', options: [...m2t.METER_MODE] }, X('beltpackMeterMode'), at),
    ...(x
      ? []
      : [
          ...(!r || r.masterVolume ? [chProp('beltpackMasterVolume', 'Master volume', pct, X('beltpackMasterVolume'), at)] : []),
          chProp('beltpackVolumeLock', 'Lock the volume', { type: 'boolean' }, X('beltpackVolumeLock'), at),
          chProp('beltpackTaper', 'Volume taper', { type: 'enum', options: [...m2t.TAPER] }, X('beltpackTaper'), at),
          chProp('beltpackEarpiece', 'Earpiece', { type: 'enum', options: [...m2t.EARPIECE] }, X('beltpackEarpiece'), at),
        ]),
    chProp('beltpackBatteryType', 'Battery type', { type: 'enum', options: [...m2t.BATTERY_TYPE] }, X('beltpackBatteryType'), at),
    ...(flagsE ? [chProp('beltpackBatteryAlert', 'Low battery beep', { type: 'boolean' }, X('beltpackBatteryAlert'), at)] : []),
    chProp('beltpackLedMode', 'LEDs', { type: 'enum', options: flagsE ? [...m2t.LED_MODE] : m2t.LED_MODE.slice(0, 2) }, X('beltpackLedMode'), at),
    chProp('beltpackLcdTimeout', 'LCD backlight', { type: 'enum', options: [...m2t.BP_LCD_TIMEOUT] }, X('beltpackLcdTimeout'), at),
    chProp('beltpackLocked', "Lock the beltpack's front panel", { type: 'boolean' }, X('beltpackLocked'), at),
  ];
}

export default {
  key: KEY,
  product: PRODUCT.deviceTypeId,
  ids: m2t.IDS,
  model: m2t.MODEL,
  channels: m2t.CHANNELS,
  manifest: {
    product: PRODUCT,
    stateKeys: [...COMMON_STATE_KEYS, ...channelKeys(...CHANNEL_KEYS), ...COMMON_DEVICE_KEYS, ...deviceKeys(...DEVICE_KEYS)],
  },

  /** The last scan a receiver sent the unit by IR ("Sync Scan" on the receiver). */
  scan: {
    passive: true,
    geometry: (unit) => (unit ? unit.irScan : m2t.irScanOf('A1B1', '')),
    sweepTimeMs: 2000,
    emptyMessage: 'The M2T holds no scan yet. Scan on a receiver, then send the scan to the M2T by IR (Sync Scan); it appears here.',
    read: async (d) => {
      const got = await d.readIrScan();
      return got ? got.levels.map(m2t.scanLevelDbm) : null;
    },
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
    emit(X('irSync'), perChannel(Array.from({ length: m2t.CHANNELS }), () => READY));
    emit(X('irSyncResult'), perChannel(Array.from({ length: m2t.CHANNELS }), () => ''));
    emit(X('keyAction'), READY);
    emit(X('keyResult'), '');
    reportFlex(emit, d);
    emit(X('flexAction'), READY);
    emit(X('flexResult'), '');
  },

  propertyGroups: [
    { id: 'transmitter', label: 'Transmitter', collapsed: true },
    { id: 'input1', label: 'First input', collapsed: true },
    { id: 'input2', label: 'Second input', collapsed: true },
    { id: 'irSync', label: 'IR sync', collapsed: true },
    { id: 'beltpack', label: 'Beltpack settings (sent with IR Send all)', collapsed: true },
    { id: 'frontPanel', label: 'Front panel', collapsed: true },
    { id: 'encryption', label: 'Encryption', collapsed: true },
    { id: 'flexlist', label: 'FlexList', collapsed: true },
    { id: 'network', label: 'Network', collapsed: true },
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
      // IR transfers with this channel's beltpack
      chProp('irSync', 'IR sync (hold the beltpack to the IR port)', { type: 'enum', options: irOptions(d) }, X('irSync'), { group: 'irSync' }),
      { ...readOnly('irSyncResult', 'Last IR sync', X('irSyncResult'), { type: 'string' }), scope: 'channel', group: 'irSync' },
      { ...readOnly('irScanStatus', 'Scan from a receiver', X('irScanStatus'), { type: 'string' }), scope: 'device', group: 'irSync' },
      ...beltpackProps(d),
      // front panel
      devProp('panelLock', 'Front panel lock', { type: 'boolean' }, X('panelLock'), { group: 'frontPanel' }),
      devProp('lcdBrightness', 'LCD brightness', { type: 'enum', options: [...m2t.LCD_BRIGHTNESS] }, X('lcdBrightness'), { group: 'frontPanel' }),
      // encryption, on firmware that has keys
      ...(!d || d.readable.keyPolicy
        ? [
            devProp('keyType', 'Key type', { type: 'enum', options: [...m2t.KEY_POLICY] }, X('keyPolicy'), { group: 'encryption' }),
            { ...readOnly('keyStatus', 'Key', X('keyStatus'), { type: 'string' }), scope: 'device', group: 'encryption' },
            devProp('keyAction', 'Key action', { type: 'enum', options: KEY_ACTIONS }, X('keyAction'), { group: 'encryption', visibleWhen: { property: 'keyType', in: m2t.KEY_POLICY.filter((k) => k !== 'Universal') } }),
            { ...readOnly('keyResult', 'Last key action', X('keyResult'), { type: 'string' }), scope: 'device', group: 'encryption' },
          ]
        : []),
      // FlexList: edited entry by entry, kept by the plugin, sent to a beltpack by IR
      ...flexProps(),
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
    if (id === 'flexSlot' || id === 'flexAction' || FLEX_FIELDS[id]) return applyFlex(d, id, v, emit);
    const bp = BELTPACK[id];
    if (bp) {
      const ch = v.channel();
      return report(await d.setBeltpack(ch, bp.field, bp.wire(v, d)));
    }
    switch (id) {
      case 'beltpackVolume1':
      case 'beltpackVolume2': {
        const ch = v.channel();
        return report(await d.setMixVolume(ch, Number(id.slice(-1)), v.num()));
      }
      case 'irSync': {
        const ch = v.channel();
        const options = irOptions(d);
        const action = options[v.option(options)];
        if (action === READY) return undefined;
        const ok = await d.irChannel(ch, action);
        reportPage(emit, { channels: d.state.channels, beltpacks: d.state.beltpacks, frame: d.state.frame }, d);
        emit(X('irSync'), { channels: { [ch]: READY } });
        emit(X('irSyncResult'), { channels: { [ch]: `${action}: ${ok ? 'done' : 'failed'} ${clockTime()}` } });
        if (!ok) throw new HttpError(409, 'ir_failed', `${action} on channel ${ch} failed: hold the beltpack's IR port close to the M2T's and try again`);
        return undefined;
      }
      case 'panelLock':
        return report(await d.setFrame(m2t.FRAME_COMMANDS.panelLock, v.bool() ? 1 : 0));
      case 'lcdBrightness':
        return report(await d.setFrame(m2t.FRAME_COMMANDS.lcdBrightness, v.option(m2t.LCD_BRIGHTNESS)));
      case 'keyType':
        return report(await d.setKeyPolicy(v.option(m2t.KEY_POLICY)));
      case 'keyAction': {
        const action = KEY_ACTIONS[v.option(KEY_ACTIONS)];
        if (action === READY) return undefined;
        const policy = d.state.frame?.keyPolicy ?? UNIVERSAL;
        if (policy === UNIVERSAL) throw new HttpError(409, 'not_offered', 'the Universal key type uses no key of its own: choose Shared, Standard or Volatile first');
        report(action === 'Create key' ? await d.createKey() : await d.setKeyPolicy(policy));
        emit(X('keyAction'), READY);
        emit(X('keyResult'), `${action}: done ${clockTime()}`);
        return undefined;
      }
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
