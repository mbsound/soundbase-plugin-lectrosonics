// Every model this plugin drives, in the order the device picker lists them.

import dsqd from './dsqd.js';

export const PROFILES = Object.freeze([dsqd]);

/** The profile for a unit's `id ?` reply, or null for a model not driven yet. */
export const profileForModel = (model) => PROFILES.find((p) => p.ids.includes(String(model ?? '').trim().toUpperCase())) ?? null;

/** The profile for a manifest deviceTypeId, or null. */
export const profileForProduct = (product) => PROFILES.find((p) => p.product === product) ?? null;

/** The profile for a `sim:<key>` device id, or null. */
export const profileForSimId = (id) => PROFILES.find((p) => `sim:${p.key}` === id) ?? null;
