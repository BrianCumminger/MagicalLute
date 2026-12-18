import { describe, expect, it } from 'vitest';
import { Ff1MusicEngine, LUT_NOTE_FREQS } from '../engine/index.ts';
import { loadHexTracks } from '../memory/index.ts';
import {
  SongCompileError,
  SongParseError,
  canEncodeDuration,
  classifyBarRelativeDuration,
  clearSongFromLocalStorage,
  compileSong,
  createEmptySong,
  decompileTracks,
  decomposeDuration,
  deserializeSong,
  engineFrameToTimelineFrame,
  ff1ToPitch,
  findTempoMatches,
  formatPitchName,
  getSortedTempoDurations,
  getTempoDurations,
  getTempoStepGcd,
  isValidInsertFrame,
  loadSongFromLocalStorage,
  pitchToFf1,
  saveSongToLocalStorage,
  serializeSong,
  snapToValidDuration,
  stepDuration,
  timelineFrameToEngineFrame,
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
});

describe('JSON & localStorage persistence', () => {
  it('serializes and deserializes Song projects losslessly and persists to storage', () => {
    const base = createEmptySong('Overworld Sketch');
    const song: Song = {
      ...base,
      barFrames: 48,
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

    const json = serializeSong(song);
    expect(deserializeSong(json)).toEqual(song);

    const storage = createMemoryStorage();
    expect(saveSongToLocalStorage(song, undefined, storage)).toBe(true);
    expect(loadSongFromLocalStorage(undefined, storage)).toEqual(song);

    clearSongFromLocalStorage(undefined, storage);
    expect(loadSongFromLocalStorage(undefined, storage)).toBeNull();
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
});
