// The plugin manifest, assembled from the model profiles.

import { PROFILES } from './index.js';
import { PLUGIN_ID } from './common.js';

const keyOf = (k) => (typeof k === 'string' ? k : k.key);

/** Every profile's state keys, once each; a key declared twice must agree. */
function mergeStateKeys(profiles) {
  const seen = new Map();
  for (const p of profiles) {
    for (const k of p.manifest.stateKeys) {
      const prior = seen.get(keyOf(k));
      if (prior && JSON.stringify(prior) !== JSON.stringify(k)) {
        throw new Error(`state key ${keyOf(k)} is declared differently by two models`);
      }
      seen.set(keyOf(k), k);
    }
  }
  return [...seen.values()];
}

export function buildManifest({ version = '0.1.0' } = {}) {
  const models = PROFILES.map((p) => p.model).join(', ');
  return {
    manifestVersion: 1,
    id: PLUGIN_ID,
    name: 'Lectrosonics Wireless',
    version,
    license: 'MIT',
    platforms: ['darwin-arm64', 'darwin-x64', 'win32-x64'],
    repository: 'https://github.com/mbsound/soundbase-plugin-lectrosonics',
    maintainers: [{ name: 'Matt Bell', email: 'matt@mbsound.org' }],
    contract: { core: '1.5', modules: { ChannelMonitoring: '1.1', PropertyControl: '1.1', SpectrumAnalyzer: '1.2' } },
    runtime: { type: 'node', entrypoint: 'main.js' },
    deployment: ['managed'],
    template: { name: 'soundbase-plugin-template', version: '1.0.22' },
    products: PROFILES.map((p) => p.manifest.product),
    deviceConfigFields: [
      {
        id: 'host',
        type: 'textinput',
        label: 'IP address',
        required: true,
        manualOnly: true,
        help: "The unit's IPv4 address, from its front-panel network menu.",
      },
      {
        id: 'port',
        type: 'number',
        label: 'TCP port',
        default: 4080,
        min: 1,
        max: 65535,
        step: 1,
        manualOnly: true,
        help: 'The control port. 4080 unless it was changed on the unit.',
      },
    ],
    pluginConfigFields: [
      {
        id: 'discoveryNote',
        type: 'static-text',
        label: `Lectrosonics units (${models}) do not announce themselves on the network, so the plugin looks for them at the addresses you give it. Units it finds are offered in the device picker. A unit can also be added by its IP address.`,
      },
      {
        id: 'addresses',
        type: 'textinput',
        label: 'Where to look',
        default: '',
        help: [
          'Addresses to check for Lectrosonics units, separated by commas or spaces. Each can be:',
          '',
          '- one address: `192.0.2.40`',
          '- an address on another port: `192.0.2.40:4081`',
          '- a range: `192.0.2.10-60` or `192.0.2.10-192.0.2.60`',
          '- a subnet: `192.0.2.0/24`',
          '',
          'Up to 1024 addresses. Found units are checked again every 15 seconds, empty addresses every minute.',
        ].join('\n'),
      },
      {
        id: 'scanLocalNetworks',
        type: 'checkbox',
        label: "Also search this computer's networks",
        default: false,
        help: "Checks every address on each network this computer is on (up to a /22 each) for a unit on port 4080. Leave it off on a network whose operators would object to a scan; list the units' addresses or range above instead.",
      },
      {
        id: 'simulate',
        type: 'checkbox',
        label: 'Simulate units',
        default: false,
        help: 'Adds one simulated unit of each model to the device picker, for trying the plugin with nothing attached.',
      },
    ],
    stateKeys: mergeStateKeys(PROFILES),
  };
}
