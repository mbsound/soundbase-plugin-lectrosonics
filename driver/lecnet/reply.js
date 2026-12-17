// Parsing and building the text lines of the Lectrosonics command protocol.
//
//   set     name(1)=614125\r          -> OK ...
//   query   name ?\r                  -> OK 614125   |  OK "TEXT"  |  OK {a,b,c}
//   page    pollrx? $\r               -> OK $<hex>
//
// A reply that does not start with OK (usually ERROR) is a refusal.

export class LecnetError extends Error {
  constructor(message, { command, reply } = {}) {
    super(message);
    this.name = 'LecnetError';
    this.command = command;
    this.reply = reply;
  }
}

/** Split a reply line into tokens the way the unit separates them (whitespace, else '#'). */
function tokens(line) {
  const text = String(line ?? '').trim();
  let parts = text.split(/\s+/).filter(Boolean);
  if (parts.length === 1 && parts[0] === text && text.includes('#')) parts = text.split('#');
  return parts;
}

/** True when the reply acknowledges: its first or second token is `OK`. */
export function isOk(line) {
  const t = tokens(line);
  return t[0] === 'OK' || t[1] === 'OK';
}

/** The value part of an `OK <value>` reply, as text (quotes kept), or null if not OK. */
export function okValue(line) {
  const text = String(line ?? '').trim();
  const m = /^(?:\S+\s+)?OK(?:\s+(.*))?$/.exec(text);
  if (!m) return null;
  return (m[1] ?? '').trim();
}

/** `"TEXT"` -> `TEXT`; anything else unchanged. */
export function unquote(value) {
  const v = String(value ?? '').trim();
  return v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
}

/** `{a,b,c}` -> ['a','b','c']; a bare value -> [value]. */
export function parseList(value) {
  const v = String(value ?? '').trim();
  const inner = v.startsWith('{') && v.endsWith('}') ? v.slice(1, -1) : v;
  return inner === '' ? [] : inner.split(',').map((s) => unquote(s.trim()));
}

/** The hex body of an `OK $<hex>` page reply, or null. */
export function pageBody(line) {
  const text = String(line ?? '').replace(/[\r\n]+$/, '');
  const at = text.indexOf('OK $');
  if (at < 0) return null;
  const hex = text.slice(at + 4).trim();
  return hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hex) ? hex : null;
}

/** Characters a quoted value cannot carry: the unit has no escape for them. */
export const UNQUOTABLE = /["\\\r\n]/;

/** `name(i)=v`, `name(i,j)=v`, `name=v`. Strings are quoted; arrays become `{a,b}`. */
export function buildSet(name, index, value) {
  const idx = index == null ? '' : `(${Array.isArray(index) ? index.join(',') : index})`;
  return `${name}${idx}=${formatValue(value)}`;
}

export function formatValue(value) {
  if (Array.isArray(value)) return `{${value.map(formatValue).join(',')}}`;
  if (typeof value === 'string') {
    if (UNQUOTABLE.test(value)) throw new LecnetError(`text cannot contain quotes, backslashes or line breaks: ${value}`);
    return `"${value}"`;
  }
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number' && Number.isFinite(value)) return String(Math.trunc(value));
  throw new LecnetError(`unsupported value: ${value}`);
}
