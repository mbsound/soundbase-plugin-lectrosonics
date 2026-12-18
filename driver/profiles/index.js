// Every model this plugin drives, in the order the device picker lists them.

import dsqd from './dsqd.js';
import m2t from './m2t.js';
import ifbt2 from './ifbt2.js';
import venue2 from './venue2.js';
import dr from './dr.js';
import octopack2 from './octopack2.js';

export const PROFILES = Object.freeze([dsqd, m2t, ifbt2, venue2, octopack2, dr]);

/** The profile for a unit's `id ?` reply, or null for a model not driven yet. */
export const profileForModel = (model) => PROFILES.find((p) => p.ids.includes(String(model ?? '').trim().toUpperCase())) ?? null;

/** The profile for a manifest deviceTypeId, or null. */
export const profileForProduct = (product) => PROFILES.find((p) => p.product === product) ?? null;

/** The profile for a `sim:<key>` device id, or null. */
export const profileForSimId = (id) => PROFILES.find((p) => `sim:${p.key}` === id) ?? null;
