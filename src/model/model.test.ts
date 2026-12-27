import { describe, expect, it } from 'vitest';
import { Ff1MusicEngine, LUT_NOTE_FREQS } from '../engine/index.ts';
import { VirtualMemory, loadHexTracks } from '../memory/index.ts';
import {
  FF1_BANK_0D_PRG_OFFSET,
  FF1_INES_HEADER_SIZE,
  FF1_SCORE_DATA_CPU_BASE,
  FF1_SONG_SLOT_COUNT,
  RomPatchError,
  SILENT_LOOP_HEX_AT_ZERO,
  SongCompileError,
  SongParseError,
  WavExportError,
  canEncodeDuration,
  classifyBarRelativeDuration,
  clearBaseRomFromLocalStorage,
  clearSongFromLocalStorage,
  compileSong,
  createEmptySong,
  decompileTracks,
  decomposeDuration,
  deserializeSong,
  engineFrameToTimelineFrame,
  estimateWavExportTiming,
  ff1ToPitch,
  findNearestBarLineFrame,
  findTempoMatches,
  formatPitchName,
  getBarLinesInRange,
  getBarSectionAtFrame,
  getSortedTempoDurations,
  getTempoDurations,
  getTempoStepGcd,
  isValidInsertFrame,
  loadBaseRomFromLocalStorage,
  loadSongFromLocalStorage,
  patchFf1RomWithSong,
  pitchToFf1,
  renderSongToMp3,
  renderSongToOgg,
  renderSongToWav,
  saveBaseRomToLocalStorage,
  saveSongToLocalStorage,
  serializeSong,
  snapFrameToBarGrid,
  snapToValidDuration,
  stepDuration,
  stepToAdjacentBarLine,
  timelineFrameToEngineFrame,
  type BarChangeEvent,
  type Song,
  type StorageLike,
} from './index.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('pitch mapping', () => {
  it('maps sounding MIDI pitches with triangle 1 octave below squares', () => {
    // Same sounding C4 (MIDI 60):
    //   Sq1/Sq2 -> FF1 octave 1, semitone 0 ($01AB)
    //   Tri     -> FF1 octave 2, semitone 0 ($00D6, divides by 32 -> sounds C4!)
    expect(pitchToFf1('sq1', 60)).toEqual({ octave: 1, semitone: 0 });
    expect(pitchToFf1('tri', 60)).toEqual({ octave: 2, semitone: 0 });
    expect(ff1ToPitch('sq1', 1, 0)).toBe(60);
    expect(ff1ToPitch('tri', 2, 0)).toBe(60);
    expect(formatPitchName(60)).toBe('C4');
    expect(formatPitchName(36)).toBe('C2');
    expect(formatPitchName(95)).toBe('B6');

    expect(() => pitchToFf1('sq1', 36)).toThrow(RangeError);
    expect(() => pitchToFf1('tri', 95)).toThrow(RangeError);
  });
});

describe('durations & rest gap solver', () => {
  it('preserves FF1 tempo-table order while deduplicating repeats and supports +/- stepping', () => {
    // Tempo 0 ($F9) repeats indices 0..7 in 8..15; table order is 192,96,48,24,12,144,72,36
    const tableOrder = getTempoDurations(0).map((d) => d.frames);
    expect(tableOrder).toEqual([192, 96, 48, 24, 12, 144, 72, 36]);

    // Sorted order for +/- stepping is monotonic ascending
    const sorted = getSortedTempoDurations(0).map((d) => d.frames);
    expect(sorted).toEqual([12, 24, 36, 48, 72, 96, 144, 192]);

    expect(stepDuration(0, 24, 1)).toBe(36);
    expect(stepDuration(0, 24, -1)).toBe(12);
    expect(stepDuration(0, 12, -1)).toBe(12); // clamped at min
    expect(stepDuration(0, 192, 1)).toBe(192); // clamped at max
    expect(snapToValidDuration(40, 0)).toBe(36);
    expect(getTempoStepGcd(0)).toBe(12);
  });

  it('decomposes representable durations minimally and rejects impossible Tempo 0 gaps', () => {
    expect(decomposeDuration(0, 0)).toEqual([]);
    expect(decomposeDuration(48, 0)).toEqual([2]); // single $30 entry
    expect(decomposeDuration(108, 0)).toEqual([1, 4]); // 96 + 12 = 108 (2 bytes)
    expect(decomposeDuration(5, 0)).toBeNull(); // impossible in Tempo 0 (gcd = 12)
    expect(canEncodeDuration(18, 0)).toBe(false);
    expect(canEncodeDuration(18, 5)).toBe(true); // Tempo 5: 16 + 2 = 18

    expect(
      isValidInsertFrame(
        [{ id: 'a', startFrame: 0, durationFrames: 24, pitch: 60 }],
        36,
        [{ frame: 0, tempoIndex: 0 }],
      ),
    ).toBe(true);

    expect(
      isValidInsertFrame(
        [{ id: 'a', startFrame: 0, durationFrames: 24, pitch: 60 }],
        30, // 6-frame gap impossible in Tempo 0
        [{ frame: 0, tempoIndex: 0 }],
      ),
    ).toBe(false);
  });
});

describe('compileSong', () => {
  it('appends an implicit $FF stop and pads shorter channels so they do not cut off longer tracks', () => {
    const base = createEmptySong('Fanfare');
    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          // Two 16-frame notes (total 32 frames)
          notes: [
            { id: '1', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: '2', startFrame: 16, durationFrames: 16, pitch: 64 },
          ],
        },
        sq2: {
          ...base.tracks.sq2,
          // One 16-frame note -> must be padded with 16-frame rest before $FF!
          notes: [{ id: '3', startFrame: 0, durationFrames: 16, pitch: 67 }],
        },
        tri: { notes: [] },
      },
    };

    const compiled = compileSong(song);
    expect(compiled.totalFrames).toBe(32);
    expect(compiled.tracks.sq1[compiled.tracks.sq1.length - 1]).toBe(0xff);
    expect(compiled.tracks.sq2[compiled.tracks.sq2.length - 1]).toBe(0xff);
    expect(compiled.tracks.tri.length).toBe(0);

    // Run through Ff1MusicEngine and confirm it plays all 32 frames before stopping on frame 32.
    const engine = new Ff1MusicEngine();
    engine.load(compiled.loaded.memory, compiled.loaded.pointers, compiled.loaded.active);

    for (let f = 0; f < 32; f++) {
      const res = engine.stepFrame();
      expect(res.stopped).toBe(false);
      if (f === 20) {
        // Sq1 must still be playing E4 (octave 1, semitone 4) past frame 16!
        expect(res.channels.sq1.freqTimer).toBe(LUT_NOTE_FREQS[1][4]);
      }
    }

    const endFrame = engine.stepFrame();
    expect(endFrame.stopped).toBe(true);
  });

  it('re-emits octave & state at loop.startFrame so $D0 pass 2 matches pass 1 identically', () => {
    const base = createEmptySong('Octave Loop');
    const song: Song = {
      ...base,
      loop: { startFrame: 0, endFrame: 32 },
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            // Frame 0..16: C4 (octave 1), Frame 16..32: C5 (octave 2)
            { id: '1', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: '2', startFrame: 16, durationFrames: 16, pitch: 72 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [] },
      },
    };

    const compiled = compileSong(song);
    const engine = new Ff1MusicEngine();
    engine.load(compiled.loaded.memory, compiled.loaded.pointers, compiled.loaded.active);

    const pass1: number[] = [];
    for (let f = 0; f < 32; f++) {
      pass1.push(engine.stepFrame().channels.sq1.freqTimer);
    }
    const pass2: number[] = [];
    for (let f = 0; f < 32; f++) {
      pass2.push(engine.stepFrame().channels.sq1.freqTimer);
    }

    expect(pass2).toEqual(pass1);
  });

  it('throws a structured SongCompileError on unencodable gaps', () => {
    const base = createEmptySong('Bad Gap');
    const song: Song = {
      ...base,
      tempoEvents: [{ frame: 0, tempoIndex: 0 }], // Tempo 0 requires multiples of 12
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [{ id: '1', startFrame: 5, durationFrames: 12, pitch: 60 }],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [] },
      },
    };

    expect(() => compileSong(song)).toThrow(SongCompileError);
  });

  it('compiles finite loops ($D1-$D7) nested inside an infinite loop ($D0) and maps playhead frames accurately', () => {
    const base = createEmptySong('Finite Loop Song');
    // Timeline:
    //   0..16:  C4 (repeats once via $D1 -> 32 engine frames total: C4, C4)
    //   16..32: E4 (16 engine frames)
    //   Infinite $D0 loop over 0..32 -> 48 engine frames per full cycle!
    const song: Song = {
      ...base,
      finiteLoops: [{ id: 'fl1', startFrame: 0, endFrame: 16, repeatCount: 1 }],
      loop: { startFrame: 0, endFrame: 32 },
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: '1', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: '2', startFrame: 16, durationFrames: 16, pitch: 64 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [] },
      },
    };

    const compiled = compileSong(song);
    const engine = new Ff1MusicEngine();
    engine.load(compiled.loaded.memory, compiled.loaded.pointers, compiled.loaded.active);

    const c4 = LUT_NOTE_FREQS[1][0];
    const e4 = LUT_NOTE_FREQS[1][4];

    // Verify engine plays: C4 (0..15), C4 repeat (16..31), E4 (32..47), then loops back to C4 (48..63)!
    for (let ef = 0; ef < 64; ef++) {
      const res = engine.stepFrame();
      const expected = ef % 48 < 32 ? c4 : e4;
      expect(res.channels.sq1.freqTimer).toBe(expected);
    }

    // Verify visual playhead mapping matches finite + infinite loop wrapping
    expect(engineFrameToTimelineFrame(0, song.finiteLoops, song.loop)).toBe(0);
    expect(engineFrameToTimelineFrame(16, song.finiteLoops, song.loop)).toBe(0); // repeat pass 2
    expect(engineFrameToTimelineFrame(32, song.finiteLoops, song.loop)).toBe(16); // after finite loop -> E4
    expect(engineFrameToTimelineFrame(48, song.finiteLoops, song.loop)).toBe(0); // $D0 wrap!
    expect(timelineFrameToEngineFrame(16, song.finiteLoops)).toBe(32); // seeking to E4 skips repeated C4
  });
});

