// What every model profile shares: the state-key namespace, channel maps,
// value parsing for setProperty, and pieces of the manifest.
//
// A profile is what the adapter needs to put one model on the contract:
//
//   {
//     key:          'dsqd'                     short id: products, sim device ids
//     product:      'plugin:lectrosonics/dsqd' the manifest deviceTypeId
//     ids:          ['DSQD', 'DSQD/AES3']      `id ?` replies (upper case)
//     model:        'DSQD'                     name in messages
//     channels:     4
//     manifest:     { product, stateKeys }     its manifest product and the keys it reports
//     createDevice({ host, port }) -> LecnetDevice
//     createSimulator() -> fake unit with start(port, host), stop(), animate(), dropClients(), port, sockets, state
//     subscribe(device, emit)                  wire the device's events to onState
//     reportAll(device, emit)                  report everything the device holds (after connect)
//     properties(device) -> descriptors        PropertyControl
//     propertyGroups                           PropertyControl 1.1 sections
//     apply(device, command, emit)             one setProperty; throws HttpError(400) for bad input
//   }

import { HttpError } from '@soundbase/plugin-shell';

export const PLUGIN_ID = 'lectrosonics';
export const X = (key) => `x.${PLUGIN_ID}.${key}`;
export const productId = (key) => `plugin:${PLUGIN_ID}/${key}`;
export const MANUFACTURER = Object.freeze({ id: 'lectrosonics', name: 'Lectrosonics' });

/** `{ channels: { 1: fn(item0), 2: fn(item1), ... } }` */
export const perChannel = (list, fn) => ({ channels: Object.fromEntries(list.map((item, i) => [i + 1, fn(item, i)])) });

export const hhmm = (min) => (Number.isFinite(min) ? `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}` : '');

export const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

/** Snap kHz to a grid and clamp to a range. */
export const snapKhz = (khz, { minKhz, maxKhz, stepKhz }) => clamp(Math.round((khz - minKhz) / stepKhz) * stepKhz + minKhz, minKhz, maxKhz);

/** Validators for setProperty values: wrong-on-its-face input is a 400. */
export function valueReader(command, channels) {
  const { propertyId, channelIndex, value } = command ?? {};
  const bad = (msg) => new HttpError(400, 'bad_request', msg);
  return {
    channel() {
      const ch = Number(channelIndex);
      if (!Number.isInteger(ch) || ch < 1 || ch > channels) throw bad(`channel ${channelIndex} does not exist on this unit`);
      return ch;
    },
    bool() {
      if (typeof value !== 'boolean') throw bad(`${propertyId} takes true or false`);
      return value;
    },
    num() {
      const n = Number(value);
      if (typeof value === 'boolean' || value === null || value === '' || !Number.isFinite(n)) throw bad(`${propertyId} takes a number`);
      return n;
    },
    text() {
      if (typeof value !== 'string') throw bad(`${propertyId} is text`);
      return value;
    },
    option(list) {
      const i = list.indexOf(value);
      if (i < 0) throw bad(`${propertyId} must be one of: ${list.join(', ')}`);
      return i;
    },
    unknown() {
      return bad(`unknown property ${propertyId}`);
    },
  };
}

/** A channel-scoped read-write descriptor. */
export const chProp = (id, label, value, key, extra = {}) => ({
  id,
  scope: 'channel',
  access: 'readWrite',
  label,
  stateBinding: { key },
  value,
  ...extra,
});

export const devProp = (id, label, value, key, extra = {}) => ({
  id,
  scope: 'device',
  access: 'readWrite',
  label,
  stateBinding: { key },
  value,
  ...extra,
});

/** Extension state-key declarations for the manifest. */
export const channelKeys = (...keys) => keys.map((k) => ({ key: X(k), scope: 'channel', op: 'merge' }));
export const deviceKeys = (...keys) => keys.map((k) => ({ key: X(k), scope: 'device', op: 'replace' }));

/** Device-slot nodes every product shows. */
export const deviceLayout = (extra = []) => [
  { type: 'value', bind: 'deviceName', label: 'Unit' },
  { type: 'value', bind: X('firmware'), label: 'Firmware', format: 'text' },
  { type: 'value', bind: X('ipAddress'), label: 'IP address', format: 'text' },
  ...extra,
  { type: 'indicator', bind: 'connection.connected', label: 'Link', tone: 'success' },
];

/** Identity reporting, the same for every model. */
export function reportIdentity(identity, emit) {
  emit('deviceProperties', {
    model: identity.model,
    serialNumber: identity.serial ?? '',
    firmwareVersion: identity.firmware ?? '',
    hardwareVersion: identity.hardware ?? '',
  });
  emit(X('firmware'), identity.firmware ?? '');
  emit(X('hardware'), identity.hardware ?? '');
  emit(X('serial'), identity.serial ?? '');
}

/** Keys every product reports: core keys and the shared device extension keys. */
export const COMMON_STATE_KEYS = Object.freeze(['deviceName', 'connection', 'deviceProperties', 'channelName', 'frequency', 'mute', 'meters', 'battery']);
export const COMMON_DEVICE_KEYS = Object.freeze(deviceKeys('firmware', 'hardware', 'serial', 'ipAddress', 'macAddress', 'panelLock'));

/** The standard channelName rule for a model's name field. */
export const channelNameRule = (maxLength) => ({
  maxLength,
  uppercase: false,
  allowsSpaces: true,
  allowedChars: '^[\\x20-\\x21\\x23-\\x5B\\x5D-\\x7E]*$',
});

/**
 * A mode name short enough for a card cell (about six characters). The full
 * name stays in the detail rows and the settings.
 */
const SHORT_MODES = Object.freeze({
  'D2 (Digital)': 'D2',
  'Duet Ch 1': 'Duet 1',
  'Duet Ch 2': 'Duet 2',
  'NA Hybrid': 'NA Hyb',
  'EU Hybrid': 'EU Hyb',
  'NU Hybrid': 'NU Hyb',
  'JA Hybrid': 'JA Hyb',
  'European Hybrid': 'EU Hyb',
  'DCHX Left': 'DCHX L',
  'DCHX Right': 'DCHX R',
  'NU Digital Hybrid': 'NU DH',
  'EU Digital Hybrid': 'EU DH',
  'JA Digital Hybrid': 'JA DH',
  'Digital Hybrid': 'DH',
  '100 Series': '100',
  '200 Series': '200',
  '300 Series': '300',
  'IFB Series': 'IFB',
  'JA Mode 3': 'JA M3',
  'Mode 3 (Sennheiser HiDyn Plus)': 'Mode 3',
  'Mode 6 (Shure UHF-R)': 'Mode 6',
  'Mode 7 (Audio Ltd 2020/2040 & Q5X)': 'Mode 7',
  Talkback: 'TB',
});
export const shortMode = (label) => SHORT_MODES[label] ?? String(label ?? '');
