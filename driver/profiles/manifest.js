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
    contract: { core: '1.5', modules: { ChannelMonitoring: '1.1', PropertyControl: '1.1' } },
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
        help: "The unit's IPv4 address. Lectrosonics units are not found automatically; read the address from the unit's network menu.",
      },
      {
        id: 'port',
        type: 'number',
        label: 'TCP port',
        default: 4080,
        min: 1,
        max: 65535,
        step: 1,
        help: 'The control port. 4080 unless it was changed on the unit.',
      },
    ],
    pluginConfigFields: [
      {
        id: 'discoveryNote',
        type: 'static-text',
        label: `Lectrosonics units (${models}) do not announce themselves on the network. Add each unit by IP address, or list addresses below so the device picker offers them.`,
      },
      {
        id: 'addresses',
        type: 'textinput',
        label: 'Unit addresses',
        default: '',
        help: 'Comma-separated IP addresses (optionally ip:port) to ask, each time the device picker is open, what unit answers there.',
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