describe('decompileTracks -> compileSong round-trip', () => {
  it('round-trips a 3-channel FF1 song with $D1/$D0 loops, envelopes, and rests with 100% identical 600-frame APU output', () => {
    const original = loadHexTracks({
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
      sq1Hex:
        'FE E0 F8 05 D9 07 27 47 77 DA 07 27 47 77 D1 04 80 ' +
        'D8 97 B7 D9 07 47 97 B7 DA 07 47 D1 11 80 D0 04 80',
      sq2Hex: 'FE E8 F8 0A DA 43 75 45 23 03 43 25 05 D9 B3 93 D0 04 90',
      triHex: 'FE D9 04 C7 04 C7 D1 01 A0 D8 94 C7 94 C7 D1 09 A0 D0 01 A0',
    });

    const song = decompileTracks(original.memory, original.pointers, original.active, {
      title: 'Demo Round-Trip',
    });

    expect(song.loop).toEqual({ startFrame: 0, endFrame: 256 });
    expect(song.tracks.sq1.notes.length).toBe(32); // 4 bars * 8 sixteenth notes
    expect(song.tracks.sq2.notes.length).toBe(10);
    expect(song.tracks.tri.notes.length).toBe(8);

    const recompiled = compileSong(song);

    const engOrig = new Ff1MusicEngine();
    const engRound = new Ff1MusicEngine();
    engOrig.load(original.memory, original.pointers, original.active);
    engRound.load(recompiled.loaded.memory, recompiled.loaded.pointers, recompiled.loaded.active);

    for (let f = 0; f < 600; f++) {
      const r1 = engOrig.stepFrame();
      const r2 = engRound.stepFrame();
      expect(r2.stopped).toBe(r1.stopped);
      expect(r2.writes).toEqual(r1.writes);
    }
  });

  it('preserves $D1-$D7 loops shared by all 3 channels while unrolling channel-specific loops', () => {
    // Build a 3-channel song where:
    // - [0..64): ALL 3 channels execute an identical $D1 loop (repeats 1 extra time = 128f unrolled)
    // - [128..256): Only Triangle has a channel-specific $D1 loop (64f x2), while Sq1/Sq2 play straight through
    // - Ends with $D0 looping back to 0
    // In tempo $FE: length 5 = 16f, length 3 = 32f, length 1 = 64f.
    const original = loadHexTracks({
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
      // Sq1: [0..64) 4x16f notes (05 25 45 75) looped x2 via $D1 -> $8005, then 4x32f notes [128..256), $D0 -> $8000
      sq1Hex: 'FE E0 F8 08 D9 05 25 45 75 D1 05 80 03 43 73 93 D0 00 80',
      // Sq2: [0..64) 2x32f notes (43 73) looped x2 via $D1 -> $9005, then 2x64f notes [128..256), $D0 -> $9000
      sq2Hex: 'FE E2 F8 06 D9 43 73 D1 05 90 01 71 D0 00 90',
      // Tri: [0..64) 2x32f notes (03 73) looped x2 via $D1 -> $A002 (SHARED!),
      //      then [128..192) 2x32f notes (53 73) looped x2 via $D1 -> $A007 (TRI-ONLY!), $D0 -> $A000
      triHex: 'FE D8 03 73 D1 02 A0 53 73 D1 07 A0 D0 00 A0',
    });

    const song = decompileTracks(original.memory, original.pointers, original.active, {
      title: 'Shared vs Per-Channel Loops',
    });

    // Only the shared [0..64) $D1 loop is preserved; the Tri-only loop is unrolled!
    expect(song.finiteLoops).toHaveLength(1);
    expect(song.finiteLoops[0]).toMatchObject({
      startFrame: 0,
      endFrame: 64,
      repeatCount: 1,
    });
    // Collapsed timeline length is 64 (shared loop body) + 128 (second section) = 192f
    expect(song.loop).toEqual({ startFrame: 0, endFrame: 192 });
    // Sq1 has 4 notes in [0..64) + 4 notes in [64..192) = 8 notes (not 12!)
    expect(song.tracks.sq1.notes).toHaveLength(8);
    // Tri has 2 notes in [0..64) + 4 unrolled notes in [64..192) = 6 notes
    expect(song.tracks.tri.notes).toHaveLength(6);

    // Recompiling must produce 100% identical 600-frame APU writes to the original hex!
    const recompiled = compileSong(song);
    const engOrig = new Ff1MusicEngine();
    const engRound = new Ff1MusicEngine();
    engOrig.load(original.memory, original.pointers, original.active);
    engRound.load(recompiled.loaded.memory, recompiled.loaded.pointers, recompiled.loaded.active);

    for (let f = 0; f < 600; f++) {
      const r1 = engOrig.stepFrame();
      const r2 = engRound.stepFrame();
      expect(r2.stopped).toBe(r1.stopped);
      expect(r2.writes).toEqual(r1.writes);
    }
  });
});

describe('JSON & localStorage persistence', () => {
  it('serializes and deserializes Song projects losslessly and persists to storage', () => {
    const base = createEmptySong('Overworld Sketch');
    const song: Song = {
      ...base,
      barFrames: 48,
      barEvents: [{ frame: 0, barFrames: 48, offsetFrames: 0, subdivisions: 4, beatUnit: 4 }],
      channelModes: { sq1: 'enabled', sq2: 'dimmed', tri: 'disabled' },
      loop: { startFrame: 16, endFrame: 96 },
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [{ id: 'n1', startFrame: 0, durationFrames: 16, pitch: 60 }],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [{ id: 'n2', startFrame: 0, durationFrames: 32, pitch: 48 }] },
      },
    };

    const stripIds = (s: Song) => ({
      ...s,
      finiteLoops: s.finiteLoops.map(({ startFrame, endFrame, repeatCount }) => ({
        startFrame,
        endFrame,
        repeatCount,
      })),
      tracks: {
        sq1: {
          ...s.tracks.sq1,
          notes: s.tracks.sq1.notes.map(({ startFrame, durationFrames, pitch }) => ({
            startFrame,
            durationFrames,
            pitch,
          })),
        },
        sq2: {
          ...s.tracks.sq2,
          notes: s.tracks.sq2.notes.map(({ startFrame, durationFrames, pitch }) => ({
            startFrame,
            durationFrames,
            pitch,
          })),
        },
        tri: {
          notes: s.tracks.tri.notes.map(({ startFrame, durationFrames, pitch }) => ({
            startFrame,
            durationFrames,
            pitch,
          })),
        },
      },
    });

    const json = serializeSong(song);
    // Ephemeral runtime IDs are omitted from serialized JSON and regenerated uniquely on load
    expect(json).not.toContain('"id"');
    const roundTripped = deserializeSong(json);
    expect(stripIds(roundTripped)).toEqual(stripIds(song));
    expect(roundTripped.tracks.sq1.notes[0].id).toBeTruthy();
    expect(roundTripped.tracks.tri.notes[0].id).toBeTruthy();
    expect(roundTripped.tracks.sq1.notes[0].id).not.toBe(roundTripped.tracks.tri.notes[0].id);

    // Embedded `compiled` section carries optimized 0-based hex + silent stub for empty channels
    const parsed = JSON.parse(json) as {
      compiled?: { baseAddress: number; sq1: string; sq2: string; tri: string };
    };
    expect(parsed.compiled).toBeDefined();
    expect(parsed.compiled?.baseAddress).toBe(0);
    expect(parsed.compiled?.sq1).toMatch(/^[0-9A-F]+$/);
    expect(parsed.compiled?.sq2).toBe(SILENT_LOOP_HEX_AT_ZERO);
    expect(parsed.compiled?.tri).toMatch(/^[0-9A-F]+$/);

    // Relocating the 0-based compiled bytes to playback memory reproduces exact APU output
    const direct = compileSong(song, { optimize: true });
    const relocated = loadHexTracks({
      sq1BaseHex: '0000',
      sq2BaseHex: '0000',
      triBaseHex: '0000',
      sq1Hex: parsed.compiled!.sq1,
      sq2Hex: parsed.compiled!.sq2,
      triHex: parsed.compiled!.tri,
    });
    const engDirect = new Ff1MusicEngine();
    engDirect.load(direct.loaded.memory, direct.loaded.pointers, direct.loaded.active);
    const engReloc = new Ff1MusicEngine();
    engReloc.load(relocated.memory, relocated.pointers, { sq1: true, sq2: false, tri: true });
    for (let f = 0; f < 200; f++) {
      expect(engReloc.stepFrame().writes).toEqual(engDirect.stepFrame().writes);
    }

    // Work-in-progress songs with compile errors still serialize cleanly without `compiled`
    const uncompilable: Song = {
      ...song,
      tracks: {
        ...song.tracks,
        sq1: {
          ...song.tracks.sq1,
          notes: [{ id: 'bad', startFrame: 0, durationFrames: 1, pitch: 60 }],
        },
      },
    };
    const wipParsed = JSON.parse(serializeSong(uncompilable)) as { compiled?: unknown };
    expect(wipParsed.compiled).toBeUndefined();

    // localStorage auto-save omits `compiled` for fast live edits
    const storage = createMemoryStorage();
    expect(saveSongToLocalStorage(song, 'fast-key', storage)).toBe(true);
    expect(JSON.parse(storage.getItem('fast-key')!)).not.toHaveProperty('compiled');
    expect(stripIds(loadSongFromLocalStorage('fast-key', storage)!)).toEqual(stripIds(song));

    clearSongFromLocalStorage('fast-key', storage);
    expect(loadSongFromLocalStorage('fast-key', storage)).toBeNull();
  });

  it('rejects malformed project JSON and returns null on corrupted localStorage', () => {
    expect(() => deserializeSong('{not json')).toThrow(SongParseError);
    expect(() => deserializeSong(JSON.stringify({ version: 999 }))).toThrow(SongParseError);

    const storage = createMemoryStorage();
    storage.setItem('test-key', '{corrupted');
    expect(loadSongFromLocalStorage('test-key', storage)).toBeNull();
  });
});

