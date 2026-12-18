// The Lectrosonics plugin on the SoundBase contract.
//
// Units are addressed by IP: they do not announce themselves, so discovery
// asks the addresses listed in the plugin settings what answers there, and a
// user can always add a unit by address. Each unit gets one TCP connection on
// which its model's driver polls continuously; the model's profile turns every
// page into state. A lost connection is retried for as long as the device
// stays added, with the card showing it offline meanwhile.

import { networkInterfaces } from 'node:os';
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

// Units do not announce themselves, so discovery asks addresses directly: the
// ones listed in the plugin settings (single addresses, ranges, subnets) and,
// when the user allows it, every address on this computer's own networks.
// Each address is probed in the background and remembered; discoverDevices
// only reads what the probes have found, so it always returns at once.

const MAX_TARGETS = 1024;
const SWEEP_CONCURRENCY = 64;
const SWEEP_CONNECT_TIMEOUT_MS = 400;
const RECHECK_FOUND_MS = 15_000;
const RECHECK_EMPTY_MS = 60_000;

const ipToInt = (ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const intToIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');

/**
 * Addresses from the settings text. Accepts, separated by commas, spaces or new lines:
 *   192.0.2.40   192.0.2.40:4081   192.0.2.10-60   192.0.2.10-192.0.2.60   192.0.2.0/24
 * Returns { targets: [{ host, port }], invalid: [token], truncated }.
 */
export function parseTargets(text) {
  const targets = [];
  const seen = new Set();
  const invalid = [];
  let truncated = false;
  const add = (host, port) => {
    const key = `${host}:${port}`;
    if (seen.has(key)) return;
    if (targets.length >= MAX_TARGETS) {
      truncated = true;
      return;
    }
    seen.add(key);
    targets.push({ host, port });
  };
  for (const token of String(text ?? '').split(/[,;\s]+/).filter(Boolean)) {
    const m = /^([\d.]+)(?:(?:-([\d.]+))|(?:\/(\d{1,2})))?(?::(\d{1,5}))?$/.exec(token);
    const port = m?.[4] ? Number(m[4]) : DEFAULT_PORT;
    if (!m || !isIpv4(m[1]) || port < 1 || port > 65535) {
      invalid.push(token);
      continue;
    }
    let from = ipToInt(m[1]);
    let to = from;
    if (m[2] != null) {
      const end = /^\d{1,3}$/.test(m[2]) ? m[1].replace(/\d+$/, m[2]) : m[2];
      if (!isIpv4(end) || ipToInt(end) < from) {
        invalid.push(token);
        continue;
      }
      to = ipToInt(end);
    } else if (m[3] != null) {
      const bits = Number(m[3]);
      if (bits < 16 || bits > 32) {
        invalid.push(token);
        continue;
      }
      const size = 2 ** (32 - bits);
      from = Math.floor(from / size) * size;
      to = from + size - 1;
      if (bits <= 30) {
        from += 1; // network address
        to -= 1; // broadcast address
      }
    }
    for (let n = from; n <= to && !truncated; n += 1) add(intToIp(n), port);
  }
  return { targets, invalid, truncated };
}

/** Every host address on this computer's own IPv4 networks (each capped at a /22). */
export function localNetworkTargets() {
  const ranges = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const nic of list ?? []) {
      if (nic.family !== 'IPv4' || nic.internal || !nic.cidr) continue;
      const bits = Math.max(22, Number(nic.cidr.split('/')[1]));
      if (bits >= 31) continue;
      ranges.push(`${nic.address}/${bits}`);
    }
  }
  const { targets } = parseTargets(ranges.join(' '));
  const own = new Set(Object.values(networkInterfaces()).flat().map((n) => n?.address));
  return targets.filter((t) => !own.has(t.host));
}

const probes = new Map(); // "host:port" -> { at, result, pending }
/** Addresses a device of this plugin is connected to: probing them could take the unit's one control connection. */
const connectedHosts = new Set();

/** Ask one address what unit is there. Resolves { model, serial } or null; never throws. */
export async function probe({ host, port }, { connectTimeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const client = new LecnetClient({ host, port, timeoutMs: PROBE_TIMEOUT_MS, connectTimeoutMs });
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

let sweeping = null;

/** Probe every target that is due, a batch at a time, in the background. */
function sweep(targets) {
  if (sweeping) return sweeping;
  const now = Date.now();
  const due = targets.filter((t) => {
    const key = `${t.host}:${t.port}`;
    if (connectedHosts.has(key)) return false;
    const entry = probes.get(key);
    return !entry || now - entry.at > (entry.result ? RECHECK_FOUND_MS : RECHECK_EMPTY_MS);
  });
  if (!due.length) return null;
  sweeping = (async () => {
    const queue = [...due];
    const worker = async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        const result = await probe(t, { connectTimeoutMs: due.length > 1 ? SWEEP_CONNECT_TIMEOUT_MS : PROBE_TIMEOUT_MS });
        probes.set(`${t.host}:${t.port}`, { at: Date.now(), result });
      }
    };
    await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, queue.length) }, worker));
  })().finally(() => {
    sweeping = null;
  });
  return sweeping;
}

