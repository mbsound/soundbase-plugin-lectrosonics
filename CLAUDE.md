# Working on this plugin with Claude

Context for Claude Code and any other coding agent working in this repository.
It is also the shortest accurate description of the plugin here.

## What this repository is

A **SoundBase plugin** for Lectrosonics wireless equipment: a small network
service that provides the units to SoundBase over a versioned HTTP + SSE
contract. SoundBase spawns it as a child process and supervises it. The plugin
holds one TCP connection per unit (port 4080), polls it continuously, and
pushes what it reads to SoundBase as state.

One plugin covers every Lectrosonics model. The wire is shared; each model is a
**dialect**: its poll pages, its commands and its value tables.

```
soundbase-plugin.json        built from the profiles by scripts/build-manifest.mjs — do not edit by hand
main.js                      shell bootstrap — never edit
adapter.js                   model-agnostic: discovery, simulators, connect/reconnect, setProperty dispatch
driver/
  lecnet/client.js           TCP line client: one request in flight, timeouts, resync, loss
  lecnet/reply.js            reply parsing (OK / ERROR / lists / pages), command building
  lecnet/hex.js              HexReader / HexWriter for poll pages
  lecnet/device.js           LecnetDevice: connect, identify, poll rotation, writes — driven by a dialect
  models/<model>.js          a model's page layouts, tables and command names
  models/<model>-device.js   its dialect (ids, pages, rotation) and typed setters
  fake/fake-server.js        FakeLecnet: the TCP side of every simulated unit
  fake/fake-<model>.js       a simulated unit: state, pages, commands
  profiles/common.js         the profile contract and shared helpers
  profiles/<model>.js        a model on the contract: product, card, state keys, settings
  profiles/index.js          the list of profiles
  profiles/manifest.js       the manifest, assembled from the profiles
__tests__/                   wire layer, each model's layouts and driver, the adapter through the real shell
scripts/lectro.mjs           the command-line tool for a real unit
docs/lectrosonics-protocol.md the wire, in full
```

## Invariants — do not violate these without being asked

- **Never edit `main.js`.** It is byte-identical across every first-party plugin.
- **Never implement HTTP, routing, SSE, auth, or state-patch bookkeeping.**
  `@soundbase/plugin-shell` owns all of it.
- **One request in flight per unit.** The unit answers each line with one line
  and never speaks first; a reply is matched to a request only by order. After a
  timeout the client waits out a quiet gap and drops anything that arrives in it.
  Do not add a second connection or pipelining.
- **Every write reads back.** A setter sends its command, then polls the page
  that holds the value, and the adapter reports that page, so the card shows
  what the unit holds. A refusal (`ERROR`) is surfaced as a 409 with the command.
- **All-channel settings carry every channel.** Commands such as `rxalevel`,
  `rxmode` and `rxgrptun` are sent as `name(*)={a,b,c,d}`; the channels not being
  changed get their current values from the latest page. Never send a sentinel.
- **Quoted text has no escape.** Names and descriptions with `"`, `\` or line
  breaks are refused before they reach the unit.
- **Page layouts are pinned by tests** written against byte offsets, independent
  of the simulator. A change that breaks them is a change to the wire.
- **Clamp, do not reject**, for numbers (frequency to the 25 kHz grid and the
  band, levels to the unit's range). Reject only what is wrong on its face.
- **Device ids are stable:** `net:<ip>` (or `net:<ip>:<port>` off the default
  port) for real units, `sim:<model>` for the simulators. They are stored in projects.
- **A product per model.** SoundBase fixes the channel count when a device is
  added. The DSQD product carries the genuine model id `dsqd`.
- **No provenance in this repository.** Comments, docs, tests and commit
  messages say what the code does and what the unit expects, never how that was
  learned. Use documentation addresses (192.0.2.x) and made-up serials.
- **Do not bump the `template` block** in `soundbase-plugin.json`.

## Adding a model

1. `driver/models/<model>.js` and `<model>-device.js`: layouts, tables, the dialect, setters.
2. `driver/fake/fake-<model>.js`: pages built from state, commands applied.
3. `driver/profiles/<model>.js`: the product and its card, state keys, settings, `apply`.
4. Add it to `driver/profiles/index.js`, then `npm run build:manifest`.
5. `__tests__/<model>.test.js`: layouts from hand-written bytes, driver vs fake, the profile.

## The adapter contract

`adapter.js` exports `discoverDevices` and one factory per module its
products use — which ones a device gets is decided by its product's manifest
`capabilities` (`spectrumAnalyzer` → the first; anything else → the second).
The DSQD has both: its card, and its own scan as a spectrum view. The host
opens the spectrum adapter first and waits for it, so its `open()` must not
wait for the unit; the scan works through the card's one connection, never a
second one, and sweeps only while the user allows it (it takes every receiver
off air):

```js
export async function discoverDevices(pluginConfig) → Device[]
export function createSpectrumAnalyzerAdapter(device, pluginConfig) → {
  open()                 → { capabilities, identity }
  applyConfig(cfg)       → effective config, echoing what the device accepted
  startSweep(onTrace)    → calls onTrace(number[]) once per completed sweep; an optional
                           second argument, [{ name, amplitudesDbm }], adds named curves
  stopSweep()
  close()
  onFatal                → assigned by the shell; call it when the transport dies
}
export function createMonitoringAdapter(device, pluginConfig) → {
  open()                 → { channelCount?, layout?, properties?, identity? }; report full state first
  close()
  setProperty(command)   → apply { propertyId, channelIndex?, entityId?, value }; report the result via onState
  onState                → assigned by the shell; onState(key, value) for every state change
  onWarnings, onFatal    → assigned by the shell
}
```

`docs/adapter-reference.md` is the detailed version. The normative
specification is installed, not guessed at:

```
node_modules/@soundbase/plugin-contract/spec/
  soundbase-plugin.schema.json
  core.openapi.yaml
  spectrum-analyzer.openapi.yaml
  channel-monitoring.openapi.yaml
  property-control.openapi.yaml
  state-keys.json
