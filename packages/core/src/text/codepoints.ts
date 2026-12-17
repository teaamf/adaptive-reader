/**
 * Code-point indexing over a JS (UTF-16) string. ADR-002: all canonical
 * offsets are Unicode code points; UTF-16 / UTF-8 appear only at boundaries.
 */
export class CodePointIndex {
  /** cpToU16[i] = UTF-16 offset of code point i; length = cpLength + 1. */
  private readonly cpToU16: Uint32Array;
  readonly cpLength: number;

  constructor(readonly text: string) {
    const offsets: number[] = [];
    let u = 0;
    for (const ch of text) {
      offsets.push(u);
      u += ch.length;
    }
    offsets.push(u);
    this.cpToU16 = Uint32Array.from(offsets);
    this.cpLength = offsets.length - 1;
  }

  toU16(cp: number): number {
    if (!Number.isInteger(cp) || cp < 0 || cp > this.cpLength) {
      throw new RangeError(`code point offset ${cp} outside [0, ${this.cpLength}]`);
    }
    return this.cpToU16[cp]!;
  }

  /** Maps a UTF-16 offset to a code-point offset. Throws inside a surrogate pair. */
  fromU16(u16: number): number {
    let lo = 0;
    let hi = this.cpLength;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = this.cpToU16[mid]!;
      if (v === u16) return mid;
      if (v < u16) lo = mid + 1;
      else hi = mid - 1;
    }
    throw new RangeError(`UTF-16 offset ${u16} falls inside a surrogate pair or outside the text`);
  }

  slice(startCp: number, endCp: number): string {
    return this.text.slice(this.toU16(startCp), this.toU16(endCp));
  }
}

export function cpLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export function u16Length(cps: readonly string[]): number {
  let n = 0;
  for (const c of cps) n += c.length;
  return n;
}

/** UTF-8 byte offset → code point offset (for services such as Polly speech marks). */
export function utf8ToCp(text: string, byteOffset: number): number {
  let bytes = 0;
  let cp = 0;
  for (const ch of text) {
    if (bytes === byteOffset) return cp;
    if (bytes > byteOffset) break;
    const c = ch.codePointAt(0)!;
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    cp++;
  }
  if (bytes === byteOffset) return cp;
  throw new RangeError(`UTF-8 offset ${byteOffset} does not fall on a code point boundary`);
}