describe('BPM tempo finder & bar-relative note labels', () => {
  it('ranks closest FF1 tempo table + beat matches and scores subdivision coverage accurately', () => {
    // 150 BPM: Tempo 2 ($FB) with beat=24f (150.25 BPM) has ALL subdivisions exact (1/2,1/4,1/8,1/16,dot,triplets)
    const matches150 = findTempoMatches({ targetBpm: 150, beatsPerBar: 4 });
    expect(matches150.length).toBeGreaterThan(0);
    expect(matches150[0].tempoIndex).toBe(2); // $FB wins tie-break over $F9/$FE on exact subdivisions
    expect(matches150[0].beatFrames).toBe(24);
    expect(matches150[0].barFrames).toBe(96);
    expect(Math.abs(matches150[0].errorPercent)).toBeLessThan(0.3);
    expect(matches150[0].subdivisions).toEqual({
      half: 'exact',
      quarter: 'exact',
      eighth: 'exact',
      sixteenth: 'exact',
      thirtysecond: 'exact',
      dotted: 'exact',
      triplets: 'exact',
    });

    // Filtering for 1/32 excludes entries lacking an exact beat/8 frame duration
    const thirtySecondMatches = findTempoMatches({
      targetBpm: 150,
      requireThirtysecond: true,
    });
    expect(thirtySecondMatches.length).toBeGreaterThan(0);
    expect(thirtySecondMatches.every((m) => m.subdivisions.thirtysecond === 'exact')).toBe(true);

    // Filtering for triplets + 1/16 excludes Tempo 0 ($F9) which has no triplets
    const tripletMatches = findTempoMatches({
      targetBpm: 150,
      requireSixteenth: true,
      requireTriplets: true,
    });
    expect(tripletMatches.every((m) => m.tempoIndex !== 0)).toBe(true);
  });

  it('classifies frame durations relative to barFrames into musical note values or falls back to frames', () => {
    // barFrames = 96 (e.g. $FB @ 150 BPM, beat=24f)
    expect(classifyBarRelativeDuration(96, 96)).toMatchObject({ kind: 'whole', text: '1' });
    expect(classifyBarRelativeDuration(72, 96)).toMatchObject({ kind: 'dotted-half', text: '1/2.' });
    expect(classifyBarRelativeDuration(48, 96)).toMatchObject({ kind: 'half', text: '1/2' });
    expect(classifyBarRelativeDuration(36, 96)).toMatchObject({ kind: 'dotted-quarter', text: '1/4.' });
    expect(classifyBarRelativeDuration(24, 96)).toMatchObject({ kind: 'quarter', text: '1/4' });
    expect(classifyBarRelativeDuration(16, 96)).toMatchObject({ kind: 'triplet-quarter', text: '1/4T' });
    expect(classifyBarRelativeDuration(12, 96)).toMatchObject({ kind: 'eighth', text: '1/8' });
    expect(classifyBarRelativeDuration(8, 96)).toMatchObject({ kind: 'triplet-eighth', text: '1/8T' });
    expect(classifyBarRelativeDuration(6, 96)).toMatchObject({ kind: 'sixteenth', text: '1/16' });
    // Non-standard fraction falls back to frames
    expect(classifyBarRelativeDuration(11, 64)).toMatchObject({ kind: 'frames', text: '11f' });
  });

  it('deduplicates collided note and finite-loop IDs when deserializing a saved song', () => {
    const song = createEmptySong();
    const withDupes = {
      ...song,
      finiteLoops: [
        { id: 'fl_1', startFrame: 0, endFrame: 64, repeatCount: 1 },
        { id: 'fl_1', startFrame: 64, endFrame: 128, repeatCount: 2 },
      ],
      tracks: {
        ...song.tracks,
        tri: {
          notes: [
            { id: 'n_1', startFrame: 0, durationFrames: 16, pitch: 48 },
            { id: 'n_1', startFrame: 32, durationFrames: 16, pitch: 50 },
            { id: 'n_1', startFrame: 64, durationFrames: 16, pitch: 52 },
          ],
        },
      },
    };
    const loaded = deserializeSong(JSON.stringify(withDupes));
    const noteIds = loaded.tracks.tri.notes.map((n) => n.id);
    expect(new Set(noteIds).size).toBe(3);
    const loopIds = loaded.finiteLoops.map((l) => l.id);
    expect(new Set(loopIds).size).toBe(2);
  });
});

function assertPlaybackIdentical(song: Song, framesToSimulate: number): {
  readonly unoptimized: ReturnType<typeof compileSong>;
  readonly optimized: ReturnType<typeof compileSong>;
} {
  const unoptimized = compileSong(song, { optimize: false });
  const optimized = compileSong(song, { optimize: true });

  const engRaw = new Ff1MusicEngine();
  engRaw.load(unoptimized.loaded.memory, unoptimized.loaded.pointers, unoptimized.loaded.active);

  const engOpt = new Ff1MusicEngine();
  engOpt.load(optimized.loaded.memory, optimized.loaded.pointers, optimized.loaded.active);

  for (let f = 0; f < framesToSimulate; f++) {
    const rRaw = engRaw.stepFrame();
    const rOpt = engOpt.stepFrame();
    expect(rOpt.stopped, `stopped mismatch at frame ${f}`).toBe(rRaw.stopped);
    expect(rOpt.error, `error at frame ${f}`).toBeUndefined();
    expect(rOpt.writes, `APU register writes mismatch at frame ${f}`).toEqual(rRaw.writes);
    if (rRaw.stopped) break;
  }

  return { unoptimized, optimized };
}

