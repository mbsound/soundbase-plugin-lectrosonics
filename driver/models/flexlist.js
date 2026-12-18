// A FlexList: up to 24 named receiver profiles an M2T sends to a beltpack
// held at its IR port. The beltpack stores the list; the unit cannot read it
// back, so the plugin keeps the list it last edited.
//
// Sending: `tunnel=3` relays what follows to the beltpack, then `flexclear`,
// then for each entry `flexbegin=-n`, its fields one command each, and
// `flexcommit`; `tunnel=0` ends it.

export const LIMIT = 24;
export const NAME_BYTES = 15;
/** Over a network connection the tunnel is opened with 3. */
export const TUNNEL_NETWORK = 3;

export const MIX_MODES = Object.freeze(['Stereo', 'Mono Ch 1', 'Mono Ch 2', 'Mono 1+2', 'Swap L/R']);
/** Compatibility modes: label -> the token the beltpack takes. */
export const COMPAT = Object.freeze({ Duet: 'DUET', DCHX: 'DCHX', IFB: 'IFB', D2: 'D2', HDM: 'HDM' });
export const COMPAT_LABELS = Object.freeze(Object.keys(COMPAT));
export const METER_MODES = Object.freeze(['Pre-mix', 'Post-mix']);
export const TAPERS = Object.freeze(['Log', 'Linear']);
export const HF_CORNERS = Object.freeze(['5 kHz', '7 kHz']);
export const HF_GAINS = Object.freeze(['+0 dB', '+3 dB', '+6 dB', '+9 dB']);
/** Pre-gain, -2..+6 in 3 dB steps; limiter, -1 = off, 0..6 = 0..-18 dBFS. */
export const PRE_GAINS = Object.freeze([-2, -1, 0, 1, 2, 3, 4, 5, 6].map((g) => `${g > 0 ? '+' : ''}${g * 3} dB`));
export const LIMITERS = Object.freeze([-1, 0, 1, 2, 3, 4, 5, 6].map((l) => (l < 0 ? 'Off' : `${l === 0 ? '0' : -3 * l} dBFS`)));
export const FREQ = Object.freeze({ minKhz: 470_000, maxKhz: 698_000, stepKhz: 25 });

/** A new entry's settings. */
export const DEFAULTS = Object.freeze({
  name: '',
  frequencyKhz: 0,
  compat: 'DCHX',
  mixMode: 0,
  preGain: 0,
  limiter: -1,
  hfCorner: 0,
  hfGain: 0,
  balance: 0,
  width: 100,
  meterMode: 0,
  taperLinear: false,
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const snapKhz = (khz) => clamp(Math.round(khz / FREQ.stepKhz) * FREQ.stepKhz, FREQ.minKhz, FREQ.maxKhz);

/** An entry with every field present and in range; unknown fields dropped. */
export function normalize(e = {}) {
  const n = { ...DEFAULTS, ...e };
  return {
    name: String(n.name ?? '').slice(0, NAME_BYTES),
    frequencyKhz: n.frequencyKhz ? snapKhz(Number(n.frequencyKhz)) : 0,
    compat: COMPAT_LABELS.map((l) => COMPAT[l]).includes(n.compat) ? n.compat : DEFAULTS.compat,
    mixMode: clamp(Math.trunc(n.mixMode) || 0, 0, MIX_MODES.length - 1),
    preGain: clamp(Math.trunc(n.preGain) || 0, -2, 6),
    limiter: clamp(Math.trunc(n.limiter ?? -1), -1, 6),
    hfCorner: clamp(Math.trunc(n.hfCorner) || 0, 0, 1),
    hfGain: clamp(Math.trunc(n.hfGain) || 0, 0, 3),
    balance: clamp(Math.round(n.balance) || 0, -100, 100),
    width: clamp(Math.round(n.width ?? 100), 0, 100),
    meterMode: clamp(Math.trunc(n.meterMode) || 0, 0, 1),
    taperLinear: !!n.taperLinear,
  };
}

/** An entry is sendable once it has a name and a frequency. */
export const isComplete = (e) => !!e.name && e.frequencyKhz > 0;

const mhz = (khz) => String(khz / 1000);

/** The commands for one entry, `index` 1-based. */
export function entryLines(e, index) {
  return [
    `flexbegin=-${index}`,
    `name="${e.name}"`,
    `mhz=${mhz(e.frequencyKhz)}`,
    `mixmode=${e.mixMode}`,
    `width=${e.width}`,
    `pregain=${e.preGain}`,
    `balance=${e.balance}`,
    `hfcorner=${e.hfCorner}`,
    `hfboost=${e.hfGain}`,
    `thresh=${e.limiter}`,
    `metmod=${e.meterMode}`,
    `taper=${e.taperLinear ? 1 : 0}`,
    `linkmode="${e.compat}"`,
    'flexcommit',
  ];
}

/** "1 LEAD VOX 518.500 · 2 KEYS 530.250", or "Empty". */
export function summary(list) {
  if (!list.length) return 'Empty';
  return list.map((e, i) => `${i + 1} ${e.name || '(no name)'} ${e.frequencyKhz ? (e.frequencyKhz / 1000).toFixed(3) : '—'}`).join(' · ');
}

/** A beltpack mix mode (0-5, with 4 = Custom, 5 = Swap L/R) as a FlexList one; Custom has no FlexList equivalent and becomes Stereo. */
export const mixFromBeltpack = (m) => (m === 5 ? 4 : m >= 0 && m <= 3 ? m : 0);

/** Entries for an M2T's channels, from its page: name, frequency, mode and the beltpack settings it holds. */
export function fromChannels(channels, beltpacks) {
  return channels.map((c, i) => {
    const p = beltpacks?.[i] ?? {};
    return normalize({
      name: c.name,
      frequencyKhz: c.frequencyKhz,
      compat: c.compat === 1 ? 'DCHX' : 'DUET',
      mixMode: mixFromBeltpack(p.mixMode),
      preGain: p.preGain,
      limiter: p.limiter,
      hfCorner: p.hfCorner,
      hfGain: p.hfGain,
      balance: p.balance,
      width: p.width,
      meterMode: p.meterMode,
      taperLinear: p.taperLinear,
    });
  });
}
