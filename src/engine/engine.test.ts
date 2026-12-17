import { describe, expect, it } from 'vitest';
import { loadHexTracks } from '../memory/index.ts';
import { Ff1MusicEngine, LUT_ENV_PATTERNS, LUT_NOTE_FREQS } from './index.ts';

describe('Ff1MusicEngine', () => {
  it('plays notes with accurate FF1 frequency, duty, envelope decay, and $FF stop', () => {
    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 E0 F8 08 08 FF',
      sq2Hex: '',
      triHex: '',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });

    const engine = new Ff1MusicEngine();
    engine.load(loaded.memory, loaded.pointers, loaded.active);

    const frame0 = engine.stepFrame();
    expect(frame0.stopped).toBe(false);
    expect(frame0.writes).toContainEqual({ addr: 0x4015, value: 0x07 });
    // Sq1 C4 timer = $01AB, 25% duty + vol $0F = $7F
    expect(frame0.writes).toContainEqual({ addr: 0x4000, value: 0x7f });
    expect(frame0.writes).toContainEqual({ addr: 0x4002, value: 0xab });
    expect(frame0.writes).toContainEqual({ addr: 0x4003, value: 0x01 });

    // Frame 1: frequency should NOT be rewritten (no phase reset crackle), envPos advances to 1 ($0F)
    const frame1 = engine.stepFrame();
    expect(frame1.writes.some((w) => w.addr === 0x4003)).toBe(false);
    expect(frame1.writes).toContainEqual({
      addr: 0x4000,
      value: 0x70 | LUT_ENV_PATTERNS[0][1],
    });

    // Frame 2: envPos = 2 -> $0E
    const frame2 = engine.stepFrame();
    expect(frame2.writes).toContainEqual({
      addr: 0x4000,
      value: 0x70 | LUT_ENV_PATTERNS[0][2],
    });

    // Step remaining 3 frames of the 6-frame note (frames 3, 4, 5 -> hits $FF on frame 5)
    engine.stepFrame();
    engine.stepFrame();
    const frame5 = engine.stepFrame();
    expect(frame5.stopped).toBe(false);

    // Next frame emits silence and marks song stopped
    const frame6 = engine.stepFrame();
    expect(frame6.stopped).toBe(true);
    expect(frame6.writes).toContainEqual({ addr: 0x4000, value: 0x70 });
    expect(frame6.writes).toContainEqual({ addr: 0x4004, value: 0x70 });
    expect(frame6.writes).toContainEqual({ addr: 0x4008, value: 0x80 });
  });

  it('sustains squares during rests ($C0-$CF) while silencing triangle', () => {
    // Tempo $FE: len index $0A = 2 frames
    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 E0 F8 08 0A CA FF',
      sq2Hex: '',
      triHex: 'FE D9 0A CA FF',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });

    const engine = new Ff1MusicEngine();
    engine.load(loaded.memory, loaded.pointers, loaded.active);

    const f0 = engine.stepFrame();
    expect(f0.writes).toContainEqual({ addr: 0x4008, value: 0x8f });
    expect(f0.writes).toContainEqual({ addr: 0x400a, value: 0xab });
    expect(f0.writes).toContainEqual({ addr: 0x400b, value: 0x01 });
    engine.stepFrame();

    // Frame 2 (start of rest):
    // - Triangle silences ($4008 = $80)
    // - Square 1 does NOT rewrite $4003 and does NOT reset envPos (bank_0D.asm skips @EnvStep
    //   on the score-fetch frame, so envPos is 1 on frame 2 and continues to 2 -> $0E on frame 3)
    const f2 = engine.stepFrame();
    expect(f2.writes).toContainEqual({ addr: 0x4008, value: 0x80 });
    expect(f2.writes.some((w) => w.addr === 0x4003)).toBe(false);
    expect(f2.channels.sq1.volume).toBe(LUT_ENV_PATTERNS[0][1]);
    expect(f2.channels.tri.volume).toBe(0);

    const f3 = engine.stepFrame();
    expect(f3.channels.sq1.volume).toBe(LUT_ENV_PATTERNS[0][2]);
  });

  it('executes finite loops ($D1-$D7) and infinite loops ($D0) after rebasing arbitrary source bases', () => {
    // Both authored against $8120; rebased to $8000 (sq1) and $9000 (sq2) with zero collision.
    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 0A D1 22 81 2A FF',
      sq2Hex: 'FE D9 4A D0 22 81',
      triHex: '',
      sq1BaseHex: '8120',
      sq2BaseHex: '8120',
      triBaseHex: 'A000',
    });

    const engine = new Ff1MusicEngine();
    engine.load(loaded.memory, loaded.pointers, loaded.active);

    const sq1Freqs: number[] = [];
    const sq2Freqs: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = engine.stepFrame();
      sq1Freqs.push(res.channels.sq1.freqTimer);
      sq2Freqs.push(res.channels.sq2.freqTimer);
    }

    const c4 = LUT_NOTE_FREQS[1][0];
    const d4 = LUT_NOTE_FREQS[1][2];
    const e4 = LUT_NOTE_FREQS[1][4];

    expect(sq1Freqs).toEqual([c4, c4, c4, c4, d4, d4]);
    expect(sq2Freqs).toEqual([e4, e4, e4, e4, e4, e4]);
  });

  it('produces identical APU output regardless of source base addresses over 600 frames', () => {
    const arbitraryBases = loadHexTracks({
      sq1BaseHex: '8100',
      sq2BaseHex: '8122',
      triBaseHex: '8135',
      sq1Hex:
        'FE E0 F8 05 D9 07 27 47 77 DA 07 27 47 77 D1 04 81 ' +
        'D8 97 B7 D9 07 47 97 B7 DA 07 47 D1 11 81 D0 04 81',
      sq2Hex: 'FE E8 F8 0A DA 43 75 45 23 03 43 25 05 D9 B3 93 D0 26 81',
      triHex: 'FE D9 04 C7 04 C7 D1 36 81 D8 94 C7 94 C7 D1 3E 81 D0 36 81',
    });

    const fixedBases = loadHexTracks({
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
      sq1Hex:
        'FE E0 F8 05 D9 07 27 47 77 DA 07 27 47 77 D1 04 80 ' +
        'D8 97 B7 D9 07 47 97 B7 DA 07 47 D1 11 80 D0 04 80',
      sq2Hex: 'FE E8 F8 0A DA 43 75 45 23 03 43 25 05 D9 B3 93 D0 04 90',
      triHex: 'FE D9 04 C7 04 C7 D1 01 A0 D8 94 C7 94 C7 D1 09 A0 D0 01 A0',
    });

    const engA = new Ff1MusicEngine();
    const engB = new Ff1MusicEngine();
    engA.load(arbitraryBases.memory, arbitraryBases.pointers, arbitraryBases.active);
    engB.load(fixedBases.memory, fixedBases.pointers, fixedBases.active);

    for (let f = 0; f < 600; f++) {
      const r1 = engA.stepFrame();
      const r2 = engB.stepFrame();
      expect(r1.stopped).toBe(false);
      expect(r1.error).toBeUndefined();
      expect(r1.writes).toEqual(r2.writes);
    }
  });

  it('seeks deterministically to an arbitrary frame and re-emits active note frequencies', () => {
    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 E7 F8 08 08 28 48 FF',
      sq2Hex: '',
      triHex: '',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });

    const engine = new Ff1MusicEngine();
    engine.load(loaded.memory, loaded.pointers, loaded.active);

    const seekSnap = engine.seekToFrame(8);
    expect(seekSnap.frame).toBe(8);
    expect(seekSnap.channels.sq1.freqTimer).toBe(LUT_NOTE_FREQS[1][2]);

    const next = engine.stepFrame();
    expect(next.frame).toBe(8);
    expect(next.writes).toContainEqual({ addr: 0x4015, value: 0x07 });
    expect(next.writes).toContainEqual({ addr: 0x4002, value: LUT_NOTE_FREQS[1][2] & 0xff });
    expect(next.writes).toContainEqual({ addr: 0x4003, value: (LUT_NOTE_FREQS[1][2] >> 8) & 0x07 });
  });

  it('guards against zero-time infinite loops in malformed hex without hanging', () => {
    const loaded = loadHexTracks({
      sq1Hex: 'D0 00 80',
      sq2Hex: '',
      triHex: '',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });

    const engine = new Ff1MusicEngine();
    engine.load(loaded.memory, loaded.pointers, loaded.active);

    const res = engine.stepFrame();
    expect(res.stopped).toBe(true);
    expect(res.error).toMatch(/infinite loop/i);
  });
});