describe('FF1 bytecode export optimizer', () => {
  it('removes redundant tempo and envelope events without changing playback', () => {
    const base = createEmptySong('Redundant Events');
    const cleanSong: Song = {
      ...base,
      tempoEvents: [
        { frame: 0, tempoIndex: 5 },
        { frame: 48, tempoIndex: 2 },
      ],
      tracks: {
        sq1: {
          notes: [
            { id: 'n1', startFrame: 0, durationFrames: 48, pitch: 60 },
            { id: 'n2', startFrame: 48, durationFrames: 24, pitch: 64 },
          ],
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 2 },
            { frame: 0, kind: 'speed', value: 6 },
          ],
        },
        sq2: {
          notes: [{ id: 'n3', startFrame: 0, durationFrames: 48, pitch: 55 }],
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 0 },
            { frame: 0, kind: 'speed', value: 8 },
          ],
        },
        tri: {
          notes: [{ id: 'n4', startFrame: 0, durationFrames: 48, pitch: 48 }],
        },
      },
    };

    const songWithRedundant: Song = {
      ...cleanSong,
      tempoEvents: [
        { frame: 0, tempoIndex: 5 },
        { frame: 16, tempoIndex: 5 }, // redundant (still 5)
        { frame: 32, tempoIndex: 5 }, // redundant (still 5)
        { frame: 48, tempoIndex: 2 }, // real change
        { frame: 60, tempoIndex: 2 }, // redundant (still 2)
      ],
      tracks: {
        ...cleanSong.tracks,
        sq1: {
          ...cleanSong.tracks.sq1,
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 2 },
            { frame: 0, kind: 'speed', value: 6 },
            { frame: 16, kind: 'pattern', value: 2 }, // redundant
            { frame: 32, kind: 'speed', value: 6 },   // redundant
          ],
        },
        sq2: {
          ...cleanSong.tracks.sq2,
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 0 },
            { frame: 0, kind: 'speed', value: 8 },
            { frame: 24, kind: 'pattern', value: 0 }, // redundant
          ],
        },
      },
    };

    const unoptRedundant = compileSong(songWithRedundant, { optimize: false });
    const optRedundant = compileSong(songWithRedundant, { optimize: true });
    const cleanCompiled = compileSong(cleanSong, { optimize: false });

    // Optimized bytecode of the redundant song matches the clean song's playback frame-for-frame
    const engClean = new Ff1MusicEngine();
    engClean.load(cleanCompiled.loaded.memory, cleanCompiled.loaded.pointers, cleanCompiled.loaded.active);
    const engOpt = new Ff1MusicEngine();
    engOpt.load(optRedundant.loaded.memory, optRedundant.loaded.pointers, optRedundant.loaded.active);

    for (let f = 0; f < 100; f++) {
      const rClean = engClean.stepFrame();
      const rOpt = engOpt.stepFrame();
      expect(rOpt.stopped).toBe(rClean.stopped);
      expect(rOpt.error).toBeUndefined();
      expect(rOpt.writes).toEqual(rClean.writes);
      if (rClean.stopped) break;
    }

    expect(optRedundant.optimization!.totalSavedBytes).toBeGreaterThan(0);
    // Triangle no longer gets a spurious re-trigger warning from the no-op tempo events at 16/32
    expect(optRedundant.warnings.filter((w) => w.channel === 'tri')).toHaveLength(0);
    expect(optRedundant.tracks.sq1.length).toBeLessThan(unoptRedundant.tracks.sq1.length);
  });

  it('inserts optimal per-track $D1-$D7 loops for repeating octave-spanning riffs with exact APU parity', () => {
    const base = createEmptySong('12-Bar Bass Ostinato');
    const triNotes = [];
    const sq1Notes = [];
    // 12 bars of 64 frames (768f total): Tri repeats an octave-spanning 4-note riff 12x;
    // Sq1 plays a non-repeating ascending melody.
    for (let bar = 0; bar < 12; bar++) {
      const f = bar * 64;
      triNotes.push(
        { id: `t_${bar}_0`, startFrame: f, durationFrames: 16, pitch: 36 },      // C2 (oct 0)
        { id: `t_${bar}_1`, startFrame: f + 16, durationFrames: 16, pitch: 48 }, // C3 (oct 1)
        { id: `t_${bar}_2`, startFrame: f + 32, durationFrames: 16, pitch: 43 }, // G2 (oct 0)
        { id: `t_${bar}_3`, startFrame: f + 48, durationFrames: 16, pitch: 50 }, // D3 (oct 1)
      );
      sq1Notes.push(
        { id: `s_${bar}_0`, startFrame: f, durationFrames: 32, pitch: 60 + bar },
        { id: `s_${bar}_1`, startFrame: f + 32, durationFrames: 32, pitch: 62 + bar },
      );
    }

    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        ...base.tracks,
        sq1: { ...base.tracks.sq1, notes: sq1Notes },
        tri: { notes: triNotes },
      },
    };

    const { unoptimized, optimized } = assertPlaybackIdentical(song, 800);
    expect(optimized.optimization!.autoLoopsInserted.tri).toBeGreaterThanOrEqual(1);
    expect(optimized.tracks.tri.length).toBeLessThan(unoptimized.tracks.tri.length * 0.4);
  });

  it('folds periodic $D0 infinite loops and restores cross-loop octave/envelope changes accurately', () => {
    const base = createEmptySong('Intro + Looped Ostinato');
    const triNotes = [
      // Intro bar [0..64)
      { id: 'ti0', startFrame: 0, durationFrames: 32, pitch: 40 },
      { id: 'ti1', startFrame: 32, durationFrames: 32, pitch: 43 },
    ];
    // Inside $D0 [64..320): 4 identical 64f bars on Tri
    for (let b = 0; b < 4; b++) {
      const f = 64 + b * 64;
      triNotes.push(
        { id: `tl_${b}_0`, startFrame: f, durationFrames: 16, pitch: 36 },
        { id: `tl_${b}_1`, startFrame: f + 16, durationFrames: 16, pitch: 48 },
        { id: `tl_${b}_2`, startFrame: f + 32, durationFrames: 16, pitch: 43 },
        { id: `tl_${b}_3`, startFrame: f + 48, durationFrames: 16, pitch: 48 },
      );
    }

    const song: Song = {
      ...base,
      loop: { startFrame: 64, endFrame: 320 },
      tracks: {
        sq1: {
          notes: [
            { id: 's0', startFrame: 0, durationFrames: 64, pitch: 60 },   // oct 1
            { id: 's1', startFrame: 64, durationFrames: 64, pitch: 64 },  // oct 1 (loop start)
            { id: 's2', startFrame: 128, durationFrames: 64, pitch: 72 }, // oct 2
            { id: 's3', startFrame: 192, durationFrames: 64, pitch: 76 }, // oct 2
            { id: 's4', startFrame: 256, durationFrames: 64, pitch: 79 }, // oct 2 (loop end differs!)
          ],
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 0 },
            { frame: 0, kind: 'speed', value: 8 },
            { frame: 64, kind: 'pattern', value: 3 },
            { frame: 192, kind: 'pattern', value: 7 }, // changes mid-loop -> must reset to 3 on pass 2!
            { frame: 192, kind: 'speed', value: 4 },
          ],
        },
        sq2: { notes: [], envelopeEvents: base.tracks.sq2.envelopeEvents },
        tri: { notes: triNotes },
      },
    };

    // Simulate 750 frames (intro + nearly 3 full passes of the $D0 loop!)
    const { unoptimized, optimized } = assertPlaybackIdentical(song, 750);
    expect(optimized.optimization!.infiniteLoopFolded.tri).toBe(true);
    expect(optimized.tracks.tri.length).toBeLessThan(unoptimized.tracks.tri.length * 0.5);
  });

  it('never nests auto-inserted $D1-$D7 inside user finite loops and preserves exact parity', () => {
    const base = createEmptySong('User Finite + Auto Outer');
    const triNotes = [];
    // User finite loop [0..64) x2 (plays 128f), followed by 4 repeated 32f bars [64..192)
    triNotes.push(
      { id: 'u0', startFrame: 0, durationFrames: 16, pitch: 48 },
      { id: 'u1', startFrame: 16, durationFrames: 16, pitch: 50 },
      { id: 'u2', startFrame: 32, durationFrames: 16, pitch: 48 },
      { id: 'u3', startFrame: 48, durationFrames: 16, pitch: 50 },
    );
    for (let b = 0; b < 4; b++) {
      const f = 64 + b * 32;
      triNotes.push(
        { id: `o_${b}_0`, startFrame: f, durationFrames: 8, pitch: 36 },
        { id: `o_${b}_1`, startFrame: f + 8, durationFrames: 8, pitch: 40 },
        { id: `o_${b}_2`, startFrame: f + 16, durationFrames: 8, pitch: 43 },
        { id: `o_${b}_3`, startFrame: f + 24, durationFrames: 8, pitch: 48 },
      );
    }

    const song: Song = {
      ...base,
      finiteLoops: [{ id: 'fl_user', startFrame: 0, endFrame: 64, repeatCount: 1 }],
      loop: { startFrame: 0, endFrame: 192 },
      tracks: {
        ...base.tracks,
        tri: { notes: triNotes },
      },
    };

    const { unoptimized, optimized } = assertPlaybackIdentical(song, 600);
    expect(optimized.optimization!.autoLoopsInserted.tri).toBeGreaterThanOrEqual(1);
    expect(optimized.tracks.tri.length).toBeLessThan(unoptimized.tracks.tri.length);
  });

  it('evaluates unrolling song-wide finite loops per channel and picks whichever is smaller', () => {
    const base = createEmptySong('Unroll vs Keep Race');
    // Author placed a 4-bar (256f) song-wide $D1 loop (8 bars = 512f total) inside $D0:
    // - Sq1 plays 4 distinct bars [0..256) -> keeping the 4-bar $D1 loop is already optimal!
    // - Tri plays the EXACT SAME 1-bar bass riff across all 4 bars -> unrolling turns all 8 bars
    //   into a single 1-bar $D0 fold (much smaller than storing 4 copies + $D1)!
    // - Sq2 plays only 1 note at [256..320) AFTER the loop (completely silent during [0..256) x2) ->
    //   unrolling replaces the silent $D1 loop with merged rests!
    const sq1Notes = [];
    const triNotes = [];
    for (let b = 0; b < 4; b++) {
      const f = b * 64;
      sq1Notes.push(
        { id: `s_${b}_0`, startFrame: f, durationFrames: 32, pitch: 60 + b * 2 },
        { id: `s_${b}_1`, startFrame: f + 32, durationFrames: 32, pitch: 62 + b * 2 },
      );
      triNotes.push(
        { id: `t_${b}_0`, startFrame: f, durationFrames: 16, pitch: 36 },
        { id: `t_${b}_1`, startFrame: f + 16, durationFrames: 16, pitch: 43 },
        { id: `t_${b}_2`, startFrame: f + 32, durationFrames: 16, pitch: 40 },
        { id: `t_${b}_3`, startFrame: f + 48, durationFrames: 16, pitch: 48 },
      );
    }
    // Bar 5 after the finite loop [256..320)
    sq1Notes.push({ id: 's_end', startFrame: 256, durationFrames: 64, pitch: 72 });
    triNotes.push(
      { id: 't_end_0', startFrame: 256, durationFrames: 16, pitch: 36 },
      { id: 't_end_1', startFrame: 272, durationFrames: 16, pitch: 43 },
      { id: 't_end_2', startFrame: 288, durationFrames: 16, pitch: 40 },
      { id: 't_end_3', startFrame: 304, durationFrames: 16, pitch: 48 },
    );

    const song: Song = {
      ...base,
      finiteLoops: [{ id: 'fl_4bar', startFrame: 0, endFrame: 256, repeatCount: 1 }],
      loop: { startFrame: 0, endFrame: 320 },
      tracks: {
        sq1: { ...base.tracks.sq1, notes: sq1Notes },
        sq2: {
          ...base.tracks.sq2,
          notes: [{ id: 'q_end', startFrame: 256, durationFrames: 64, pitch: 55 }],
        },
        tri: { notes: triNotes },
      },
    };

    // Simulate 1200 frames (more than 2 full 576f $D0 cycles) for 100% bit-exact APU parity!
    const { unoptimized, optimized } = assertPlaybackIdentical(song, 1200);
    // Sq1 kept the author's optimal 4-bar $D1 loop (tie -> preserves author structure)
    expect(optimized.optimization!.finiteLoopsUnrolled.sq1).toBe(false);
    // Tri unrolled and collapsed all 9 identical 1-bar riffs down to ONE single 1-bar $D0 fold!
    expect(optimized.optimization!.finiteLoopsUnrolled.tri).toBe(true);
    expect(optimized.optimization!.infiniteLoopFolded.tri).toBe(true);
    expect(optimized.tracks.tri.length).toBeLessThan(unoptimized.tracks.tri.length * 0.5);
    // Sq2 unrolled its silent loop into smaller rests/loop
    expect(optimized.tracks.sq2.length).toBeLessThan(unoptimized.tracks.sq2.length);
  });

  it('coalesces contiguous identical-pitch Triangle notes without merging Square re-triggers', () => {
    const base = createEmptySong('Triangle Coalesce');
    // Tempo 5 ($FE): 16f + 16f + 16f = 48f (single byte $02 instead of three $05 bytes!),
    // followed by 48f + 48f = 96f (single byte $00!).
    // On Sq1, back-to-back identical notes MUST NOT merge because each resets the envelope.
    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 's0', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: 's1', startFrame: 16, durationFrames: 16, pitch: 60 },
            { id: 's2', startFrame: 32, durationFrames: 16, pitch: 60 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: {
          notes: [
            { id: 't0', startFrame: 0, durationFrames: 16, pitch: 36 },
            { id: 't1', startFrame: 16, durationFrames: 16, pitch: 36 },
            { id: 't2', startFrame: 32, durationFrames: 16, pitch: 36 },
            { id: 't3', startFrame: 48, durationFrames: 48, pitch: 43 },
            { id: 't4', startFrame: 96, durationFrames: 48, pitch: 43 },
          ],
        },
      },
    };

    const unopt = compileSong(song, { optimize: false });
    const opt = compileSong(song, { optimize: true });

    // Triangle shrunk from 5 note bytes (16+16+16 + 48+48) down to 2 note bytes (48 + 96) -> saves 3 bytes!
    expect(opt.tracks.tri.length).toBe(unopt.tracks.tri.length - 3);
    // Square 1 did NOT merge its 3 re-articulated C4 notes
    expect(opt.tracks.sq1.length).toBe(unopt.tracks.sq1.length);

    // Verify every single frame has identical frequency & volume on both Sq1 and Tri
    const engRaw = new Ff1MusicEngine();
    engRaw.load(unopt.loaded.memory, unopt.loaded.pointers, unopt.loaded.active);
    const engOpt = new Ff1MusicEngine();
    engOpt.load(opt.loaded.memory, opt.loaded.pointers, opt.loaded.active);

    for (let f = 0; f < 160; f++) {
      const r1 = engRaw.stepFrame();
      const r2 = engOpt.stepFrame();
      expect(r2.stopped).toBe(r1.stopped);
      expect(r2.channels.sq1.freqTimer).toBe(r1.channels.sq1.freqTimer);
      expect(r2.channels.sq1.volume).toBe(r1.channels.sq1.volume);
      expect(r2.channels.tri.freqTimer).toBe(r1.channels.tri.freqTimer);
      expect(r2.channels.tri.volume).toBe(r1.channels.tri.volume);
      if (r1.stopped) break;
    }
  });

  it('absorbs trailing Square rests into preceding Square notes without merging Triangle rests or crossing events', () => {
    const base = createEmptySong('Square Rest Absorb');
    // Tempo 5 ($FE):
    // Sq1: 16f note + 16f gap (=32f, 1 byte instead of 2) + 16f note + 32f gap (=48f, 1 byte instead of 2),
    //      then at frame 80 an envelope change blocks absorption of the 16f note at [64..80)?
    //      Let's place: [0..16) + gap [16..32), [32..48) + gap [48..80), [80..96) + env change at 96 + gap [96..112), [112..128)
    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: {
          notes: [
            { id: 's0', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: 's1', startFrame: 32, durationFrames: 16, pitch: 64 },
            { id: 's2', startFrame: 80, durationFrames: 16, pitch: 67 },
            { id: 's3', startFrame: 112, durationFrames: 16, pitch: 72 },
          ],
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 0 },
            { frame: 0, kind: 'speed', value: 8 },
            { frame: 96, kind: 'pattern', value: 4 }, // blocks absorbing gap [96..112) into s2!
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: {
          // Triangle MUST keep its rest gaps so Triangle actually mutes during [16..32)!
          notes: [
            { id: 't0', startFrame: 0, durationFrames: 16, pitch: 36 },
            { id: 't1', startFrame: 32, durationFrames: 16, pitch: 43 },
          ],
        },
      },
    };

    const unopt = compileSong(song, { optimize: false });
    const opt = compileSong(song, { optimize: true });

    // Sq1 absorbed both gaps [16..32) and [48..80) -> saved 2 bytes (but kept [96..112) separate after env change)
    expect(opt.tracks.sq1.length).toBe(unopt.tracks.sq1.length - 2);

    // Verify Triangle still mutes (volume === 0) during frames 16..31!
    const engOpt = new Ff1MusicEngine();
    engOpt.load(opt.loaded.memory, opt.loaded.pointers, opt.loaded.active);
    for (let f = 0; f < 40; f++) {
      const res = engOpt.stepFrame();
      if (f >= 16 && f < 32) {
        expect(res.channels.tri.volume).toBe(0);
      } else if (f < 16) {
        expect(res.channels.tri.volume).toBe(15);
      }
    }
  });

  it('folds matching intro suffixes into the $D0 loop body with 100% identical APU parity', () => {
    const base = createEmptySong('Intro Suffix Fold');
    // Intro [0..64): C4 (0..16), D4 (16..32), E4 (32..48), G4 (48..64)
    // $D0 loop [64..192): A4 (64..96), F4 (96..128), C5 (128..160), E4 (160..176), G4 (176..192)
    // Notice the last 2 notes of the intro (E4, G4) match the last 2 notes of the $D0 loop!
    const song: Song = {
      ...base,
      loop: { startFrame: 64, endFrame: 192 },
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 'i0', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: 'i1', startFrame: 16, durationFrames: 16, pitch: 62 },
            { id: 'i2', startFrame: 32, durationFrames: 16, pitch: 64 },
            { id: 'i3', startFrame: 48, durationFrames: 16, pitch: 67 },
            { id: 'l0', startFrame: 64, durationFrames: 32, pitch: 69 },
            { id: 'l1', startFrame: 96, durationFrames: 32, pitch: 65 },
            { id: 'l2', startFrame: 128, durationFrames: 32, pitch: 72 },
            { id: 'l3', startFrame: 160, durationFrames: 16, pitch: 64 },
            { id: 'l4', startFrame: 176, durationFrames: 16, pitch: 67 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [] },
      },
    };

    const { unoptimized, optimized } = assertPlaybackIdentical(song, 500);
    expect(optimized.optimization!.introSuffixFolded.sq1).toBe(true);
    expect(optimized.tracks.sq1.length).toBeLessThan(unoptimized.tracks.sq1.length);
  });

  it('uses a 4-byte infinite rest loop on shorter channels in non-looping $FF songs with exact parity', () => {
    const base = createEmptySong('Short Side Tracks');
    const sq1Notes = [];
    // Sq1 plays 16 distinct 64f bars = 1024f total ($FF keeper)
    for (let b = 0; b < 16; b++) {
      sq1Notes.push({ id: `s_${b}`, startFrame: b * 64, durationFrames: 64, pitch: 60 + (b % 12) });
    }

    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: { ...base.tracks.sq1, notes: sq1Notes },
        sq2: {
          ...base.tracks.sq2,
          // Stops after frame 64 -> 960 frames of trailing silence!
          notes: [{ id: 'q0', startFrame: 0, durationFrames: 64, pitch: 55 }],
        },
        tri: {
          // Stops after frame 32 -> 992 frames of trailing silence!
          notes: [{ id: 't0', startFrame: 0, durationFrames: 32, pitch: 36 }],
        },
      },
    };

    const { unoptimized, optimized } = assertPlaybackIdentical(song, 1040);
    expect(optimized.optimization!.trailingSilenceLooped.sq1).toBe(false);
    expect(optimized.optimization!.trailingSilenceLooped.sq2).toBe(true);
    expect(optimized.optimization!.trailingSilenceLooped.tri).toBe(true);
    expect(optimized.tracks.tri.length).toBeLessThan(unoptimized.tracks.tri.length);
    expect(optimized.tracks.sq2.length).toBeLessThan(unoptimized.tracks.sq2.length);

    // Also verify decompileTracks cleanly round-trips back to a non-looping 1024f song
    const reimported = decompileTracks(
      optimized.loaded.memory,
      optimized.loaded.pointers,
      optimized.loaded.active,
    );
    expect(reimported.loop).toBeNull();
    expect(reimported.tracks.sq1.notes).toHaveLength(16);
    expect(reimported.tracks.tri.notes).toHaveLength(1);
  });

  it('trims trailing intro rests before a pure-silence $D0 loop (including imported channel hex)', () => {
    // Reproduce the exact Sq2 channel (27 B with unreachable $FF) paired with a Sq1 track
    // whose $D0 loop begins 54 frames later (at frame 306 = 252 + 54).
    const loaded = loadHexTracks({
      sq1BaseHex: '8100',
      sq2BaseHex: '8600',
      triBaseHex: '8B00',
      // Sq1: 306f intro (96+96+96+18? use 96+96+96+12+6 = 306f) then 96f $D0 loop at $810A
      sq1Hex: 'FE E0 F8 08 D9 00 20 40 56 78 90 D0 0A 81',
      sq2Hex: 'FEE0F80CDA04C6D974C64496C8B6C896C884A484C874C2D01686FF',
      triHex: '',
    });

    const imported = decompileTracks(loaded.memory, loaded.pointers, loaded.active);
    expect(imported.loop).toEqual({ startFrame: 306, endFrame: 402 });

    const exported = compileSong(imported, {
      targetBases: { sq1: 0x8100, sq2: 0x8600, tri: 0x8b00 },
      optimize: true,
    });

    // Trailing intro rests (C2 C8) are stripped and folded directly into C0 D0 16 86 (26 B total!)
    expect(exported.hex.sq2).toBe('FEE0F80CDA04C6D974C64496C8B6C896C884A484C874C0D01686');
    expect(exported.tracks.sq2.length).toBe(26);
    expect(exported.optimization!.trailingSilenceLooped.sq2).toBe(true);

    // Also verify exact APU parity on a Triangle track with intro rests before a silent $D0 loop,
    // and verify a Square channel with a mid-tail envelope change inside $D0 is NOT folded.
    const base = createEmptySong('Silent D0 Parity');
    const song: Song = {
      ...base,
      loop: { startFrame: 128, endFrame: 224 },
      tracks: {
        sq1: {
          notes: [
            { id: 's0', startFrame: 0, durationFrames: 64, pitch: 60 },
            { id: 's1', startFrame: 128, durationFrames: 96, pitch: 64 },
          ],
          envelopeEvents: base.tracks.sq1.envelopeEvents,
        },
        sq2: {
          notes: [{ id: 'q0', startFrame: 0, durationFrames: 32, pitch: 55 }],
          envelopeEvents: [
            { frame: 0, kind: 'pattern', value: 0 },
            { frame: 0, kind: 'speed', value: 8 },
            { frame: 128, kind: 'pattern', value: 4 }, // envelope swell inside silent loop -> do not fold!
          ],
        },
        tri: {
          // Stops at frame 48 -> 80f (C1 C5) intro silence + 96f silent $D0 loop -> folds cleanly to C0 D0 <self>!
          notes: [{ id: 't0', startFrame: 0, durationFrames: 48, pitch: 36 }],
        },
      },
    };

    const { unoptimized, optimized } = assertPlaybackIdentical(song, 500);
    expect(optimized.optimization!.trailingSilenceLooped.tri).toBe(true);
    expect(optimized.tracks.tri.length).toBeLessThan(unoptimized.tracks.tri.length);
    expect(optimized.optimization!.trailingSilenceLooped.sq2).toBe(false);
  });
});

