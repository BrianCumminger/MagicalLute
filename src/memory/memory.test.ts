import { describe, expect, it } from 'vitest';
import {
  CHANNEL_SLOT_SIZE,
  FIXED_CHANNEL_BASE,
  HexParseError,
  VirtualMemory,
  formatHexAddress,
  formatHexByte,
  loadHexTracks,
  loadTracksIntoMemory,
  parseHexAddress,
  parseHexBytes,
  readSongTablePointers,
  rebaseTrackPointers,
  detectTrailingLoopBaseAddress,
  findOutOfBoundsLoopPointers,
  findTrackAddressOverlaps,
} from './index.ts';

describe('VirtualMemory', () => {
  it('writes and reads bytes and little-endian 16-bit words', () => {
    const mem = new VirtualMemory();
    mem.writeBytes(0x8000, [0xd0, 0x34, 0x82]);

    expect(mem.readByte(0x8000)).toBe(0xd0);
    expect(mem.readWord(0x8001)).toBe(0x8234);
    expect(mem.isLoaded(0x8000)).toBe(true);
    expect(mem.isLoaded(0x8002)).toBe(true);
    expect(mem.isLoaded(0x8003)).toBe(false);
  });

  it('wraps 16-bit addresses on read like a 6502', () => {
    const mem = new VirtualMemory();
    mem.writeByte(0xffff, 0xab);
    mem.writeByte(0x0000, 0xcd);

    expect(mem.readWord(0xffff)).toBe(0xcdab);
    expect(mem.readByte(0x10000)).toBe(0xcd);
  });

  it('throws on writes overflowing past $FFFF or invalid base addresses', () => {
    const mem = new VirtualMemory();
    expect(() => mem.writeBytes(0xffff, [0x01, 0x02])).toThrow(RangeError);
    expect(() => mem.writeBytes(-1, [0x01])).toThrow(RangeError);
    expect(() => mem.writeBytes(0x10000, [0x01])).toThrow(RangeError);
  });

  it('tracks loaded ranges and clears cleanly', () => {
    const mem = new VirtualMemory();
    const range = mem.writeBytes(0x8100, [0x01, 0x02, 0x03]);
    expect(range).toEqual({ start: 0x8100, end: 0x8102, length: 3 });
    expect(mem.getLoadedRanges()).toEqual([range]);

    mem.clear();
    expect(mem.readByte(0x8100)).toBe(0);
    expect(mem.isLoaded(0x8100)).toBe(false);
    expect(mem.getLoadedRanges()).toEqual([]);
  });
});

describe('hex parsing & formatting', () => {
  it('parses spaced, compact, prefixed, comma-separated, and commented hex', () => {
    const parsed = parseHexBytes(`
      ; tempo + octave + envelope
      $F9, 0xD8, E0 // inline comment
      F804 022242
      FF
    `);

    expect(Array.from(parsed)).toEqual([
      0xf9, 0xd8, 0xe0, 0xf8, 0x04, 0x02, 0x22, 0x42, 0xff,
    ]);
  });

  it('returns an empty Uint8Array for blank or comment-only input', () => {
    expect(parseHexBytes('   ; nothing here\n   ')).toEqual(new Uint8Array(0));
  });

  it('rejects odd-length tokens and non-hex characters', () => {
    expect(() => parseHexBytes('F9 A')).toThrow(HexParseError);
    expect(() => parseHexBytes('F9 ZZ')).toThrow(HexParseError);
    expect(() => parseHexBytes('$')).toThrow(HexParseError);
  });

  it('parses and formats 16-bit addresses and bytes', () => {
    expect(parseHexAddress('8000')).toBe(0x8000);
    expect(parseHexAddress('$81a0')).toBe(0x81a0);
    expect(parseHexAddress('0x00ff')).toBe(0x00ff);
    expect(() => parseHexAddress('10000')).toThrow(HexParseError);
    expect(() => parseHexAddress('')).toThrow(HexParseError);

    expect(formatHexByte(0x0a)).toBe('0A');
    expect(formatHexAddress(0x080f)).toBe('080F');
  });
});

