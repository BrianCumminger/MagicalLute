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