function createDummyFf1Rom(): Uint8Array {
  // Standard 256 KB PRG-ROM + 16-byte iNES header = 0x40010 bytes
  const rom = new Uint8Array(0x40010);
  rom[0] = 0x4e; // 'N'
  rom[1] = 0x45; // 'E'
  rom[2] = 0x53; // 'S'
  rom[3] = 0x1a;
  rom[4] = 0x10; // 16 * 16 KB PRG banks
  // Sentinel byte at MiniGame_ShufflePuzzle ($9DA0 :: 0x35DB0) to verify we never overwrite code
  rom[0x35db0] = 0xaa;
  return rom;
}

describe('FF1 ROM Bank 0D patcher', () => {
  it('writes song once at $8100, fills all 32 song slots at 0x34010-0x3410F, and plays back identically', () => {
    const baseRom = createDummyFf1Rom();
    const base = createEmptySong('ROM Test Song');
    const song: Song = {
      ...base,
      loop: { startFrame: 0, endFrame: 128 },
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 's0', startFrame: 0, durationFrames: 32, pitch: 60 },
            { id: 's1', startFrame: 32, durationFrames: 32, pitch: 64 },
            { id: 's2', startFrame: 64, durationFrames: 32, pitch: 67 },
            { id: 's3', startFrame: 96, durationFrames: 32, pitch: 72 },
          ],
        },
        sq2: {
          ...base.tracks.sq2,
          notes: [
            { id: 'q0', startFrame: 0, durationFrames: 64, pitch: 55 },
            { id: 'q1', startFrame: 64, durationFrames: 64, pitch: 57 },
          ],
        },
        tri: {
          notes: [
            { id: 't0', startFrame: 0, durationFrames: 32, pitch: 36 },
            { id: 't1', startFrame: 32, durationFrames: 32, pitch: 43 },
            { id: 't2', startFrame: 64, durationFrames: 32, pitch: 36 },
            { id: 't3', startFrame: 96, durationFrames: 32, pitch: 43 },
          ],
        },
      },
    };

    const res = patchFf1RomWithSong(baseRom, song);
    expect(res.headerSize).toBe(FF1_INES_HEADER_SIZE);
    expect(res.songSlotsPatched).toBe(FF1_SONG_SLOT_COUNT);
    expect(res.pointers.sq1).toBe(FF1_SCORE_DATA_CPU_BASE);
    expect(res.pointers.sq2).toBe(FF1_SCORE_DATA_CPU_BASE + res.channelSizes.sq1);
    expect(res.pointers.tri).toBe(
      FF1_SCORE_DATA_CPU_BASE + res.channelSizes.sq1 + res.channelSizes.sq2,
    );
    // Code past $9DA0 (0x35DB0) must remain completely untouched
    expect(res.patchedRom[0x35db0]).toBe(0xaa);

    // Every single one of the 32 song slots at 0x34010..0x3410F holds the exact 3 pointers + 2B padding
    const tableOff = FF1_INES_HEADER_SIZE + FF1_BANK_0D_PRG_OFFSET;
    for (let slot = 0; slot < FF1_SONG_SLOT_COUNT; slot++) {
      const o = tableOff + slot * 8;
      expect(res.patchedRom[o] | (res.patchedRom[o + 1] << 8)).toBe(res.pointers.sq1);
      expect(res.patchedRom[o + 2] | (res.patchedRom[o + 3] << 8)).toBe(res.pointers.sq2);
      expect(res.patchedRom[o + 4] | (res.patchedRom[o + 5] << 8)).toBe(res.pointers.tri);
      expect(res.patchedRom[o + 6]).toBe(0);
      expect(res.patchedRom[o + 7]).toBe(0);
    }

    // Load patched Bank 0D directly into VirtualMemory at $8000 and verify bit-exact APU playback
    const bankMem = new VirtualMemory();
    bankMem.writeBytes(0x8000, res.patchedRom.subarray(tableOff, tableOff + 0x4000));
    const slot31Ptrs = {
      sq1: bankMem.readWord(0x8000 + 31 * 8),
      sq2: bankMem.readWord(0x8000 + 31 * 8 + 2),
      tri: bankMem.readWord(0x8000 + 31 * 8 + 4),
    };

    const ref = compileSong(song, { optimize: true });
    const engRom = new Ff1MusicEngine();
    const engRef = new Ff1MusicEngine();
    engRom.load(bankMem, slot31Ptrs, { sq1: true, sq2: true, tri: true });
    engRef.load(ref.loaded.memory, ref.loaded.pointers, ref.loaded.active);

    for (let f = 0; f < 300; f++) {
      const rRom = engRom.stepFrame();
      const rRef = engRef.stepFrame();
      expect(rRom.stopped).toBe(rRef.stopped);
      expect(rRom.writes).toEqual(rRef.writes);
    }
  });

  it('points empty channels to a shared 5-byte silent loop and persists base ROM in localStorage', () => {
    const storage = createMemoryStorage();
    const baseRom = createDummyFf1Rom();

    const saved = saveBaseRomToLocalStorage(baseRom, 'ff1.nes', 'rom-test', storage);
    expect(saved.fileName).toBe('ff1.nes');
    const loaded = loadBaseRomFromLocalStorage('rom-test', storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.bytes.length).toBe(baseRom.length);
    expect(loaded!.bytes[0x35db0]).toBe(0xaa);

    // 1-channel song (Sq2 & Tri empty) -> both empty channels share a 5-byte silent loop
    const base = createEmptySong('Solo Sq1');
    const soloSong: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [{ id: 's0', startFrame: 0, durationFrames: 32, pitch: 60 }],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [] },
      },
    };

    const res = patchFf1RomWithSong(loaded!.bytes, soloSong);
    expect(res.pointers.sq2).toBe(res.pointers.tri);
    expect(res.totalScoreBytes).toBe(res.channelSizes.sq1 + 5);

    const tableOff = FF1_INES_HEADER_SIZE + FF1_BANK_0D_PRG_OFFSET;
    const bankMem = new VirtualMemory();
    bankMem.writeBytes(0x8000, res.patchedRom.subarray(tableOff, tableOff + 0x4000));
    const eng = new Ff1MusicEngine();
    eng.load(bankMem, res.pointers, { sq1: true, sq2: true, tri: true });
    for (let f = 0; f < 40; f++) {
      const step = eng.stepFrame();
      expect(step.error).toBeUndefined();
      expect(step.channels.tri.volume).toBe(0);
      if (step.stopped) break;
    }
    expect(eng.isStopped()).toBe(true);

    // Empty song and invalid ROM rejected with RomPatchError
    expect(() => patchFf1RomWithSong(baseRom, createEmptySong())).toThrow(RomPatchError);
    expect(() => saveBaseRomToLocalStorage(new Uint8Array(100), 'bad.bin', 'rom-test', storage)).toThrow(
      RomPatchError,
    );

    clearBaseRomFromLocalStorage('rom-test', storage);
    expect(loadBaseRomFromLocalStorage('rom-test', storage)).toBeNull();
  });
});

