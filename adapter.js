// The Lectrosonics plugin on the SoundBase contract.
//
// Units are addressed by IP: they do not announce themselves, so discovery
// asks the addresses listed in the plugin settings what answers there, and a
// user can always add a unit by address. Each unit gets one TCP connection on
// which the driver polls continuously; every page it reads is turned into
// state here. A lost connection is retried for as long as the device stays
// added, with the card showing it offline meanwhile.

import { HttpError } from '@soundbase/plugin-shell';
import { LecnetClient, DEFAULT_PORT } from './driver/lecnet/client.js';
import { DsqdDevice } from './driver/models/dsqd-device.js';
import * as dsqd from './driver/models/dsqd.js';
import { FakeDsqd } from './driver/fake/fake-dsqd.js';

export const PLUGIN_ID = 'lectrosonics';
export const PRODUCT_DSQD = `plugin:${PLUGIN_ID}/dsqd`;
export const NET_ID_PREFIX = 'net:';
export const SIM_DEVICE_ID = 'sim:dsqd';
export const X = (key) => `x.${PLUGIN_ID}.${key}`;

const PROBE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 1500;
const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];
const OFFLINE_WARNING_AFTER_MS = 5000;

// ---------------------------------------------------------------------------
// Addressing
// ---------------------------------------------------------------------------

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
export const isIpv4 = (s) => IPV4.test(String(s ?? '').trim());

/** `192.0.2.4`, `192.0.2.4:4081` -> { host, port }, or null. */
export function parseAddress(text) {
  const m = /^\s*([^\s:]+)(?::(\d{1,5}))?\s*$/.exec(String(text ?? ''));
  if (!m || !isIpv4(m[1])) return null;
  const port = m[2] ? Number(m[2]) : DEFAULT_PORT;
  return port >= 1 && port <= 65535 ? { host: m[1], port } : null;
}

export const netId = ({ host, port }) => `${NET_ID_PREFIX}${host}${port === DEFAULT_PORT ? '' : `:${port}`}`;

