# The Lectrosonics control protocol, as this plugin uses it

## Transport

- TCP, default port **4080** (settable on the unit). One connection per unit.
- ASCII lines. A command ends in `\r`. Every command gets exactly one reply
  line ending in `\n`. The unit never sends anything unprompted.
- On connect the plugin sends a single `0x18` (Ctrl-X), which clears any
  partial command the unit is holding.

## Commands

| Form | Example | Reply |
|---|---|---|
| query | `rxfreq ?` | `OK 614125`, `OK "TEXT"` or `OK {a,b,c,d}` |
| set one channel | `rxfreq(2)=614125` | `OK` |
| set every channel | `rxalevel(*)={0,-10,3,8}` | `OK` |
| set text | `rxname(1)="LEAD VOX"` | `OK` |
| poll page | `pollrx? $` | `OK $<hex>` |

A reply that is not `OK` (normally `ERROR`) is a refusal. Channels are numbered
from 1. Quoted text has no escape: it cannot contain `"`, `\` or line breaks.

## Identity

`id ?` (model, e.g. `DSQD`), `serial ?`, `version ?` (firmware),
`hversion ?` (hardware), `desc ?` (the unit's description).

## Poll pages

A page is `OK $` followed by hex: two digits per byte, fields packed back to
back. Multi-byte fields are little-endian unless noted. Strings are
fixed-width: the text, `00`, then `FF` padding.

### DSQD

Every page starts with the **fast block**, 31 bytes for each of the 4 channels:

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | bit0 PLL lock, bit1 link, bit2 keys match, bit3 audio unsquelched, bit4 antenna A, bit5 battery low, bit6 battery critical, bit7 battery timer expired |
| 1 | 1 | bit0 talkback active, bit1 transmitter muted, bit2 scanning |
| 3 | 2 | RSSI, quarter-dBµV steps: dBm = raw / 4 − 107 |
| 5 | 1 | audio peak, signed, half-dB: dBFS = raw / 2 |
| 6 | 1 | audio average, same scale |
| 7 | 1 | transmitter battery % |
| 8 | 1 | battery voltage, tenths of a volt |
| 9 | 2 | battery timer, minutes |
| 11 | 1 | battery voltage, extra millivolts |
| 12 | 1 | bit0 EVM state |

Then, per poll:

- **`pollrx`**, 38 bytes per channel. Offset 0 is flags: bit0 powered, bit1 phase
  inverted, bit2 muted, bit3 talkback, bits 4–5 talkback output − 1. The rest:
  - 1: group tuning (0 off, 1–4 U–X)
  - 2: name (15)
  - 17: compatibility mode
  - 18: frequency (s32, kHz)
  - 22: real-time frequency (s32, kHz)
  - 26: output level (s8, dB)
  - 27: SmartNR (0 off, 1 normal, 2 full)
  - 28: pilot block (u16)
  - 30: real-time pilot block (u16)
  - 32: diversity mode
- **`polltx`**: 2 × 39 bytes per channel, the live transmitter then the settings
  staged for it.
  - Offset 0 is flags: bit0 RF on, bit1 phase, bit2 auto-on, bit3 panel lock,
    bit4 25 kHz step (else 100), bit5 has key, bit6 key stored, bit7 use
    receiver name.
  - The rest: 2 name (15), 17 type, 18 block (4 chars), 22 battery type,
    23 battery alert minutes (u16), 25 button, 26 gain (255 none, over 192:
    minus 192), 27 low cut, 28 backlight.
  - The live slot then carries the transmitter firmware: offset 29, bit0 means
    present and bits 1–7 are the major version; offset 30 is the minor version.
- **`pollmf`**: 58 bytes.
  - Offset 0 is flags: bit0 panel lock, bit1 DHCP, bit2 receiver has key,
    bit3 key stored, bits 4–5 antenna power, bit6 test tones on.
  - The rest: 1 key policy, 2 description (30), 32 backlight, 33 IP, 37 netmask,
    41 gateway, 45 MAC (6), 51 TCP port (u16), 53 HTTP port (u16), 55 LCD
    timeout, 56 group-change counter (s16).
- **`pollug`**: 4 groups (U–X) × 32 entries, each a **big-endian** u16 in 25 kHz
  units, where `FFFF` means empty. Then 4 names of 8 bytes. Fetch it when the
  `pollmf` group counter changes.
- **`polltt`**: 1 byte, the test tone on/off per channel (bit n = channel n+1).
  `ERROR` on firmware without test tones.

### DSQD settings

- **Per channel, `x(n)=v`:**
  - `rxfreq` (kHz, 470100–614375, multiple of 25)
  - `rxmute`, `rxpwr`, `rxphase` (0/1)
  - `rxsmartnr` (0–2)
  - `rxname="…"` (15 characters)
  - `rxtone` (0/1)
- **Every channel at once, `x(*)={a,b,c,d}`:**
  - `rxalevel` (−35…+8 dB)
  - `rxmode` (compatibility mode)
  - `rxgrptun`
  - `rxtben`
  - `txstepsize`

  Send the current value for every channel you are not changing.
- **The unit:** `desc="…"` (30 characters).
- **Compatibility modes:** 0 D2, 1 Duet Ch 1, 2 Duet Ch 2, 3 NA Hybrid, 4 EU Hybrid,
  5 NU Hybrid, 6 JA Hybrid, 9 DCHX Left, 10 DCHX Right, 11 HDM.