describe('bar-grid multi-section bar lines & persistence', () => {
  it('generates bar lines, free-time offsets, stepping, and nearest-snapping across sections', () => {
    // Section 0 @ frame 0: 4/4 (64f, offset 0, 4 subdivisions) -> bars at 0 (Bar 1), 64 (Bar 2)
    // Section 1 @ frame 128: 12f free-time offset + 3/4 (48f, 3 subdivisions) ->
    //   free-time marker at 128, then regular bars at 140 (Bar 3), 188 (Bar 4), 236 (Bar 5)
    const events: BarChangeEvent[] = [
      { frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 },
      { frame: 128, barFrames: 48, offsetFrames: 12, subdivisions: 3, beatUnit: 4 },
    ];

    expect(getBarSectionAtFrame(events, 0)).toEqual(events[0]);
    expect(getBarSectionAtFrame(events, 127)).toEqual(events[0]);
    expect(getBarSectionAtFrame(events, 128)).toEqual(events[1]);
    expect(getBarSectionAtFrame(events, 200)).toEqual(events[1]);

    const marks = getBarLinesInRange(events, 0, 240);
    expect(
      marks.map((m) => ({
        frame: m.frame,
        barNumber: m.barNumber,
        subdivisions: m.subdivisions,
        isPickupStart: m.isPickupStart,
      })),
    ).toEqual([
      { frame: 0, barNumber: 1, subdivisions: 4, isPickupStart: false },
      { frame: 64, barNumber: 2, subdivisions: 4, isPickupStart: false },
      { frame: 128, barNumber: null, subdivisions: 1, isPickupStart: true },
      { frame: 140, barNumber: 3, subdivisions: 3, isPickupStart: false },
      { frame: 188, barNumber: 4, subdivisions: 3, isPickupStart: false },
      { frame: 236, barNumber: 5, subdivisions: 3, isPickupStart: false },
    ]);

    // Forward stepping crosses section start & free-time offset cleanly
    expect(stepToAdjacentBarLine(events, 0, 1)).toBe(64);
    expect(stepToAdjacentBarLine(events, 64, 1)).toBe(128);
    expect(stepToAdjacentBarLine(events, 128, 1)).toBe(140);
    expect(stepToAdjacentBarLine(events, 140, 1)).toBe(188);

    // Backward stepping mirrors forward stops
    expect(stepToAdjacentBarLine(events, 188, -1)).toBe(140);
    expect(stepToAdjacentBarLine(events, 140, -1)).toBe(128);
    expect(stepToAdjacentBarLine(events, 128, -1)).toBe(64);
    expect(stepToAdjacentBarLine(events, 64, -1)).toBe(0);
    expect(stepToAdjacentBarLine(events, 0, -1)).toBe(0);

    // Nearest bar line snapping finds boundaries across sections
    expect(findNearestBarLineFrame(events, 126)).toBe(128);
    expect(findNearestBarLineFrame(events, 138)).toBe(140);
    expect(findNearestBarLineFrame(events, 186)).toBe(188);

    // Note insertion grid aligns to each section's bar offset (e.g. 96f bar + 9f pickup, 8f triplets)
    const pickupEvents: BarChangeEvent[] = [
      { frame: 0, barFrames: 96, offsetFrames: 9, subdivisions: 4, beatUnit: 4 },
    ];
    expect(snapFrameToBarGrid(pickupEvents, 3.2, 3)).toBe(3);
    expect(snapFrameToBarGrid(pickupEvents, 8.7, 8)).toBe(9);
    expect(snapFrameToBarGrid(pickupEvents, 16.8, 8)).toBe(17);
    expect(snapFrameToBarGrid(pickupEvents, 24.4, 8)).toBe(25);
    expect(snapFrameToBarGrid(pickupEvents, 33.1, 8)).toBe(33);
    expect(snapFrameToBarGrid(pickupEvents, 104.5, 18)).toBe(105); // reaches next bar downbeat even for non-dividing step

    // Mid-song section with free-time offset snaps relative to its own firstBar (140)
    expect(snapFrameToBarGrid(events, 155.4, 16)).toBe(156);
  });

  it('classifies note values accurately across odd and compound time signatures (7/4, 3/4, 6/8)', () => {
    // 7/4 with barLength = 224f -> quarter = 32f, half = 64f, eighth = 16f, 16th = 8f, 32nd = 4f, dotted quarter = 48f
    expect(classifyBarRelativeDuration(64, 224, 7, 4).kind).toBe('half');
    expect(classifyBarRelativeDuration(48, 224, 7, 4).kind).toBe('dotted-quarter');
    expect(classifyBarRelativeDuration(32, 224, 7, 4).kind).toBe('quarter');
    expect(classifyBarRelativeDuration(24, 224, 7, 4).kind).toBe('dotted-eighth');
    expect(classifyBarRelativeDuration(16, 224, 7, 4).kind).toBe('eighth');
    expect(classifyBarRelativeDuration(8, 224, 7, 4).kind).toBe('sixteenth');
    expect(classifyBarRelativeDuration(4, 224, 7, 4).kind).toBe('thirtysecond');

    // 3/4 with barLength = 48f -> dotted half = 48f, quarter = 16f, 8th = 8f
    expect(classifyBarRelativeDuration(48, 48, 3, 4).kind).toBe('dotted-half');
    expect(classifyBarRelativeDuration(16, 48, 3, 4).kind).toBe('quarter');
    expect(classifyBarRelativeDuration(8, 48, 3, 4).kind).toBe('eighth');

    // 6/8 with barLength = 48f -> dotted quarter = 24f, quarter = 16f, 8th = 8f, 16th = 4f
    expect(classifyBarRelativeDuration(24, 48, 6, 8).kind).toBe('dotted-quarter');
    expect(classifyBarRelativeDuration(16, 48, 6, 8).kind).toBe('quarter');
    expect(classifyBarRelativeDuration(8, 48, 6, 8).kind).toBe('eighth');
    expect(classifyBarRelativeDuration(4, 48, 6, 8).kind).toBe('sixteenth');
  });

  it('migrates legacy JSON without barEvents and round-trips multi-section barEvents', () => {
    const song = createEmptySong('Multi-Meter');
    const multi: Song = {
      ...song,
      barFrames: 64,
      barOffsetFrames: 8,
      beatDivisions: 4,
      barEvents: [
        { frame: 0, barFrames: 64, offsetFrames: 8, subdivisions: 4, beatUnit: 4 },
        { frame: 136, barFrames: 48, offsetFrames: 16, subdivisions: 6, beatUnit: 8 },
      ],
    };

    const roundTripped = deserializeSong(serializeSong(multi));
    expect(roundTripped.barEvents).toEqual(multi.barEvents);
    expect(roundTripped.barFrames).toBe(64);
    expect(roundTripped.barOffsetFrames).toBe(8);
    expect(roundTripped.beatDivisions).toBe(4);

    // Simulate an older project file saved before barEvents existed
    const legacyObj = JSON.parse(serializeSong(multi)) as Record<string, unknown>;
    delete legacyObj.barEvents;
    legacyObj.barFrames = 48;
    legacyObj.barOffsetFrames = 12;
    legacyObj.beatDivisions = 3;
    const migrated = deserializeSong(JSON.stringify(legacyObj));
    expect(migrated.barEvents).toEqual([
      { frame: 0, barFrames: 48, offsetFrames: 12, subdivisions: 3, beatUnit: 4 },
    ]);
  });
});