```

**Read those files before answering a question about the contract.** They ship
inside the dependency and always match the shell version in the lockfile, so
they are authoritative in a way that any summary — including this file — is not.

## Verifying a change

In order of what they prove:

```sh
npm run doctor    # is the plugin well-formed at all?
npm test          # adapter through the real shell, over HTTP
npm run manifest  # the manifest the host will refuse or accept
npm run smoke     # boots as a child process, handshakes, sweeps
```

A change is not done because `npm test` passes. If it touches discovery,
startup or the manifest, run the smoke check — that is the path that fails
silently in production, because a plugin that never handshakes is simply
invisible to SoundBase.

## Prompts that work

**Implementing a real device**

> Replace `adapter.js` so it talks to <device> over <transport>. Keep
> `discoverDevices` and `createSpectrumAnalyzerAdapter` as the only exports and
> put the protocol code in `driver/`. Read
> `node_modules/@soundbase/plugin-contract/spec/spectrum-analyzer.openapi.yaml`
> first, and match its semantics
> for `applyConfig`'s echo and trace geometry. Add a fake device beside the
> driver so the tests run with nothing attached. Keep the existing tests
> passing — they are written against the contract, not against the synthetic
> source.

**Adding a device control**

> Add a <name> control. Declare it in `capabilities.controls` from `open()`
> using the config-field vocabulary, read it from `cfg.controls` in
> `applyConfig`, clamp it to what the hardware allows, and echo the settled
> value in the returned `effective.controls`. Add a test that a value outside
> the range comes back clamped rather than rejected, and one that a request
> carrying only this control leaves the others in force.

**Wrapping a native library**

> Read `docs/native-runtimes.md` first. Put the libuhd work in a worker child
> process under `driver/worker/` speaking JSON-lines over stdio, so the driver
> can SIGKILL it when a call wedges. Give the worker a mock mode so tests run
> with no hardware attached.

**Diagnosing "my plugin does not appear in SoundBase"**

> Run `npm run doctor`, then `npm run smoke`, and work from what they report.
> Check in this order: does the manifest validate; does the handshake line
> appear at all; does `GET /devices` return anything; does every device name a
> product the manifest declares. The host gives up on a plugin that does not
> handshake, and logs nothing that explains why. `docs/troubleshooting.md` has
> the full list.

**Renaming the plugin**

> Run `npm run rename <id>` rather than editing by hand — the id appears in the
> manifest, in every product's `deviceTypeId`, in `adapter.js`, in
> `package.json`, and in the `x.<id>.` namespace of every extension state key.
> A partial rename produces a device the host ignores with only a warning line
> in the log, or a manifest the host refuses outright.

## What not to ask for

- **A second transport.** WebSocket, gRPC and subscription protocols are all
  out of scope; the contract is HTTP plus SSE lifecycle events, deliberately.
- **UI.** Plugins do not ship renderer code. If a device needs a knob SoundBase
  has never heard of, that is `capabilities.controls`, which renders generically
  and needs no SoundBase release.
- **Changes to the shell.** If the shell seems to be in the way, that is worth
  raising as an issue rather than working around — a workaround in `adapter.js`
  becomes the thing that breaks on the next contract version.
- **Trace-mode maths, sweep ids, long-polling, or an SSE stream.** All of it is
  already implemented in the shell.
