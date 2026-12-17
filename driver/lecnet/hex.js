// Readers and writers for the hex pages a Lectrosonics unit returns to a poll.
//
// A page is `OK $` followed by an even number of hex digits: one byte per
// two digits, fields packed back to back with no separators. Multi-byte
// fields are little-endian unless a model's layout says otherwise, and
// strings are fixed-width: the text, a 0x00 terminator, then 0xFF padding.

export class HexReader {
  /** @param {string} hex the page body, without `OK $` */
  constructor(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      throw new Error('not a hex page');
    }
    this.bytes = Buffer.from(hex, 'hex');
    this.pos = 0;
  }

  get length() {
    return this.bytes.length;
  }

  get remaining() {
    return this.bytes.length - this.pos;
  }

  need(n) {
    if (this.pos + n > this.bytes.length) {
      throw new RangeError(`page too short: need ${n} byte(s) at offset ${this.pos}, have ${this.remaining}`);
    }
  }

  skip(n) {
    this.need(n);
    this.pos += n;
    return this;
  }

  u8() {
    this.need(1);
    return this.bytes.readUInt8(this.pos++);
  }

  s8() {
    this.need(1);
    return this.bytes.readInt8(this.pos++);
  }

  u16le() {
    this.need(2);
    const v = this.bytes.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }

  s16le() {
    this.need(2);
    const v = this.bytes.readInt16LE(this.pos);
    this.pos += 2;
    return v;
  }

  u16be() {
    this.need(2);
    const v = this.bytes.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  s32le() {
    this.need(4);
    const v = this.bytes.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  /** A fixed-width string field: read up to the first 0x00, always consume `width` bytes. */
  str(width) {
    this.need(width);
    const field = this.bytes.subarray(this.pos, this.pos + width);
    this.pos += width;
    const end = field.indexOf(0);
    return field.subarray(0, end < 0 ? width : end).toString('latin1');
  }

  /** `count` dotted-quad bytes, e.g. an IPv4 address. */
  dotted(count = 4) {
    const parts = [];
    for (let i = 0; i < count; i++) parts.push(this.u8());
    return parts.join('.');
  }

  /** `count` bytes as upper-case hex pairs joined by `sep`, e.g. a MAC address. */
  hexBytes(count, sep = ':') {
    const parts = [];
    for (let i = 0; i < count; i++) parts.push(this.u8().toString(16).toUpperCase().padStart(2, '0'));
    return parts.join(sep);
  }
}

/** Builds a page, the mirror image of HexReader. Used by the simulator and tests. */
export class HexWriter {
  constructor() {
    this.parts = [];
  }

  raw(buf) {
    this.parts.push(Buffer.from(buf));
    return this;
  }

  zeros(n) {
    return this.raw(Buffer.alloc(n));
  }

  u8(v) {
    const b = Buffer.alloc(1);
    b.writeUInt8(v & 0xff);
    return this.raw(b);
  }

  s8(v) {
    const b = Buffer.alloc(1);
    b.writeInt8(Math.max(-128, Math.min(127, v)));
    return this.raw(b);
  }

  u16le(v) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v & 0xffff);
    return this.raw(b);
  }

  s16le(v) {
    const b = Buffer.alloc(2);
    b.writeInt16LE(v);
    return this.raw(b);
  }

  u16be(v) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v & 0xffff);
    return this.raw(b);
  }

  s32le(v) {
    const b = Buffer.alloc(4);
    b.writeInt32LE(v);
    return this.raw(b);
  }

  /** Text, then 0x00, then 0xFF padding to `width` bytes. Text of exactly `width` has no terminator. */
  str(text, width) {
    const b = Buffer.alloc(width, 0xff);
    const t = Buffer.from(String(text ?? ''), 'latin1').subarray(0, width);
    t.copy(b);
    if (t.length < width) b[t.length] = 0;
    return this.raw(b);
  }

  dotted(text, count = 4) {
    const parts = String(text ?? '').split('.').map((p) => Number(p) || 0);
    for (let i = 0; i < count; i++) this.u8(parts[i] ?? 0);
    return this;
  }

  hexBytes(text, count) {
    const parts = String(text ?? '').split(/[:-]/).map((p) => parseInt(p, 16) || 0);
    for (let i = 0; i < count; i++) this.u8(parts[i] ?? 0);
    return this;
  }

  get length() {
    return this.parts.reduce((n, b) => n + b.length, 0);
  }

  toHex() {
    return Buffer.concat(this.parts).toString('hex').toUpperCase();
  }
}