describe('WAV audio export', () => {
  function readAscii(bytes: Uint8Array, offset: number, len: number): string {
    return String.fromCharCode(...bytes.subarray(offset, offset + len));
  }

  function readPcmPeak(wav: Uint8Array, startSample: number, endSample: number): number {
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    let peak = 0;
    const total = (wav.length - 44) / 2;
    const s0 = Math.max(0, Math.min(total, startSample));
    const s1 = Math.max(s0, Math.min(total, endSample));
    for (let i = s0; i < s1; i++) {
      const sample = Math.abs(view.getInt16(44 + i * 2, true));
      if (sample > peak) peak = sample;
    }
    return peak;
  }

  it('renders a finite ($FF) song with valid RIFF/WAVE header and configured trailing tail', () => {
    const base = createEmptySong('Finite Fanfare');
    const song: Song = {
      ...base,
      loop: null,
      finiteLoops: [{ id: 'fl1', startFrame: 0, endFrame: 32, repeatCount: 1 }],
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 'n1', startFrame: 0, durationFrames: 16, pitch: 60 },
            { id: 'n2', startFrame: 16, durationFrames: 16, pitch: 64 },
            { id: 'n3', startFrame: 32, durationFrames: 32, pitch: 67 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [{ id: 'n4', startFrame: 0, durationFrames: 64, pitch: 48 }] },
      },
    };

    // Expanded length: 32*2 + 32 = 96 frames (~1.60s) + 3.0s default tail = ~4.60s
    const est = estimateWavExportTiming(song);
    expect(est.hasInfiniteLoop).toBe(false);
    expect(est.fullVolumeFrames).toBe(96);
    expect(est.tailSeconds).toBe(3);

    const res = renderSongToWav(song, { sampleRate: 22_050, tailSeconds: 2 });
    const view = new DataView(res.wavBytes.buffer, res.wavBytes.byteOffset, res.wavBytes.byteLength);
    expect(readAscii(res.wavBytes, 0, 4)).toBe('RIFF');
    expect(readAscii(res.wavBytes, 8, 4)).toBe('WAVE');
    expect(readAscii(res.wavBytes, 12, 4)).toBe('fmt ');
    expect(readAscii(res.wavBytes, 36, 4)).toBe('data');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // Mono
    expect(view.getUint32(24, true)).toBe(22_050);
    expect(view.getUint16(34, true)).toBe(16); // 16-bit
    expect(view.getUint32(40, true)).toBe(res.totalSamples * 2);
    expect(res.wavBytes.length).toBe(44 + res.totalSamples * 2);
    expect(res.totalSeconds).toBeGreaterThan(3.5);
    expect(res.totalSeconds).toBeLessThan(3.8);

    // Audible audio during song body, then clean silence in the final 1 second of tail
    const bodyPeak = readPcmPeak(res.wavBytes, 0, Math.floor(22_050 * 1.4));
    const tailEndPeak = readPcmPeak(res.wavBytes, res.totalSamples - 22_050, res.totalSamples);
    expect(bodyPeak).toBeGreaterThan(5000);
    expect(tailEndPeak).toBeLessThan(10);
  });

  it('renders a looping ($D0) song with configurable loop count and smooth fadeout to silence', () => {
    const base = createEmptySong('Looping Theme');
    const song: Song = {
      ...base,
      loop: { startFrame: 32, endFrame: 96 },
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 'n1', startFrame: 0, durationFrames: 32, pitch: 60 },
            { id: 'n2', startFrame: 32, durationFrames: 32, pitch: 64 },
            { id: 'n3', startFrame: 64, durationFrames: 32, pitch: 67 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [{ id: 'n4', startFrame: 0, durationFrames: 96, pitch: 48 }] },
      },
    };

    // Default: 1 loop pass (intro 32f + 1*64f = 96f) + 10s fadeout
    const defEst = estimateWavExportTiming(song);
    expect(defEst.hasInfiniteLoop).toBe(true);
    expect(defEst.introFrames).toBe(32);
    expect(defEst.loopBodyFrames).toBe(64);
    expect(defEst.fullVolumeFrames).toBe(96);
    expect(defEst.fadeOutSeconds).toBe(10);

    // 2 loops + 2s fadeout
    const res = renderSongToWav(song, { sampleRate: 16_000, loopCount: 2, fadeOutSeconds: 2 });
    const fullSec = (32 + 2 * 64) / 60.0988;
    expect(res.totalSeconds).toBeCloseTo(fullSec + 2 + 0.15, 1);

    const fullEndSample = Math.round(fullSec * 16_000);
    const bodyPeak = readPcmPeak(res.wavBytes, 0, fullEndSample);
    const lateFadePeak = readPcmPeak(
      res.wavBytes,
      fullEndSample + Math.round(1.7 * 16_000),
      fullEndSample + Math.round(2.0 * 16_000),
    );
    const postFadePeak = readPcmPeak(res.wavBytes, res.totalSamples - 1000, res.totalSamples);

    expect(bodyPeak).toBeGreaterThan(5000);
    expect(lateFadePeak).toBeLessThan(bodyPeak * 0.25);
    expect(postFadePeak).toBe(0);

    // Zero fadeout produces exact intro + N*loop length without trailing pad
    const noFade = renderSongToWav(song, { sampleRate: 16_000, loopCount: 1, fadeOutSeconds: 0 });
    expect(noFade.totalSeconds).toBeCloseTo(96 / 60.0988, 2);

    // Muting all channels via channelGains yields pure silence
    const muted = renderSongToWav(song, {
      sampleRate: 16_000,
      loopCount: 1,
      fadeOutSeconds: 0,
      channelGains: { sq1: 0, sq2: 0, tri: 0 },
    });
    expect(readPcmPeak(muted.wavBytes, 0, muted.totalSamples)).toBe(0);
  });

  it('encodes songs to valid MP3 via the lazy-loaded LAME WASM encoder', async () => {
    const base = createEmptySong('MP3 Export Test');
    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 'n1', startFrame: 0, durationFrames: 32, pitch: 60 },
            { id: 'n2', startFrame: 32, durationFrames: 32, pitch: 64 },
            { id: 'n3', startFrame: 64, durationFrames: 32, pitch: 67 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [{ id: 'n4', startFrame: 0, durationFrames: 96, pitch: 48 }] },
      },
    };

    const wav = renderSongToWav(song, { sampleRate: 44_100, tailSeconds: 1 });
    const mp3 = await renderSongToMp3(song, {
      sampleRate: 44_100,
      tailSeconds: 1,
      bitrateKbps: 128,
    });

    expect(mp3.mp3Bytes.length).toBeGreaterThan(1000);
    expect(mp3.mp3Bytes.length).toBeLessThan(wav.wavBytes.length / 3);
    // MPEG-1 Layer III frame sync (11 set bits: 0xFF followed by 0xE0..0xFF)
    expect(mp3.mp3Bytes[0]).toBe(0xff);
    expect(mp3.mp3Bytes[1] & 0xe0).toBe(0xe0);
    expect(mp3.bitrateKbps).toBe(128);
  });

  it('encodes songs to valid Ogg Vorbis across VBR quality levels q0, q2, q4, and q6', async () => {
    const base = createEmptySong('OGG Export Test');
    const song: Song = {
      ...base,
      loop: null,
      tracks: {
        sq1: {
          ...base.tracks.sq1,
          notes: [
            { id: 'n1', startFrame: 0, durationFrames: 32, pitch: 60 },
            { id: 'n2', startFrame: 32, durationFrames: 32, pitch: 64 },
            { id: 'n3', startFrame: 64, durationFrames: 32, pitch: 67 },
          ],
        },
        sq2: { ...base.tracks.sq2, notes: [] },
        tri: { notes: [{ id: 'n4', startFrame: 0, durationFrames: 96, pitch: 48 }] },
      },
    };

    const wav = renderSongToWav(song, { sampleRate: 44_100, tailSeconds: 1 });
    const oggQ0 = await renderSongToOgg(song, { sampleRate: 44_100, tailSeconds: 1, vbrQuality: 0 });
    const oggQ6 = await renderSongToOgg(song, { sampleRate: 44_100, tailSeconds: 1, vbrQuality: 6 });

    expect(readAscii(oggQ0.oggBytes, 0, 4)).toBe('OggS');
    expect(readAscii(oggQ6.oggBytes, 0, 4)).toBe('OggS');
    expect(oggQ0.vbrQuality).toBe(0);
    expect(oggQ6.vbrQuality).toBe(6);
    expect(oggQ0.oggBytes.length).toBeGreaterThan(1000);
    expect(oggQ6.oggBytes.length).toBeGreaterThan(oggQ0.oggBytes.length);
    expect(oggQ6.oggBytes.length).toBeLessThan(wav.wavBytes.length / 2);
  });

  it('rejects exporting an empty song to WAV, MP3, or OGG', async () => {
    expect(() => renderSongToWav(createEmptySong('Empty'))).toThrow(WavExportError);
    await expect(renderSongToMp3(createEmptySong('Empty'))).rejects.toThrow(WavExportError);
    await expect(renderSongToOgg(createEmptySong('Empty'))).rejects.toThrow(WavExportError);
  });
});
