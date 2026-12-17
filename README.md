# Lectrosonics Wireless for SoundBase

A [SoundBase](https://soundbase.app) plugin that brings Lectrosonics wireless
equipment into SoundBase's device monitoring: one card per channel with RF and
audio meters, transmitter battery, link, frequency and name, and the receiver's
settings editable from SoundBase.

**Status: 0.1.0, first release, not yet run against a unit.** The DSQD is the
first model. M2T, IFBT2, OctoPack2, Venue 2 and DR are planned, in that order,
on the same driver.

| Model | Connection | Channels | In this release |
|---|---|---|---|
| DSQD, DSQD/AES3 | Ethernet, TCP 4080 | 4 | Meters, link, battery, frequency, name, mute, power, compatibility mode, group tuning, output level, SmartNR, phase, test tone, unit description |

## Adding a unit

Lectrosonics units do not announce themselves on the network, so SoundBase
cannot find them on its own:

- **Add a device** → choose *Lectrosonics DSQD* → enter the unit's IP address
  (from its front-panel network menu). The control port is 4080 unless it was
  changed on the unit.
- Or list addresses in the plugin settings (**Unit addresses**, comma
  separated, `ip` or `ip:port`). Every listed address that answers as a
  supported unit is then offered in the device picker.

The unit takes one control connection at a time: close Wireless Designer's
connection to a unit before adding it here.

**Simulate a DSQD** in the plugin settings adds a simulated unit, for trying the
plugin with nothing attached.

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
npm run smoke     # boots it as SoundBase does; SB_LECTRO_SIMULATE=1 adds the simulated unit
```

`docs/lectrosonics-protocol.md` describes the wire. `CLAUDE.md` describes the
layout of the code and the rules it keeps.

## License

MIT
