// The Lectrosonics plugin on the SoundBase contract.
//
// Units are addressed by IP: they do not announce themselves, so discovery
// asks the addresses listed in the plugin settings what answers there, and a
// user can always add a unit by address. Each unit gets one TCP connection on
// which its model's driver polls continuously; the model's profile turns every
// page into state. A lost connection is retried for as long as the device
// stays added, with the card showing it offline meanwhile.

import { HttpError } from '@soundbase/plugin-shell';
import { LecnetClient, DEFAULT_PORT } from './driver/lecnet/client.js';
import { PROFILES, profileForModel, profileForProduct, profileForSimId } from './driver/profiles/index.js';
import { PLUGIN_ID, X, productId, reportIdentity } from './driver/profiles/common.js';

export { PLUGIN_ID, X, PROFILES, profileForModel, profileForProduct };
export const PRODUCT_DSQD = productId('dsqd');
export const NET_ID_PREFIX = 'net:';
export const SIM_ID_PREFIX = 'sim:';
export const SIM_DEVICE_ID = 'sim:dsqd';
export const simId = (profile) => `${SIM_ID_PREFIX}${profile.key}`;

const PROBE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 1500;
const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];
const OFFLINE_WARNING_AFTER_MS = 5000;
const POLL_WARNING_AFTER = 10;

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