/** Resolves when the sweep in progress (if any) is done. For tests and the CLI. */
export const sweepDone = () => sweeping ?? Promise.resolve();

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
        // no host: SoundBase refuses a second device at the same host, and every simulator is on loopback
        transport: { kind: 'simulated', port: fake.port },
      });
    }
  } else if (simulatorStarts.size) {
    await stopSimulators();
  }
  const { targets } = parseTargets(pluginConfig.addresses);
  if (pluginConfig.scanLocalNetworks === true) {
    const listed = new Set(targets.map((t) => `${t.host}:${t.port}`));
    for (const t of localNetworkTargets()) if (!listed.has(`${t.host}:${t.port}`) && targets.length < MAX_TARGETS * 2) targets.push(t);
  }
  sweep(targets);
  for (const addr of targets) {
    const unit = probes.get(`${addr.host}:${addr.port}`)?.result;
    const profile = unit && profileForModel(unit.model);
    if (!profile) continue;
    found.push({
      id: netId(addr),
      name: `${unit.model} ${addr.host}${unit.serial ? ` (S/N ${unit.serial})` : ''}`,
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
// Shared between a device's monitoring and spectrum adapters
// ---------------------------------------------------------------------------

// A unit takes one control connection, so the spectrum adapter works through
// the monitoring adapter's live connection rather than opening its own.
const liveUnits = new Map(); // device id -> connected LecnetDevice
// Scanning takes every receiver of the unit off air, so it is refused until the
// user allows it for that device. Kept for as long as the plugin runs.
const scanAllowed = new Map(); // device id -> boolean
const activeSweeps = new Map(); // device id -> spectrum adapter that is sweeping

export const isScanAllowed = (id) => scanAllowed.get(id) === true;

async function waitForUnit(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const unit = liveUnits.get(id);
    if (unit && !unit.closed) return unit;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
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
  let connectedKey = null;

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
      // stop a running scan while the connection is still there to send it on
      await activeSweeps.get(device.id)?.stopSweep();
      if (liveUnits.get(device.id) === unit) liveUnits.delete(device.id);
      if (connectedKey) connectedHosts.delete(connectedKey);
      clearTimeout(reconnectTimer);
      clearTimeout(warningTimer);
      unit?.close();
      unit = null;
    },

    async setProperty(command) {
      if (command?.propertyId === 'allowScan' && profile.scan && !profile.scan.passive) {
        if (typeof command.value !== 'boolean') throw new HttpError(400, 'bad_request', 'allowScan takes true or false');
        scanAllowed.set(device.id, command.value);
        if (!command.value) await activeSweeps.get(device.id)?.stopSweep();
        emit(X('allowScan'), command.value);
        return;
      }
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
    liveUnits.set(device.id, d);
    connectedKey = `${addr.host}:${addr.port}`;
    connectedHosts.add(connectedKey);
    polling = true;
    attempt = 0;
    offlineSince = null;
    clearTimeout(warningTimer);
    emit('connection', { connected: true });
    reportIdentity(identity, emit);
    profile.reportAll(d, emit);
    if (profile.scan && !profile.scan.passive) emit(X('allowScan'), isScanAllowed(device.id));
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
    if (liveUnits.get(device.id) === unit) liveUnits.delete(device.id);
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

// ---------------------------------------------------------------------------
// The spectrum adapter: a unit's own scan, where its profile has one
// ---------------------------------------------------------------------------

const SWEEP_GAP_MS = 500;
const UNIT_WAIT_MS = 15_000;

// A profile's `scan` is one of two kinds:
//   active   the unit scans when asked (DSQD). Every receiver goes off air
//            meanwhile, so a sweep needs the user's permission ("Allow scanning").
//   passive  the unit holds a scan a receiver sent it by IR (M2T). Nothing is
//            started; each sweep serves the last scan received.
// `geometry(unit)` gives the points: { startKhz, stepKhz, points }; with no
// unit yet, the model's default.
export function createSpectrumAnalyzerAdapter(device, pluginConfig = {}) {
  const profile = profileFor(device);
  const scan = profile.scan;
  let geo = null;
  let view = null; // point indexes, inclusive
  let sweeping = false;
  let loop = null;

  const endKhz = () => geo.startKhz + (geo.points - 1) * geo.stepKhz;
  const toIndex = (hz) => Math.round((hz / 1000 - geo.startKhz) / geo.stepKhz);
  const effective = () => ({
    startHz: (geo.startKhz + view.from * geo.stepKhz) * 1000,
    stopHz: (geo.startKhz + view.to * geo.stepKhz) * 1000,
    pointCount: view.to - view.from + 1,
    resolved: { sweepTimeMs: scan.sweepTimeMs },
  });
  const warn = (list) => adapter.onWarnings?.(list);

  const adapter = {
    onFatal: null,
    onWarnings: null,

    async open() {
      // Opened before the card's adapter, so it must not wait for the unit: the
      // range comes from the unit when it is already connected, else the model.
      if (!scan) throw new HttpError(501, 'module_not_supported', `the ${profile.model} has no scan`);
      const unit = liveUnits.get(device.id);
      geo = scan.geometry(unit);
      view = { from: 0, to: geo.points - 1 };
      return {
        capabilities: {
          minFrequencyHz: geo.startKhz * 1000,
          maxFrequencyHz: endKhz() * 1000,
          minStepHz: geo.stepKhz * 1000,
          maxStepHz: geo.stepKhz * 1000,
        },
        identity: { model: unit?.identity?.model ?? profile.model, firmware: unit?.identity?.firmware ?? '' },
      };
    },

    // The scan always covers the whole range at a fixed step; a narrower view is a slice of it.
    async applyConfig(cfg = {}) {
      let from = cfg.startHz != null ? toIndex(cfg.startHz) : view.from;
      let to = cfg.stopHz != null ? toIndex(cfg.stopHz) : view.to;
      from = Math.min(Math.max(0, from), geo.points - 2);
      to = Math.min(Math.max(from + 1, to), geo.points - 1);
      view = { from, to };
      return effective();
    },

    async startSweep(onTrace) {
      if (sweeping) return;
      const unit = await waitForUnit(device.id, UNIT_WAIT_MS);
      if (!unit) throw new HttpError(503, 'device_unavailable', `the ${profile.model} is not connected; its scan works through the connection its channel cards use`);
      const now = scan.geometry(unit);
      if (now.startKhz !== geo.startKhz || now.points !== geo.points) {
        // opened before the unit was known: reopen with the unit's own range
        adapter.onFatal?.(new Error(`the ${profile.model}'s scan range is ${now.startKhz / 1000}-${(now.startKhz + (now.points - 1) * now.stepKhz) / 1000} MHz; reopening`));
        return;
      }
      if (!scan.passive) {
        if (!isScanAllowed(device.id)) {
          throw new HttpError(409, 'scan_not_allowed', `Scanning takes all of the ${profile.model}'s receivers off air. Turn on "Allow scanning" in its settings first.`);
        }
        await scan.start(unit);
      }
      sweeping = true;
      activeSweeps.set(device.id, adapter);
      if (!scan.passive) warn([{ id: 'scanning', severity: 'warning', message: `The ${profile.model} is scanning: its receivers carry no audio until the scan is stopped.` }]);
      loop = (async () => {
        while (sweeping) {
          const u = liveUnits.get(device.id);
          try {
            if (!u) throw new Error('not connected');
            const levels = await scan.read(u);
            if (!sweeping) break;
            if (levels == null) {
              warn([{ id: 'no-scan', severity: 'info', message: scan.emptyMessage ?? `The ${profile.model} holds no scan yet.` }]);
            } else {
              if (scan.passive) warn([]);
              onTrace(levels.slice(view.from, view.to + 1));
            }
          } catch (err) {
            if (!sweeping) break;
            warn([{ id: 'scan-paused', severity: 'warning', message: `The ${profile.model}'s scan cannot be read right now (${err.message}); retrying.` }]);
          }
          await new Promise((r) => setTimeout(r, SWEEP_GAP_MS));
        }
      })();
    },

    async stopSweep() {
      if (!sweeping) return;
      sweeping = false;
      if (activeSweeps.get(device.id) === adapter) activeSweeps.delete(device.id);
      await loop;
      const unit = liveUnits.get(device.id);
      if (unit && !scan.passive) await scan.stop(unit).catch(() => {});
      warn([]);
    },

    async close() {
      await adapter.stopSweep().catch(() => {});
    },
  };
  return adapter;
}
