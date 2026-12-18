# Lectrosonics Wireless for SoundBase

A [SoundBase](https://soundbase.app) plugin that brings Lectrosonics wireless
equipment into SoundBase's device monitoring: one card per channel with RF and
audio meters, transmitter battery, link, frequency and name, and the receiver's
settings editable from SoundBase.

**Status: 0.2.0. Every model is built against the protocol and tested against
simulated units; none has yet been run against real hardware.**

| Model | Channels | On the card | Settable from SoundBase |
|---|---|---|---|
| DSQD, DSQD/AES3 | 4 | RF and audio meters, link, antenna, battery, transmitter, mode | frequency, name, mute, power, compatibility mode, group tuning, output level, SmartNR, phase, test tone |
| M2T, M2T-X (all variants) | 2 | input meters, clip, RF on, power, mode, beltpack settings | frequency, name, mute, RF on, RF power, mode, per-input name, mute, type, level, trim, phase |
| IFBT2.0 (all variants) | 2 | audio meter, RF on, power, mode, receiver type and block | frequency, name, mute, RF on, RF power, mode, group, input type and trim, rolloff, phase, test tone |
| Venue 2 (VRM2WB) | 6 slots | RF and audio meters, link, battery, transmitter, mode, pilot | frequency, name, mute, power, mode, diversity, squelch, group, talkback, output level, SmartNR, phase, panel lock, antenna power |
| OctoPack2 | 8 (4 modules) | RF and audio meters, link, battery, mode | frequency, name, power, mode, phase, SmartNR, squelch, output level |
| DR | 6 slots | RF and audio meters, link, battery, transmitter, output type | frequency, name, mute, power, output and monitor levels |

The DSR4, DSR, DCR822 and the original Venue connect by USB only and are not
covered by this network plugin.

## Adding a unit

Lectrosonics units do not announce themselves on the network, so the plugin
looks for them where you tell it to:

- **Plugin settings → Where to look**: addresses separated by commas or spaces.
  Each entry can be a single address (`192.0.2.40`), an address on another port
  (`192.0.2.40:4081`), a range (`192.0.2.10-60`) or a subnet (`192.0.2.0/24`), up
  to 1024 addresses. Every unit found there is offered in the device picker,
  named by model, address and serial number.
- **Also search this computer's networks**: checks every address of each network
  the computer is on. Off by default, because it is a port scan; use it where
  that is welcome.
- Or **add a device by hand**: choose the model and enter its IP address.

The unit takes one control connection at a time: close Wireless Designer's
connection to a unit before adding it here.

**Simulate units** in the plugin settings adds one simulated unit of each model,
for trying the plugin with nothing attached.

SoundBase 2.28 also drives the DSQD natively. Add each unit through one or the
other, not both.

## Checking a unit from the command line

```sh
npm ci
npm run lectro -- id 192.0.2.40
npm run lectro -- status 192.0.2.40
npm run lectro -- watch 192.0.2.40
npm run lectro -- raw 192.0.2.40 "rxfreq ?"
```

Add `--trace` to see every line sent and received.

## Development

```sh
npm ci
npm test          # driver, simulator and the adapter through the real shell
npm run doctor    # is the plugin well-formed
npm run smoke     # boots it as SoundBase does; SB_LECTRO_SIMULATE=1 adds the simulated units
npm run install:local   # copy this working copy into the local SoundBase Desktop's plugins folder
```

Working on a card in the app: edit the product's `layout` in
`driver/profiles/<model>.js`, run `npm run install:local`, reload the plugin in
SoundBase's Plugins panel, then remove and re-add the device (SoundBase keeps a
device's card from when it was added). With **Simulate units** ticked every
model is available without hardware.

`docs/lectrosonics-protocol.md` describes the wire. `CLAUDE.md` describes the
layout of the code and the rules it keeps.

## License

MIT
