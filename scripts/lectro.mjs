#!/usr/bin/env node
// Command-line tool for a real Lectrosonics unit.
//
//   npm run lectro -- id <ip>[:port]              what answers at that address
//   npm run lectro -- status <ip>[:port]          everything the plugin reads, for any supported model
//   npm run lectro -- watch <ip>[:port]           DSQD meters and link, live (Ctrl-C to stop)
//   npm run lectro -- raw <ip>[:port] "<command>" send one command, print the reply
//   npm run lectro -- page <ip>[:port] <poll>     one poll page, as hex and parsed
//
// Add --trace to any of them to print every line sent and received.

import { LecnetClient } from '../driver/lecnet/client.js';
import { DsqdDevice } from '../driver/models/dsqd-device.js';
import { parseAddress } from '../adapter.js';
import { profileForModel } from '../driver/profiles/index.js';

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
      '  npm run lectro -- page <ip>[:port] <poll name, e.g. pollrx>',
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
      if (!poll) usage();
      await withClient(async (c) => {
        const model = await c.query('id');
        const hex = await c.page(poll);
        if (hex == null) {
          process.stdout.write(`${poll}: ERROR (not supported by this unit)\n`);
          return;
        }
        process.stdout.write(`${model} ${poll}: ${hex.length / 2} bytes\n${hex}\n\n`);
        const dialect = profileForModel(model)?.createDevice(addr).dialect;
        if (!dialect) return;
        try {
          process.stdout.write(`${JSON.stringify(dialect.parsePage(poll, hex, { host: addr.host, state: {}, features: {} }).events, null, 2)}\n`);
        } catch (err) {
          process.stdout.write(`(does not parse: ${err.message})\n`);
        }
      });
      return;
    }

    case 'status': {
      const model = await withClient((c) => c.query('id'));
      const profile = profileForModel(model);
      if (!profile) throw new Error(`${addr.host} is a ${model || 'device that did not say what it is'}; this plugin does not drive it yet`);
      const d = profile.createDevice(addr);
      d.on('pollError', (e) => process.stderr.write(`poll: ${e.message}\n`));
      await d.open();
      showTraffic(d.client);
      d.running = false;
      const state = {};
      profile.reportAll(d, (key, value) => {
        state[key] = value;
      });
      process.stdout.write(`${JSON.stringify({ identity: d.identity, features: d.features, state }, null, 2)}\n`);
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
