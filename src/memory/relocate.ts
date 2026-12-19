/**
 * Rewrites all absolute 16-bit loop pointers ($D0-$D7) inside an FF1 music track
 * from `sourceBase` to `targetBase`.
 *
 * FF1 bytecode instruction lengths (from bank_0D.asm):
 * - $00-$BF (note):             1 byte
 * - $C0-$CF (rest):             1 byte
 * - $D0-$D7 (loop + 16-bit ptr): 3 bytes
 * - $D8-$DF (octave):           1 byte
 * - $E0-$EF (envelope pattern): 1 byte
 * - $F0-$F7 (no-op):            1 byte
 * - $F8     (envelope speed):   2 bytes ($F8 + 1 param byte)
 * - $F9-$FE (tempo):            1 byte
 * - $FF     (end of song):      1 byte
 */
export function rebaseTrackPointers(
  bytes: Uint8Array,
  sourceBase: number,
  targetBase: number,
): Uint8Array {
  const out = new Uint8Array(bytes);
  const delta = (targetBase - sourceBase) & 0xffff;

  if (delta === 0) {
    return out;
  }

  let i = 0;
  while (i < out.length) {
    const op = out[i];

    if (op >= 0xd0 && op <= 0xd7) {
      // Loop command: 2-byte little-endian absolute pointer follows.
      if (i + 2 < out.length) {
        const origTarget = out[i + 1] | (out[i + 2] << 8);
        const nextTarget = (origTarget + delta) & 0xffff;
        out[i + 1] = nextTarget & 0xff;
        out[i + 2] = (nextTarget >> 8) & 0xff;
      }
      i += 3;
    } else if (op === 0xf8) {
      // Envelope speed: skip $F8 and its 1-byte argument so the argument is never parsed as an opcode.
      i += 2;
    } else {
      i += 1;
    }
  }

  return out;
}

/**
 * Inspects an FF1 track byte stream and returns its trailing `$D0` loop target
 * if the final instruction is a `$D0` infinite loop pointing to a `$100`-aligned
 * address (low byte === $00); otherwise returns `null`.
 */
export function detectTrailingLoopBaseAddress(bytes: Uint8Array): number | null {
  if (bytes.length < 3) return null;

  let i = 0;
  let lastOpIndex = -1;
  while (i < bytes.length) {
    const op = bytes[i];
    lastOpIndex = i;

    if (op >= 0xd0 && op <= 0xd7) {
      i += 3;
    } else if (op === 0xf8) {
      i += 2;
    } else {
      i += 1;
    }
  }

  if (lastOpIndex !== bytes.length - 3 || bytes[lastOpIndex] !== 0xd0) {
    return null;
  }

  const target = bytes[lastOpIndex + 1] | (bytes[lastOpIndex + 2] << 8);
  return (target & 0xff) === 0 ? target : null;
}

export interface OutOfBoundsLoopPointer {
  /** Byte offset of the $D0-$D7 opcode within the track. */
  readonly opcodeOffset: number;
  /** Loop opcode byte ($D0-$D7). */
  readonly opcode: number;
  /** Absolute 16-bit target address read from the bytecode. */
  readonly targetAddress: number;
}

/**
 * Scans an FF1 track byte stream and returns any `$D0-$D7` loop whose 16-bit target
 * falls outside `[baseAddress, baseAddress + bytes.length)`. Properly skips `$F8`'s
 * 1-byte envelope speed argument.
 */
export function findOutOfBoundsLoopPointers(
  bytes: Uint8Array,
  baseAddress: number,
): OutOfBoundsLoopPointer[] {
  if (bytes.length === 0) return [];

  const start = baseAddress & 0xffff;
  const endExclusive = start + bytes.length;
  const issues: OutOfBoundsLoopPointer[] = [];

  let i = 0;
  while (i < bytes.length) {
    const op = bytes[i];
    if (op >= 0xd0 && op <= 0xd7) {
      if (i + 2 < bytes.length) {
        const target = bytes[i + 1] | (bytes[i + 2] << 8);
        if (target < start || target >= endExclusive) {
          issues.push({ opcodeOffset: i, opcode: op, targetAddress: target });
        }
      }
      i += 3;
    } else if (op === 0xf8) {
      i += 2;
    } else {
      i += 1;
    }
  }

  return issues;
}

export interface TrackRangeOverlap {
  readonly first: { readonly id: string; readonly start: number; readonly endInclusive: number };
  readonly second: { readonly id: string; readonly start: number; readonly endInclusive: number };
}

/**
 * Checks a set of named track byte ranges `[base, base + length)` and returns every
 * overlapping pair (ignoring empty 0-byte tracks).
 */
export function findTrackAddressOverlaps(
  tracks: readonly { readonly id: string; readonly base: number; readonly length: number }[],
): TrackRangeOverlap[] {
  const nonEmpty = tracks.filter((t) => t.length > 0);
  const overlaps: TrackRangeOverlap[] = [];

  for (let i = 0; i < nonEmpty.length; i++) {
    const a = nonEmpty[i];
    const aStart = a.base & 0xffff;
    const aEnd = aStart + a.length;
    for (let j = i + 1; j < nonEmpty.length; j++) {
      const b = nonEmpty[j];
      const bStart = b.base & 0xffff;
      const bEnd = bStart + b.length;
      if (aStart < bEnd && bStart < aEnd) {
        overlaps.push({
          first: { id: a.id, start: aStart, endInclusive: Math.min(0xffff, aEnd - 1) },
          second: { id: b.id, start: bStart, endInclusive: Math.min(0xffff, bEnd - 1) },
        });
      }
    }
  }

  return overlaps;
}