describe('track pointer rebasing & fixed-slot loading', () => {
  it('rebases $D0-$D7 loop pointers while skipping $F8 parameter bytes', () => {
    // Source track authored at $8123:
    //   $F8 $D0  (envelope speed param happens to be $D0 — must NOT be treated as a loop!)
    //   $02      (note at +2 = $8125)
    //   $D1 $25 $81  (repeat loop back to $8125)
    //   $D0 $23 $81  (infinite loop back to $8123)
    const raw = Uint8Array.from([0xf8, 0xd0, 0x02, 0xd1, 0x25, 0x81, 0xd0, 0x23, 0x81]);
    const rebased = rebaseTrackPointers(raw, 0x8123, 0x9000);

    expect(Array.from(rebased)).toEqual([
      0xf8, 0xd0, // unchanged $F8 argument
      0x02,
      0xd1, 0x02, 0x90, // $8125 -> $9002
      0xd0, 0x00, 0x90, // $8123 -> $9000
    ]);
  });

  it('always loads tracks into fixed $8000 / $9000 / $A000 slots with rebased loop pointers', () => {
    const loaded = loadHexTracks({
      sq1BaseHex: '$8100',
      sq2BaseHex: '$8100',
      triBaseHex: '$8250',
      sq1Hex: 'F9 D8 02 D0 00 81',
      sq2Hex: 'F9 D8 42 D0 02 81',
      triHex: 'F9 D8 72 D1 52 82 FF',
    });

    expect(loaded.pointers).toEqual(FIXED_CHANNEL_BASE);
    expect(loaded.sourceBases).toEqual({ sq1: 0x8100, sq2: 0x8100, tri: 0x8250 });

    // sq1 loop target $8100 -> $8000
    expect(loaded.memory.readWord(0x8004)).toBe(0x8000);
    // sq2 loop target $8102 -> $9002 (no collision with sq1!)
    expect(loaded.memory.readWord(0x9004)).toBe(0x9002);
    // tri loop target $8252 -> $A002
    expect(loaded.memory.readWord(0xa004)).toBe(0xa002);
  });

  it('throws if a track exceeds its 4 KB fixed channel slot', () => {
    expect(() =>
      loadTracksIntoMemory({
        sq1: new Uint8Array(CHANNEL_SLOT_SIZE + 1),
        sq2: new Uint8Array(0),
        tri: new Uint8Array(0),
      }),
    ).toThrow(RangeError);
  });

  it('reads 8-byte song entries from an FF1 bank $0D score pointer table', () => {
    const mem = new VirtualMemory();
    mem.writeBytes(0x8000, [
      0xc0, 0x80, 0x20, 0x81, 0x80, 0x81, 0x00, 0x00,
      0x00, 0x82, 0x50, 0x82, 0x90, 0x82, 0x00, 0x00,
    ]);

    expect(readSongTablePointers(mem, 0)).toEqual({
      sq1: 0x80c0,
      sq2: 0x8120,
      tri: 0x8180,
    });
    expect(readSongTablePointers(mem, 1)).toEqual({
      sq1: 0x8200,
      sq2: 0x8250,
      tri: 0x8290,
    });
  });

  it('detects trailing $D0 loop base addresses when aligned to a multiple of $100', () => {
    expect(
      detectTrailingLoopBaseAddress(Uint8Array.from([0xfe, 0xd9, 0x02, 0xd0, 0x00, 0x84])),
    ).toBe(0x8400);
    expect(
      detectTrailingLoopBaseAddress(Uint8Array.from([0xfe, 0xd9, 0x02, 0xd0, 0x00, 0x00])),
    ).toBe(0x0000);
    // Not a multiple of $100 -> null
    expect(
      detectTrailingLoopBaseAddress(Uint8Array.from([0xfe, 0xd9, 0x02, 0xd0, 0x04, 0x84])),
    ).toBeNull();
    // Not a $D0 instruction (e.g. $F8 with param $D0 followed by two $00 notes) -> null
    expect(
      detectTrailingLoopBaseAddress(Uint8Array.from([0xf8, 0xd0, 0x00, 0x00])),
    ).toBeNull();
  });

  it('detects $D0-$D7 loop pointers targeting addresses outside [base, base + length)', () => {
    // 9-byte track at $8100..$8108:
    // $F8 $D0 (env speed arg $D0 must be skipped!), $05, $D1 $02 $81 (valid: $8102), $D0 $00 $80 (OOB: $8000)
    const track = Uint8Array.from([
      0xf8, 0xd0,
      0x05,
      0xd1, 0x02, 0x81,
      0xd0, 0x00, 0x80,
    ]);

    expect(findOutOfBoundsLoopPointers(track, 0x8100)).toEqual([
      { opcodeOffset: 6, opcode: 0xd0, targetAddress: 0x8000 },
    ]);

    const validTrack = Uint8Array.from([0xfe, 0xd9, 0x05, 0xd1, 0x02, 0x81, 0xd0, 0x00, 0x81]);
    expect(findOutOfBoundsLoopPointers(validTrack, 0x8100)).toEqual([]);
    expect(findOutOfBoundsLoopPointers(validTrack, 0x8600)).toHaveLength(2);
  });

  it('detects overlapping track address ranges while ignoring adjacent or empty tracks', () => {
    // Directly adjacent ($8100..$85FF and $8600..$8AFF) -> no overlap
    expect(
      findTrackAddressOverlaps([
        { id: 'sq1', base: 0x8100, length: 0x500 },
        { id: 'sq2', base: 0x8600, length: 0x500 },
        { id: 'tri', base: 0x8b00, length: 0 },
      ]),
    ).toEqual([]);

    // sq1 spills 1 byte into sq2 ($8100..$8600 overlaps $8600..$863F)
    const overlaps = findTrackAddressOverlaps([
      { id: 'sq1', base: 0x8100, length: 0x501 },
      { id: 'sq2', base: 0x8600, length: 0x40 },
      { id: 'tri', base: 0x8b00, length: 0x20 },
    ]);
    expect(overlaps).toEqual([
      {
        first: { id: 'sq1', start: 0x8100, endInclusive: 0x8600 },
        second: { id: 'sq2', start: 0x8600, endInclusive: 0x863f },
      },
    ]);
  });
});
