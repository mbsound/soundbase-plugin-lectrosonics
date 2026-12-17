#!/usr/bin/env node
// Command-line tool for a real Lectrosonics unit.
//
//   npm run lectro -- id <ip>[:port]              what answers at that address
//   npm run lectro -- status <ip>[:port]          everything the plugin reads from a DSQD
//   npm run lectro -- watch <ip>[:port]           meters and link, live (Ctrl-C to stop)
//   npm run lectro -- raw <ip>[:port] "<command>" send one command, print the reply
//   npm run lectro -- page <ip>[:port] <poll>     one poll page, as hex and parsed
//
// Add --trace to any of them to print every line sent and received.

import { LecnetClient } from '../driver/lecnet/client.js';
import { DsqdDevice } from '../driver/models/dsqd-device.js';
import * as dsqd from '../driver/models/dsqd.js';
import { parseAddress } from '../adapter.js';

const args = process.argv.slice(2);
const trace = args.includes('--trace');
const [cmd, target, ...rest] = args.filter((a) => a !== '--trace');

function usage(code = 1) {
  process.stderr.write(
    [
      'usage:',
      '  npm run lectro -- id <ip>[:port]',
      '  npm run lectro -- status <ip>[:port]',
      '  npm run lectro -- watch <ip>[:port]',
      '  npm run lectro -- raw <ip>[:port] "<command>"',
      '  npm run lectro -- page <ip>[:port] <pollrx|polltx|pollmf|pollug|polltt>',
      'add --trace to print the traffic',
      '',
    ].join('\n'),
  );
  process.exit(code);
}

const addr = parseAddress(target);
if (!cmd || !addr) usage();

const showTraffic = (client) => {
  if (trace) client.traffic = (dir, line) => process.stderr.write(`${dir === 'out' ? '>>' : dir === 'in' ? '<<' : '..'} ${line}\n`);
};

async function withClient(fn) {
  const client = new LecnetClient(addr);
  showTraffic(client);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

async function main() {
  switch (cmd) {
    case 'id':
      await withClient(async (c) => {
        for (const q of ['id', 'serial', 'version', 'hversion', 'desc']) {
          const v = await c.query(q).catch((e) => `(${e.message})`);
          process.stdout.write(`${q.padEnd(9)} ${v}\n`);
        }
      });
      return;

    case 'raw': {
      const line = rest.join(' ');
      if (!line) usage();
      await withClient(async (c) => process.stdout.write(`${await c.ask(line)}\n`));
      return;
    }

    case 'page': {
      const poll = rest[0];
      if (!dsqd.BODY_BYTES[poll]) usage();
      await withClient(async (c) => {
        const hex = await c.page(poll);
        if (hex == null) {
          process.stdout.write(`${poll}: ERROR (not supported by this unit)\n`);
          return;
        }
        process.stdout.write(`${poll}: ${hex.length / 2} bytes (layout: ${dsqd.pageBytes(poll)})\n${hex}\n\n`);
        process.stdout.write(`${JSON.stringify(dsqd.parsePage(poll, hex), null, 2)}\n`);
      });
      return;
    }

    case 'status': {
      const d = new DsqdDevice(addr);
      d.on('pollError', (e) => process.stderr.write(`poll: ${e.message}\n`));
      await d.open();
      showTraffic(d.client);
      d.running = false;
      const { identity, state, features } = d;
      process.stdout.write(`${identity.model}  serial ${identity.serial}  firmware ${identity.firmware}  hardware ${identity.hardware}\n`);
      process.stdout.write(`"${state.mf.description}"  ${state.mf.ip}  ${state.mf.mac}  port ${state.mf.tcpPort}  test tones ${features.testTones ? 'yes' : 'no'}\n\n`);
      state.rx.forEach((r, i) => {
        const f = state.fast[i];
        const t = state.tx[i];
        process.stdout.write(
          `ch${i + 1}  ${(r.frequencyKhz / 1000).toFixed(3)} MHz  "${r.name}"  ${dsqd.compatLabel(r.compat)}  ` +
            `${r.powered ? 'on' : 'OFF'}${r.mute ? ' MUTED' : ''}  level ${r.audioLevel} dB  NR ${dsqd.SMART_NR[r.smartNr] ?? r.smartNr}\n` +
            `     link ${f.link ? 'yes' : 'no'}  RF ${f.rfDbm.toFixed(1)} dBm  audio ${f.audioDb} dBFS  ` +
            `battery ${f.batteryPercent}% ${f.batteryVolts.toFixed(2)} V  timer ${f.batteryTimerMin} min  tx "${t.live.name}"\n`,
        );
      });
      d.close();
      return;
    }

    case 'watch': {
      const d = new DsqdDevice(addr);
      await d.open();
      showTraffic(d.client);
      d.on('fast', (fast) => {
        const line = fast
          .map((f, i) => `${i + 1}:${f.link ? `${f.rfDbm.toFixed(0)}dBm ${f.audioDb.toFixed(0)}dB ${f.antennaA ? 'A' : 'B'}` : '--'}`)
          .join('  ');
        process.stdout.write(`\r${line}   `);
      });
      d.on('lost', (e) => {
        process.stdout.write(`\nlost: ${e.message}\n`);
        process.exit(1);
      });
      process.on('SIGINT', () => {
        d.close();
        process.stdout.write('\n');
        process.exit(0);
      });
      return;
    }

    default:
      usage();
  }
}

main().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