/** Where to reach a device: its config, else its `net:` id, else the simulator. */
export function resolveAddress(device) {
  if (device?.id === SIM_DEVICE_ID) {
    if (!simulator?.port) throw new Error('the simulated DSQD is not running; turn on "Simulate a DSQD" in the plugin settings');
    return { host: '127.0.0.1', port: simulator.port };
  }
  const cfg = device?.config ?? {};
  if (typeof cfg.host === 'string' && cfg.host.trim()) {
    const host = cfg.host.trim();
    if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address; Lectrosonics units are added by IP address`);
    const port = clampPort(cfg.port);
    return { host, port };
  }
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(NET_ID_PREFIX)) {
    const addr = parseAddress(id.slice(NET_ID_PREFIX.length));
    if (addr) return addr;
  }
  throw new Error('a Lectrosonics unit needs an IP address (the "IP address" field)');
}

function clampPort(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

// ---------------------------------------------------------------------------
// Simulator
// ---------------------------------------------------------------------------

let simulator = null;

async function ensureSimulator() {
  if (simulator) return simulator;
  const fake = new FakeDsqd();
  await fake.start(0, '127.0.0.1');
  fake.animate();
  simulator = fake;
  return fake;
}

async function stopSimulator() {
  const fake = simulator;
  simulator = null;
  await fake?.stop();
}

export const getSimulator = () => simulator;

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const probes = new Map(); // "host:port" -> { at, result, pending }

/** Ask one address what unit is there. Resolves { model, serial } or null; never throws. */
export async function probe({ host, port }) {
  const client = new LecnetClient({ host, port, timeoutMs: PROBE_TIMEOUT_MS, connectTimeoutMs: PROBE_TIMEOUT_MS });
  try {
    await client.connect();
    const model = (await client.query('id')).trim();
    const serial = (await client.query('serial').catch(() => '')).trim();
    return model ? { model, serial } : null;
  } catch {
    return null;
  } finally {
    client.close();
  }
}

function probeCached(addr) {
  const key = `${addr.host}:${addr.port}`;
  const now = Date.now();
  let entry = probes.get(key);
  if (!entry || (!entry.pending && now - entry.at > PROBE_TTL_MS)) {
    entry = { at: now, result: entry?.result ?? null, pending: null };
    entry.pending = probe(addr).then((result) => {
      entry.result = result;
      entry.at = Date.now();
      entry.pending = null;
    });
    probes.set(key, entry);
  }
  return entry.result;
}

export const resetProbes = () => probes.clear();

/** The product a unit's `id` reply belongs to, or null for a model this plugin does not drive yet. */
export function productFor(model) {
  return dsqd.IDS.includes(String(model ?? '').toUpperCase()) ? PRODUCT_DSQD : null;
}

/** The simulated unit: the plugin setting, or SB_LECTRO_SIMULATE=1 for tests and demos. */
const simulateWanted = (pluginConfig) => pluginConfig?.simulate === true || process.env.SB_LECTRO_SIMULATE === '1';

export async function discoverDevices(pluginConfig = {}) {
  const found = [];
  if (simulateWanted(pluginConfig)) {
    const fake = await ensureSimulator();
    found.push({
      id: SIM_DEVICE_ID,
      name: 'DSQD (simulated)',
      product: PRODUCT_DSQD,
      transport: { kind: 'simulated', host: '127.0.0.1', port: fake.port },
    });
  } else if (simulator) {
    await stopSimulator();
  }
  const addresses = String(pluginConfig.addresses ?? '')
    .split(/[,\s]+/)
    .map(parseAddress)
    .filter(Boolean);
  for (const addr of addresses) {
    const unit = probeCached(addr);
    const product = unit && productFor(unit.model);
    if (!product) continue;
    found.push({
      id: netId(addr),
      name: `${unit.model} ${addr.host}`,
      product,
      transport: { kind: 'tcp', host: addr.host, port: addr.port },
      config: { host: addr.host, port: addr.port },
    });
  }
  return found;
}

export async function shutdownDiscovery() {
  resetProbes();
  await stopSimulator();
}

// ---------------------------------------------------------------------------
// Settings shown for a DSQD
// ---------------------------------------------------------------------------

const PROPERTY_GROUPS = Object.freeze([
  { id: 'receiver', label: 'Receiver' },
  { id: 'audio', label: 'Audio' },
]);

const MODE_LABELS = dsqd.COMPAT_MODES.map((m) => m.label);

export function dsqdProperties() {
  const chProp = (id, value, extra = {}) => ({ id, scope: 'channel', access: 'readWrite', value, ...extra });
  return [
    { id: 'deviceName', scope: 'device', access: 'readWrite', label: 'Unit description', stateBinding: { key: 'deviceName' }, value: { type: 'string', maxLength: dsqd.DESC_BYTES } },
    chProp('channelName', { type: 'string', maxLength: dsqd.NAME_BYTES }, { label: 'Receiver name', stateBinding: { key: 'channelName' } }),
    chProp('frequency', { type: 'number', min: dsqd.TUNING.minKhz / 1000, max: dsqd.TUNING.maxKhz / 1000, step: dsqd.TUNING.stepKhz / 1000, unit: 'MHz' }, { label: 'Frequency', stateBinding: { key: 'frequency' } }),
    chProp('mute', { type: 'boolean' }, { label: 'Mute output', stateBinding: { key: 'mute' } }),
    chProp('powered', { type: 'boolean' }, { label: 'Receiver powered', group: 'receiver', stateBinding: { key: X('powered') } }),
    chProp('mode', { type: 'enum', options: MODE_LABELS }, { label: 'Compatibility mode', group: 'receiver', stateBinding: { key: X('mode') } }),
    chProp('groupTuning', { type: 'enum', options: [...dsqd.GROUP_TUNING] }, { label: 'Group tuning', group: 'receiver', stateBinding: { key: X('groupTuning') } }),
    chProp('audioLevel', { type: 'number', min: dsqd.AUDIO_LEVEL.min, max: dsqd.AUDIO_LEVEL.max, step: 1, unit: 'dB' }, { label: 'Audio output level', group: 'audio', stateBinding: { key: X('audioLevel') } }),
    chProp('smartNr', { type: 'enum', options: [...dsqd.SMART_NR] }, { label: 'Smart noise reduction', group: 'audio', stateBinding: { key: X('smartNr') } }),
    chProp('phase', { type: 'enum', options: ['Normal', 'Inverted'] }, { label: 'Audio phase', group: 'audio', stateBinding: { key: X('phase') } }),
    chProp('testTone', { type: 'boolean' }, { label: 'Test tone', group: 'audio', stateBinding: { key: X('testTone') } }),
  ];
}

// ---------------------------------------------------------------------------
// State reporting
// ---------------------------------------------------------------------------

const perChannel = (list, fn) => ({ channels: Object.fromEntries(list.map((item, i) => [i + 1, fn(item, i)])) });
const hhmm = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

function batteryWarning(f) {
  if (f.battTimerExpired) return 'Timer';
  if (f.battCritical) return 'Critical';
  if (f.battLow) return 'Low';
  return 'OK';
}

export function reportFast(onState, fast, rx) {
  const live = (i) => fast[i].link && (rx?.[i]?.powered ?? true);
  onState('meters', {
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
  onState('battery', { timestamp: Date.now(), channels: Object.fromEntries(fast.map((f, i) => [i + 1, live(i) ? { percent: f.batteryPercent } : {}])) });
  onState(X('link'), perChannel(fast, (f, i) => live(i)));
  onState(X('antenna'), perChannel(fast, (f, i) => (live(i) ? (f.antennaA ? 'A' : 'B') : '')));
  onState(X('txMute'), perChannel(fast, (f, i) => live(i) && f.txMute));
  onState(X('keysMatch'), perChannel(fast, (f) => f.keysMatch));
  onState(X('batteryVolts'), perChannel(fast, (f, i) => (live(i) ? f.batteryVolts.toFixed(2) : '')));
  onState(X('batteryTimer'), perChannel(fast, (f, i) => (live(i) ? hhmm(f.batteryTimerMin) : '')));
  onState(X('batteryWarning'), perChannel(fast, (f, i) => (live(i) ? batteryWarning(f) : '')));
  onState(X('talkbackActive'), perChannel(fast, (f) => f.talkbackActive));
  onState(X('scanning'), perChannel(fast, (f) => f.scanning));
}

export function reportRx(onState, rx) {
  onState('frequency', perChannel(rx, (r) => r.frequencyKhz / 1000));
  onState('channelName', perChannel(rx, (r) => r.name));
  onState('mute', perChannel(rx, (r) => r.mute));
  onState(X('mode'), perChannel(rx, (r) => dsqd.compatLabel(r.compat)));
  onState(X('powered'), perChannel(rx, (r) => r.powered));
  onState(X('audioLevel'), perChannel(rx, (r) => r.audioLevel));
  onState(X('smartNr'), perChannel(rx, (r) => dsqd.SMART_NR[r.smartNr] ?? String(r.smartNr)));
  onState(X('phase'), perChannel(rx, (r) => (r.phaseInverted ? 'Inverted' : 'Normal')));
  onState(X('groupTuning'), perChannel(rx, (r) => dsqd.GROUP_TUNING[r.groupTuning] ?? String(r.groupTuning)));
  onState(X('talkback'), perChannel(rx, (r) => r.talkback));
}

export function reportTx(onState, tx, rx, fast) {
  onState(X('txName'), perChannel(tx, (t, i) => (fast?.[i]?.link ? t.live.name : t.staged.name)));
  onState(X('txBlock'), perChannel(tx, (t, i) => (rx && dsqd.isHybrid(rx[i].compat) ? t.staged.block : '')));
  onState(X('txType'), perChannel(tx, (t) => t.live.type));
}

export function reportMf(onState, mf) {
  onState('deviceName', mf.description);
  onState(X('ipAddress'), mf.ip);
  onState(X('macAddress'), mf.mac);
  onState(X('panelLock'), mf.panelLock);
}

// ---------------------------------------------------------------------------
// The monitoring adapter
// ---------------------------------------------------------------------------

export function createMonitoringAdapter(device, pluginConfig = {}) {
  let unit = null;
  let closed = false;
  let reconnectTimer = null;
  let attempt = 0;
  let offlineSince = null;
  let warningTimer = null;
  let identity = null;

  const adapter = {
    onState: null,
    onWarnings: null,
    onFatal: null,

    async open() {
      closed = false;
      await connect();
      return {
        channelCount: dsqd.CHANNELS,
        properties: dsqdProperties(),
        propertyGroups: PROPERTY_GROUPS,
        identity: { model: identity.model, firmware: identity.firmware },
      };
    },

    async close() {
      closed = true;
      clearTimeout(reconnectTimer);
      clearTimeout(warningTimer);
      unit?.close();
      unit = null;
    },

    async setProperty(command) {
      const { propertyId, channelIndex, value } = command ?? {};
      if (!unit || unit.closed) throw new HttpError(503, 'device_unavailable', 'the unit is offline; the change was not sent');
      const ch = Number(channelIndex);
      const needChannel = () => {
        if (!Number.isInteger(ch) || ch < 1 || ch > dsqd.CHANNELS) throw new HttpError(400, 'bad_request', `channel ${channelIndex} does not exist on a DSQD`);
      };
      const bool = () => {
        if (typeof value !== 'boolean') throw new HttpError(400, 'bad_request', `${propertyId} takes true or false`);
        return value;
      };
      const num = () => {
        const n = Number(value);
        if (!Number.isFinite(n)) throw new HttpError(400, 'bad_request', `${propertyId} takes a number`);
        return n;
      };
      const option = (list) => {
        const i = list.indexOf(value);
        if (i < 0) throw new HttpError(400, 'bad_request', `${propertyId} must be one of: ${list.join(', ')}`);
        return i;
      };
      const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
      try {
        switch (propertyId) {
          case 'deviceName':
            if (typeof value !== 'string') throw new HttpError(400, 'bad_request', 'the description is text');
            reportMf(emit, await unit.setDescription(value));
            return;
          case 'channelName':
            needChannel();
            if (typeof value !== 'string') throw new HttpError(400, 'bad_request', 'the name is text');
            reportRx(emit, await unit.setChannel(ch, 'name', value));
            return;
          case 'frequency': {
            needChannel();
            const { minKhz, maxKhz, stepKhz } = dsqd.TUNING;
            const khz = clamp(Math.round((num() * 1000) / stepKhz) * stepKhz, minKhz, maxKhz);
            reportRx(emit, await unit.setChannel(ch, 'frequencyKhz', khz));
            return;
          }
          case 'mute':
            needChannel();
            reportRx(emit, await unit.setChannel(ch, 'mute', bool()));
            return;
          case 'powered':
            needChannel();
            reportRx(emit, await unit.setChannel(ch, 'powered', bool()));
            return;
          case 'phase':
            needChannel();
            reportRx(emit, await unit.setChannel(ch, 'phaseInverted', option(['Normal', 'Inverted']) === 1));
            return;
          case 'smartNr':
            needChannel();
            reportRx(emit, await unit.setChannel(ch, 'smartNr', option(dsqd.SMART_NR)));
            return;
          case 'audioLevel':
            needChannel();
            reportRx(emit, await unit.setArray(ch, 'audioLevel', clamp(Math.round(num()), dsqd.AUDIO_LEVEL.min, dsqd.AUDIO_LEVEL.max)));
            return;
          case 'mode':
            needChannel();
            reportRx(emit, await unit.setArray(ch, 'compat', dsqd.COMPAT_MODES[option(MODE_LABELS)].code));
            return;
          case 'groupTuning':
            needChannel();
            reportRx(emit, await unit.setArray(ch, 'groupTuning', option(dsqd.GROUP_TUNING)));
            return;
          case 'testTone': {
            needChannel();
            const tt = await unit.setChannel(ch, 'testTone', bool());
            if (tt) emit(X('testTone'), perChannel(tt, (on) => on));
            return;
          }
          default:
            throw new HttpError(400, 'bad_request', `unknown property ${propertyId}`);
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(409, 'refused', err.message);
      }
    },
  };

  function emit(key, value) {
    if (!closed) adapter.onState?.(key, value);
  }

  function warn(list) {
    if (!closed) adapter.onWarnings?.(list);
  }

  function wire(d) {
    d.on('fast', (fast) => reportFast(emit, fast, d.state.rx));
    d.on('rx', (rx) => reportRx(emit, rx));
    d.on('tx', (tx) => reportTx(emit, tx, d.state.rx, d.state.fast));
    d.on('mf', (mf) => reportMf(emit, mf));
    d.on('tt', (tt) => emit(X('testTone'), perChannel(tt, (on) => on)));
    d.on('lost', (err) => {
      if (d === unit) onLost(err);
    });
  }

  async function connect() {
    if (device?.id === SIM_DEVICE_ID) await ensureSimulator();
    const addr = resolveAddress(device);
    const d = new DsqdDevice({ host: addr.host, port: addr.port });
    wire(d);
    identity = await d.open();
    if (closed) {
      d.close();
      return;
    }
    unit = d;
    attempt = 0;
    offlineSince = null;
    clearTimeout(warningTimer);
    emit('connection', { connected: true });
    emit('deviceProperties', { model: identity.model, serialNumber: identity.serial, firmwareVersion: identity.firmware, hardwareVersion: identity.hardware });
    emit(X('firmware'), identity.firmware);
    emit(X('hardware'), identity.hardware);
    emit(X('serial'), identity.serial);
    emit(X('testTones'), d.features.testTones);
    const { fast, rx, tx, mf, tt } = d.state;
    if (rx) reportRx(emit, rx);
    if (fast) reportFast(emit, fast, rx);
    if (tx) reportTx(emit, tx, rx, fast);
    if (mf) reportMf(emit, mf);
    if (tt) emit(X('testTone'), perChannel(tt, (on) => on));
    warn([]);
  }

  function onLost(err) {
    if (closed) return;
    unit = null;
    emit('connection', { connected: false });
    offlineSince ??= Date.now();
    clearTimeout(warningTimer);
    warningTimer = setTimeout(() => {
      warn([{ id: 'offline', severity: 'critical', message: `Lost the connection to the DSQD at ${safeHost()} (${err.message}). Retrying; check its network cable and that nothing else holds its control port.` }]);
    }, OFFLINE_WARNING_AFTER_MS);
    scheduleReconnect();
  }

  function safeHost() {
    try {
      return resolveAddress(device).host;
    } catch {
      return 'its address';
    }
  }

  function scheduleReconnect() {
    if (closed) return;
    const wait = RECONNECT_STEPS_MS[Math.min(attempt, RECONNECT_STEPS_MS.length - 1)];
    attempt += 1;
    reconnectTimer = setTimeout(async () => {
      if (closed) return;
      try {
        await connect();
      } catch (err) {
        if (closed) return;
        if (Date.now() - (offlineSince ?? Date.now()) >= OFFLINE_WARNING_AFTER_MS) {
          warn([{ id: 'offline', severity: 'critical', message: `The DSQD at ${safeHost()} is not answering (${err.message}). Retrying.` }]);
        }
        scheduleReconnect();
      }
    }, wait);
    reconnectTimer.unref?.();
  }

  return adapter;
}
