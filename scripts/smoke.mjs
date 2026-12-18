#!/usr/bin/env node
// Boot the plugin the way SoundBase does and check it answers.
//
// Unit tests import your adapter. This does not: it spawns `main.js` as a
// child process, reads the stdout handshake, and talks HTTP — the same three
// things the host does. A plugin whose tests pass but whose handshake never
// arrives is invisible to SoundBase, and the symptom is "my plugin does not
// appear" with nothing in any log to explain it.
//
// Devices are optional on purpose. If discoverDevices() finds nothing — which
// is the normal case for a hardware plugin on a CI runner — the sweep checks
// are skipped and reported as skipped. Boot and the handshake are still
// proven, and those are the parts that break silently.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HANDSHAKE = 'SB_PLUGIN_READY ';
const BOOT_TIMEOUT_MS = 20_000;
const TRACE_TIMEOUT_MS = 15_000;
const manifestJson = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
// A product that also has meters is a monitored device first (its scan, if any, works through it).
const isSpectrumProduct = (product) => {
  const caps = manifestJson.products.find((p) => p.deviceTypeId === product)?.capabilities ?? {};
  return caps.spectrumAnalyzer === true && caps.meters !== true;
};

const main = fileURLToPath(new URL('../main.js', import.meta.url));
const ok = (msg) => process.stdout.write(`  ok    ${msg}\n`);
const skip = (msg) => process.stdout.write(`  skip  ${msg}\n`);

const child = spawn(process.execPath, [main], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
let failed = false;
const finish = (code) => {
  child.kill();
  process.exit(code);
};

process.stdout.write('booting the plugin\n');

const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(
    () =>
      reject(
        new Error(
          `no ${HANDSHAKE.trim()} line within ${BOOT_TIMEOUT_MS / 1000}s. ` +
            'The host waits for this and gives up the same way.'
        )
      ),
    BOOT_TIMEOUT_MS
  );
  let buffered = '';
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    process.stdout.write(chunk);
    const line = buffered.split('\n').find((l) => l.startsWith(HANDSHAKE));
    if (!line) return;
    clearTimeout(timer);
    try {
      resolve(JSON.parse(line.slice(HANDSHAKE.length)).port);
    } catch (err) {
      reject(new Error(`handshake line is not valid JSON: ${line}`));
    }
  });
  child.on('error', reject);
  child.on('exit', (code) =>
    reject(new Error(`the plugin exited before handshaking (code ${code})`))
  );
}).catch((err) => {
  process.stderr.write(`\nFAILED: ${err.message}\n`);
  finish(1);
});

const base = `http://127.0.0.1:${port}`;
const get = async (path) => {
  const res = await fetch(`${base}${path}`);
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
};
const post = async (path, body) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`POST ${path} -> ${res.status}`);
  return res.json();
};

try {
  ok(`handshake reported port ${port}`);

  const health = await get('/health');
  if (health.ok !== true) throw new Error('/health did not report ok');
  ok('/health');

  const info = await get('/info');
  ok(`/info — ${info.name} ${info.version}, core ${info.contract.core}`);

  const { devices } = await get('/devices');
  ok(`/devices — ${devices.length} discovered`);

  if (devices.length === 0) {
    skip('no device discovered, so the sweep path was not exercised');
    skip('(expected for a hardware plugin on a runner with nothing attached)');
  } else if (!isSpectrumProduct(devices[0].product)) {
    // A monitored device: add it, and wait for live state on the event stream.
    const id = devices[0].id;
    const events = await fetch(`${base}/events`);
    const reader = events.body.getReader();
    const decoder = new TextDecoder();
    await post('/devices', { id, product: devices[0].product, config: devices[0].config ?? {} });
    ok(`device added — ${id}`);
    const seen = new Set();
    let buffer = '';
    const deadline = Date.now() + TRACE_TIMEOUT_MS;
    while (Date.now() < deadline && !(seen.has('frequency') && seen.has('meters'))) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise((r) => setTimeout(() => r({ value: undefined }), 500)),
      ]);
      if (chunk.done) break;
      if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      for (const m of buffer.matchAll(/"key":"([^"]+)"/g)) seen.add(m[1]);
    }
    await reader.cancel().catch(() => {});
    if (!seen.has('frequency') || !seen.has('meters')) {
      throw new Error(`no frequency and meter state within ${TRACE_TIMEOUT_MS / 1000}s of adding ${id}`);
    }
    ok(`state — ${seen.size} keys reported, frequency and meters among them`);
    const removed = await fetch(`${base}/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (removed.status >= 300) throw new Error(`DELETE /devices/${id} -> ${removed.status}`);
    ok('device removed');
  } else {
    const device = encodeURIComponent(devices[0].id);
    const caps = devices[0].capabilities ?? {};
    // Sweep somewhere the device admits it can reach; a hardware adapter is
    // entitled to reject anything else.
    const startHz = Number.isFinite(caps.minFrequencyHz)
      ? caps.minFrequencyHz
      : 470_000_000;
    const stopHz = Number.isFinite(caps.maxFrequencyHz)
      ? Math.min(caps.maxFrequencyHz, startHz + 146_000_000)
      : 616_000_000;

    const applied = await post(`/devices/${device}/configuration`, {
      startHz,
      stopHz,
      pointCount: 401,
    });
    ok(
      `configuration applied — ${applied.startHz}–${applied.stopHz} Hz, ` +
        `${applied.pointCount} points`
    );

    await post(`/devices/${device}/sweep/start`);
    ok('sweep started');

    const deadline = Date.now() + TRACE_TIMEOUT_MS;
    let trace = null;
    while (Date.now() < deadline && !trace) {
      try {
        trace = await get(`/devices/${device}/trace`);
      } catch {
        // 409 until the first sweep completes
      }
    }
    if (!trace) {
      throw new Error(
        `no trace within ${TRACE_TIMEOUT_MS / 1000}s of starting the sweep`
      );
    }
    if (trace.amplitudesDbm.length !== trace.pointCount) {
      throw new Error(
        `trace has ${trace.amplitudesDbm.length} amplitudes but claims ` +
          `pointCount ${trace.pointCount} — the host draws pointCount of them`
      );
    }
    ok(`trace — sweep ${trace.sweepId}, ${trace.pointCount} points`);

    await post(`/devices/${device}/sweep/stop`);
    ok('sweep stopped');
  }
} catch (err) {
  process.stderr.write(`\nFAILED: ${err.message}\n`);
  failed = true;
}

process.stdout.write(
  failed ? '\nsmoke check failed\n' : '\nsmoke check passed\n'
);
finish(failed ? 1 : 0);