/** Where to reach a device: the simulator for `sim:` ids, else its config, else its `net:` id. */
export function resolveAddress(device) {
  const sim = profileForSimId(device?.id);
  if (sim) {
    const fake = simulators.get(sim.key);
    if (!fake?.port) throw new Error(`the simulated ${sim.model} is not running; turn on "Simulate units" in the plugin settings`);
    return { host: '127.0.0.1', port: fake.port };
  }
  const cfg = device?.config ?? {};
  if (typeof cfg.host === 'string' && cfg.host.trim()) {
    const host = cfg.host.trim();
    if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address; Lectrosonics units are added by IP address`);
    return { host, port: clampPort(cfg.port) };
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

/** The profile a device is opened with: its product, else its simulator id. */
function profileFor(device) {
  const p = profileForProduct(device?.product) ?? profileForSimId(device?.id);
  if (!p) throw new Error(`this plugin has no driver for product ${device?.product ?? '(none)'}`);
  return p;
}

// ---------------------------------------------------------------------------
// Simulators: one fake unit per model, on loopback
// ---------------------------------------------------------------------------

const simulators = new Map(); // profile key -> fake

const simulatorStarts = new Map(); // profile key -> promise of a started fake

/** The model's simulator, started once however many callers ask at the same moment. */
function ensureSimulator(profile) {
  let starting = simulatorStarts.get(profile.key);
  if (!starting) {
    starting = (async () => {
      const fake = profile.createSimulator();
      await fake.start(0, '127.0.0.1');
      fake.animate?.();
      simulators.set(profile.key, fake);
      return fake;
    })();
    simulatorStarts.set(profile.key, starting);
    starting.catch(() => simulatorStarts.delete(profile.key));
  }
  return starting;
}

async function stopSimulators() {
  const starting = [...simulatorStarts.values()];
  simulatorStarts.clear();
  simulators.clear();
  const all = await Promise.all(starting.map((p) => p.catch(() => null)));
  await Promise.all(all.filter(Boolean).map((f) => f.stop()));
}

/** The running simulator for a model key (default: the DSQD). */
export const getSimulator = (key = 'dsqd') => simulators.get(key) ?? null;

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
export const productFor = (model) => profileForModel(model)?.product ?? null;

/** Simulated units: the plugin setting, or SB_LECTRO_SIMULATE=1 for tests and demos. */
const simulateWanted = (pluginConfig) => pluginConfig?.simulate === true || process.env.SB_LECTRO_SIMULATE === '1';

export async function discoverDevices(pluginConfig = {}) {
  const found = [];
  if (simulateWanted(pluginConfig)) {
    for (const profile of PROFILES) {
      const fake = await ensureSimulator(profile);
      found.push({
        id: simId(profile),
        name: `${profile.model} (simulated)`,
        product: profile.product,
        transport: { kind: 'simulated', host: '127.0.0.1', port: fake.port },
      });
    }
  } else if (simulatorStarts.size) {
    await stopSimulators();
  }
  const addresses = String(pluginConfig.addresses ?? '')
    .split(/[,\s]+/)
    .map(parseAddress)
    .filter(Boolean);
  for (const addr of addresses) {
    const unit = probeCached(addr);
    const profile = unit && profileForModel(unit.model);
    if (!profile) continue;
    found.push({
      id: netId(addr),
      name: `${unit.model} ${addr.host}`,
      product: profile.product,
      transport: { kind: 'tcp', host: addr.host, port: addr.port },
      config: { host: addr.host, port: addr.port },
    });
  }
  return found;
}

export async function shutdownDiscovery() {
  resetProbes();
  await stopSimulators();
}

// ---------------------------------------------------------------------------
// The monitoring adapter
// ---------------------------------------------------------------------------

export function createMonitoringAdapter(device, pluginConfig = {}) {
  const profile = profileFor(device);
  let unit = null;
  let closed = false;
  let reconnectTimer = null;
  let attempt = 0;
  let offlineSince = null;
  let warningTimer = null;
  let identity = null;
  let polling = true;

  const adapter = {
    onState: null,
    onWarnings: null,
    onFatal: null,
    profile,

    async open() {
      closed = false;
      await connect();
      return {
        channelCount: profile.channels,
        properties: profile.properties(unit),
        propertyGroups: profile.propertyGroups,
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
      if (!unit || unit.closed) throw new HttpError(503, 'device_unavailable', 'the unit is offline; the change was not sent');
      try {
        await profile.apply(unit, command ?? {}, emit);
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

  async function connect() {
    const sim = profileForSimId(device?.id);
    if (sim) await ensureSimulator(sim);
    const addr = resolveAddress(device);
    const d = profile.createDevice(addr);
    profile.subscribe(d, emit);
    d.on('lost', (err) => {
      if (d === unit) onLost(err);
    });
    d.on('pollError', (err, failures) => {
      if (d !== unit) return;
      // one bad page is noise; a run of them means the card has stopped updating
      if (failures === POLL_WARNING_AFTER) {
        warn([{ id: 'not-updating', severity: 'critical', message: `The ${profile.model} at ${safeHost()} is connected but its status cannot be read (${err.message}). The card is not updating. Its firmware may be one this plugin does not know.` }]);
        polling = false;
      }
    });
    d.on('page', () => {
      if (d === unit && !polling) {
        polling = true;
        warn([]);
      }
    });
    identity = await d.open();
    if (closed) {
      d.close();
      return;
    }
    unit = d;
    polling = true;
    attempt = 0;
    offlineSince = null;
    clearTimeout(warningTimer);
    emit('connection', { connected: true });
    reportIdentity(identity, emit);
    profile.reportAll(d, emit);
    warn([]);
  }

  function safeHost() {
    try {
      return resolveAddress(device).host;
    } catch {
      return 'its address';
    }
  }

  function onLost(err) {
    if (closed) return;
    unit = null;
    emit('connection', { connected: false });
    offlineSince ??= Date.now();
    clearTimeout(warningTimer);
    warningTimer = setTimeout(() => {
      warn([{ id: 'offline', severity: 'critical', message: `Lost the connection to the ${profile.model} at ${safeHost()} (${err.message}). Retrying; check its network cable and that nothing else holds its control port.` }]);
    }, OFFLINE_WARNING_AFTER_MS);
    scheduleReconnect();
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
          warn([{ id: 'offline', severity: 'critical', message: `The ${profile.model} at ${safeHost()} is not answering (${err.message}). Retrying.` }]);
        }
        scheduleReconnect();
      }
    }, wait);
    reconnectTimer.unref?.();
  }

  return adapter;
}
