import { describe, expect, it } from 'vitest';
import { createEmptySong, type StorageLike } from '../model/index.ts';
import {
  SongStore,
  computeMovedChannelNotes,
  createDemoSong,
  extractSelectedEnvelopes,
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

describe('SongStore', () => {
  it('enforces monophony on insert, supports undo/redo, and auto-persists to localStorage', () => {
    const storage = createMemoryStorage();
    const store = new SongStore({
      initialSong: createEmptySong('Test'),
      storage,
      storageKey: 'test-song',
    });

    const id1 = store.insertNote('sq1', 0, 32, 60);
    expect(store.getSnapshot().song.tracks.sq1.notes).toHaveLength(1);
    expect(store.getSnapshot().compiled?.totalFrames).toBe(32);

    // Insert overlapping note at frame 16 -> trims first note to 16 frames
    const id2 = store.insertNote('sq1', 16, 16, 64);
    const notes = store.getSnapshot().song.tracks.sq1.notes;
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({ id: id1, startFrame: 0, durationFrames: 16, pitch: 60 });
    expect(notes[1]).toMatchObject({ id: id2, startFrame: 16, durationFrames: 16, pitch: 64 });

    // Undo restores single 32-frame note; Redo brings back both
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tracks.sq1.notes).toHaveLength(1);
    expect(store.redo()).toBe(true);
    expect(store.getSnapshot().song.tracks.sq1.notes).toHaveLength(2);

    // Restoring a fresh store from the same storage recovers the latest unsaved edits
    const restored = new SongStore({ storage, storageKey: 'test-song' });
    expect(restored.getSnapshot().song.tracks.sq1.notes).toHaveLength(2);
  });

  it('sets barFrames from a group of selected notes and protects frame-0 pinned events', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Bar Test'),
      persistToStorage: false,
    });

    store.insertNote('sq1', 0, 16, 60);
    store.insertNote('sq1', 16, 32, 64);
    const allNotes = store.getSnapshot().song.tracks.sq1.notes;

    expect(store.setBarFramesFromSelection(allNotes)).toBe(48);
    expect(store.getSnapshot().song.barFrames).toBe(48);

    // Frame 0 tempo & envelope events cannot be removed
    store.removeTempoEvent(0);
    store.removeEnvelopeEvent('sq1', 0, 'pattern');
    expect(store.getSnapshot().song.tempoEvents[0].frame).toBe(0);
    expect(
      store.getSnapshot().song.tracks.sq1.envelopeEvents.some(
        (e) => e.frame === 0 && e.kind === 'pattern',
      ),
    ).toBe(true);
  });

  it('does not recompile when changing channel visibility, title, or barFrames', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Live Mix'),
      persistToStorage: false,
    });
    store.insertNote('sq1', 0, 16, 60);
    const compiledBefore = store.getSnapshot().compiled;
    expect(compiledBefore).not.toBeNull();

    store.setChannelMode('sq1', 'dimmed');
    store.setChannelMode('sq2', 'disabled');
    store.setTitle('Renamed');
    store.setBarFrames(48);
    store.setBarOffsetFrames(16);

    expect(store.getSnapshot().song.barOffsetFrames).toBe(16);
    expect(store.getSnapshot().compiled).toBe(compiledBefore);
  });

  it('previews moving notes non-destructively and commits as a single undo step', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Drag Preview'),
      persistToStorage: false,
    });
    const idA = store.insertNote('tri', 0, 16, 48);
    const idB = store.insertNote('tri', 16, 16, 50);
    const idC = store.insertNote('tri', 32, 16, 52);

    const originalNotes = store.getSnapshot().song.tracks.tri.notes;

    // Preview dragging note A right across note B to frame 16 (overwrites B in preview only)
    const previewOverB = computeMovedChannelNotes(originalNotes, 'tri', new Set([idA]), 16, 0);
    expect(previewOverB?.map((n) => n.id)).toEqual([idA, idC]);
    // Original track still has B intact
    expect(store.getSnapshot().song.tracks.tri.notes.map((n) => n.id)).toEqual([idA, idB, idC]);

    // Continue dragging past B to frame 48 -> B reappears intact in preview
    const previewPastB = computeMovedChannelNotes(originalNotes, 'tri', new Set([idA]), 48, 2);
    expect(previewPastB?.map((n) => n.id)).toEqual([idB, idC, idA]);
    expect(previewPastB?.[2]).toMatchObject({ id: idA, startFrame: 48, pitch: 50 });

    // Commit final drop once -> single Undo restores exact original state with B untouched
    store.moveNotes('tri', new Set([idA]), 48, 2);
    expect(store.getSnapshot().song.tracks.tri.notes.map((n) => n.id)).toEqual([idB, idC, idA]);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tracks.tri.notes.map((n) => n.id)).toEqual([idA, idB, idC]);
  });

  it('swaps all notes and envelope events between Sq1 and Sq2 as a single undoable action', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Swap Test'),
      persistToStorage: false,
    });
    const sq1Note = store.insertNote('sq1', 0, 16, 60);
    const sq2Note = store.insertNote('sq2', 16, 16, 67);
    store.setEnvelopeEvent('sq1', 0, 'pattern', 5);
    store.setEnvelopeEvent('sq1', 16, 'speed', 3);
    store.setEnvelopeEvent('sq2', 0, 'pattern', 11);

    store.swapSquareChannels();

    const swapped = store.getSnapshot().song.tracks;
    expect(swapped.sq1.notes.map((n) => n.id)).toEqual([sq2Note]);
    expect(swapped.sq2.notes.map((n) => n.id)).toEqual([sq1Note]);
    expect(swapped.sq1.envelopeEvents.find((e) => e.frame === 0 && e.kind === 'pattern')?.value).toBe(11);
    expect(swapped.sq2.envelopeEvents.find((e) => e.frame === 0 && e.kind === 'pattern')?.value).toBe(5);
    expect(swapped.sq2.envelopeEvents.find((e) => e.frame === 16 && e.kind === 'speed')?.value).toBe(3);

    expect(store.undo()).toBe(true);
    const restored = store.getSnapshot().song.tracks;
    expect(restored.sq1.notes.map((n) => n.id)).toEqual([sq1Note]);
    expect(restored.sq2.notes.map((n) => n.id)).toEqual([sq2Note]);
  });

  it('removes redundant tempo/envelope events and cleanly combines contiguous triangle notes with undo', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Cleanup Test'),
      persistToStorage: false,
    });
    // Redundant tempo events (frame 0 is tempo 5)
    store.setTempoEvent(16, 5);
    store.setTempoEvent(48, 2);
    store.setTempoEvent(72, 2);

    // Redundant envelope events (frame 0 is pattern 0, speed 8)
    store.setEnvelopeEvent('sq1', 16, 'pattern', 0);
    store.setEnvelopeEvent('sq1', 32, 'speed', 8);
    store.setEnvelopeEvent('sq2', 24, 'pattern', 3);
    store.setEnvelopeEvent('sq2', 40, 'pattern', 3);

    // Contiguous same-pitch Triangle notes:
    // [0..16) + [16..32) + [32..48) = 48f in Tempo 5 -> merges cleanly to 1 note (48f)!
    // [48..72) + [72..96) in Tempo 2 ($FB) -> 24f + 24f = 48f (valid in $FB!) -> merges to 1 note (48f)!
    // [96..160) + [160..224) = 128f in Tempo 2 -> 2 notes (96+32 vs 64+64, NOT fewer) -> stays 2 notes!
    store.insertNote('tri', 0, 16, 36);
    store.insertNote('tri', 16, 16, 36);
    store.insertNote('tri', 32, 16, 36);
    store.insertNote('tri', 48, 24, 36); // separated from [0..48) by real tempo change at frame 48!
    store.insertNote('tri', 72, 24, 36);
    store.insertNote('tri', 96, 64, 43);
    store.insertNote('tri', 160, 64, 43);

    // Square back-to-back same pitch must NOT merge
    store.insertNote('sq1', 0, 16, 60);
    store.insertNote('sq1', 16, 16, 60);

    const stats = store.removeRedundantData();
    expect(stats.removedTempoEvents).toBe(2);
    expect(stats.removedEnvelopeEvents).toBe(3);
    expect(stats.mergedTriangleNotes).toBe(3); // 3->1 (-2) before frame 48, plus 2->1 (-1) at [48..96)

    const song = store.getSnapshot().song;
    expect(song.tempoEvents).toEqual([
      { frame: 0, tempoIndex: 5 },
      { frame: 48, tempoIndex: 2 },
    ]);
    expect(song.tracks.sq1.notes).toHaveLength(2);
    expect(song.tracks.tri.notes.map((n) => [n.startFrame, n.durationFrames, n.pitch])).toEqual([
      [0, 48, 36],
      [48, 48, 36],
      [96, 64, 43],
      [160, 64, 43],
    ]);

    // Second run finds nothing more to remove
    expect(store.removeRedundantData().totalChanges).toBe(0);

    // Single Undo restores all original events & notes
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tracks.tri.notes).toHaveLength(7);
    expect(store.getSnapshot().song.tempoEvents).toHaveLength(4);
  });

  it('manages multi-section barEvents targeted by playhead frame without recompiling', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Meter Sections'),
      persistToStorage: false,
    });
    store.insertNote('sq1', 0, 16, 60);
    const compiledBefore = store.getSnapshot().compiled;

    // Add a mid-song bar change at frame 128 (3/4 with 12f free-time offset)
    store.setBarEvent(128, 48, 12, 3, 4);
    expect(store.getSnapshot().song.barEvents).toEqual([
      { frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 },
      { frame: 128, barFrames: 48, offsetFrames: 12, subdivisions: 3, beatUnit: 4 },
    ]);

    // Modifying toolbar controls while playhead is at frame 160 updates section 128 only
    store.setBarFrames(72, 160);
    store.setBarOffsetFrames(16, 160);
    store.setBarSubdivisions(6, 160);
    store.setBarBeatUnit(8, 160);
    expect(store.getSnapshot().song.barEvents).toEqual([
      { frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 },
      { frame: 128, barFrames: 72, offsetFrames: 16, subdivisions: 6, beatUnit: 8 },
    ]);
    // Frame-0 section and legacy mirrors remain untouched
    expect(store.getSnapshot().song.barFrames).toBe(64);
    expect(store.getSnapshot().song.beatDivisions).toBe(4);

    // Updating subdivisions at frame 0 updates section 0 and beatDivisions mirror
    store.setBarSubdivisions(3, 32);
    expect(store.getSnapshot().song.barEvents[0].subdivisions).toBe(3);
    expect(store.getSnapshot().song.beatDivisions).toBe(3);

    // Frame 0 bar event cannot be removed, mid-song bar event can
    store.removeBarEvent(0);
    expect(store.getSnapshot().song.barEvents).toHaveLength(2);
    store.removeBarEvent(128);
    expect(store.getSnapshot().song.barEvents).toHaveLength(1);

    // None of the visual bar-grid edits should trigger bytecode recompilation
    expect(store.getSnapshot().compiled).toBe(compiledBefore);
  });

  it('pastes copied single-channel notes at the target frame with monophony, pitch clamping, and single undo', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Copy Paste'),
      persistToStorage: false,
    });
    store.insertNote('sq1', 0, 16, 60);
    store.insertNote('sq1', 24, 16, 67);
    store.insertNote('sq2', 56, 32, 55); // existing note that will be partially trimmed by paste at 64

    const copied = [
      { offsetFrame: 0, durationFrames: 16, pitch: 60 },
      { offsetFrame: 24, durationFrames: 16, pitch: 67 },
    ];

    // Paste into Sq2 at frame 64 -> trims existing 56..88 note to 56..64 and inserts 64..80, 88..104
    const pastedIds = store.pasteNotes('sq2', 64, copied);
    expect(pastedIds).toHaveLength(2);
    expect(store.getSnapshot().song.tracks.sq2.notes.map((n) => [n.startFrame, n.durationFrames, n.pitch])).toEqual([
      [56, 8, 55],
      [64, 16, 60],
      [88, 16, 67],
    ]);

    // Single Undo restores Sq2 completely
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tracks.sq2.notes.map((n) => [n.startFrame, n.durationFrames, n.pitch])).toEqual([
      [56, 32, 55],
    ]);

    // Pasting high square notes into Triangle clamps pitch to Triangle's max (83)
    store.pasteNotes('tri', 0, [{ offsetFrame: 0, durationFrames: 16, pitch: 95 }]);
    expect(store.getSnapshot().song.tracks.tri.notes[0].pitch).toBe(83);
  });

  it('resizes multiple selected notes in one undoable step while preserving consecutive onsets', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Multi Resize'),
      persistToStorage: false,
    });
    const id1 = store.insertNote('sq1', 0, 16, 60);
    const id2 = store.insertNote('sq1', 16, 16, 60);
    const id3 = store.insertNote('sq1', 32, 16, 60);

    // Shorten all 3 consecutive same-pitch notes from 16f to 8f (staccato) in one step
    store.resizeNotes(
      'sq1',
      new Map([
        [id1, 8],
        [id2, 8],
        [id3, 8],
      ]),
    );
    expect(store.getSnapshot().song.tracks.sq1.notes.map((n) => [n.startFrame, n.durationFrames])).toEqual([
      [0, 8],
      [16, 8],
      [32, 8],
    ]);

    // Lengthen all 3 to 24f -> consecutive onsets at 16 and 32 are preserved (trimming prior tails cleanly)
    store.resizeNotes(
      'sq1',
      new Map([
        [id1, 24],
        [id2, 24],
        [id3, 24],
      ]),
    );
    expect(store.getSnapshot().song.tracks.sq1.notes.map((n) => [n.startFrame, n.durationFrames])).toEqual([
      [0, 16],
      [16, 16],
      [32, 24],
    ]);

    // Single Undo returns directly to [8, 8, 8]
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tracks.sq1.notes.map((n) => n.durationFrames)).toEqual([8, 8, 8]);
  });

  it('inserts silence before atFrame, shifting notes, events, and loop bounds as one undoable step', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Insert Silence'),
      persistToStorage: false,
    });
    store.insertNote('sq1', 0, 16, 60);
    store.insertNote('sq1', 16, 16, 64);
    store.insertNote('tri', 0, 32, 48); // straddles frame 16 -> trimmed at 16
    store.setTempoEvent(16, 2);
    store.setEnvelopeEvent('sq1', 16, 'pattern', 4);
    store.setBarEvent(32, 48, 0, 3, 4);
    store.setLoop({ startFrame: 16, endFrame: 64 });
    store.upsertFiniteLoop({ startFrame: 16, endFrame: 32, repeatCount: 1 });

    // Insert 64 frames (1 bar) of silence immediately before frame 16
    store.insertSilence(16, 64);

    const song = store.getSnapshot().song;
    expect(song.tracks.sq1.notes.map((n) => [n.startFrame, n.durationFrames])).toEqual([
      [0, 16],
      [80, 16],
    ]);
    expect(song.tracks.tri.notes.map((n) => [n.startFrame, n.durationFrames])).toEqual([[0, 16]]);
    expect(song.tempoEvents).toEqual([
      { frame: 0, tempoIndex: 5 },
      { frame: 80, tempoIndex: 2 },
    ]);
    expect(song.tracks.sq1.envelopeEvents.find((e) => e.kind === 'pattern' && e.value === 4)?.frame).toBe(80);
    expect(song.barEvents.map((e) => e.frame)).toEqual([0, 96]);
    expect(song.loop).toEqual({ startFrame: 80, endFrame: 128 });
    expect(song.finiteLoops[0]).toMatchObject({ startFrame: 80, endFrame: 96 });

    // Inserting before frame 0 keeps frame-0 pinned tempo/envelope/bar events at 0 while shifting notes
    store.insertSilence(0, 16);
    const afterStart = store.getSnapshot().song;
    expect(afterStart.tempoEvents[0].frame).toBe(0);
    expect(afterStart.tracks.sq1.notes[0].startFrame).toBe(16);

    // Undo restores cleanly
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tracks.sq1.notes[0].startFrame).toBe(0);
  });

  it('groups batched remove+set event moves into a single undo step so Undo moves the event back', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Atomic Event Move'),
      persistToStorage: false,
    });
    store.setEnvelopeEvent('sq1', 16, 'speed', 4);
    store.setTempoEvent(32, 2);

    // Move envelope speed from frame 16 to frame 24 atomically
    store.batch(() => {
      store.removeEnvelopeEvent('sq1', 16, 'speed');
      store.setEnvelopeEvent('sq1', 24, 'speed', 4);
    });
    expect(
      store.getSnapshot().song.tracks.sq1.envelopeEvents.filter((e) => e.kind === 'speed'),
    ).toEqual([
      { frame: 0, kind: 'speed', value: 8 },
      { frame: 24, kind: 'speed', value: 4 },
    ]);

    // Single Undo moves the event straight back to frame 16 (not deleted!)
    expect(store.undo()).toBe(true);
    expect(
      store.getSnapshot().song.tracks.sq1.envelopeEvents.filter((e) => e.kind === 'speed'),
    ).toEqual([
      { frame: 0, kind: 'speed', value: 8 },
      { frame: 16, kind: 'speed', value: 4 },
    ]);

    // Move tempo from frame 32 to frame 48 atomically, then verify single Undo restores frame 32
    store.batch(() => {
      store.removeTempoEvent(32);
      store.setTempoEvent(48, 2);
    });
    expect(store.getSnapshot().song.tempoEvents.map((e) => e.frame)).toEqual([0, 48]);
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot().song.tempoEvents.map((e) => e.frame)).toEqual([0, 32]);
  });

  it('loads and compiles the built-in demo song cleanly', () => {
    const demo = createDemoSong();
    const store = new SongStore({
      initialSong: demo,
      persistToStorage: false,
    });
    const snap = store.getSnapshot();
    expect(snap.song.title).toBe('FF2Battle');
    expect(snap.compileError).toBeNull();
    expect(snap.compiled).not.toBeNull();
    expect(snap.compiled!.totalFrames).toBeGreaterThan(0);
  });

  it('extracts and pastes selected note envelope changes without modifying notes, with single undo', () => {
    const store = new SongStore({
      initialSong: createEmptySong('Copy Envelopes'),
      persistToStorage: false,
    });

    // Source phrase on sq1: notes at [0..16), [16..32), [32..48), [48..64)
    const n0 = store.insertNote('sq1', 0, 16, 60);
    const n1 = store.insertNote('sq1', 16, 16, 62);
    const n2 = store.insertNote('sq1', 32, 16, 64);
    const n3 = store.insertNote('sq1', 48, 16, 65);

    // Envelopes: pattern 4 at 16, pattern 2 + speed 4 at 32, pattern 9 at 48 (outside n1..n2)
    store.setEnvelopeEvent('sq1', 16, 'pattern', 4);
    store.setEnvelopeEvent('sq1', 32, 'pattern', 2);
    store.setEnvelopeEvent('sq1', 32, 'speed', 4);
    store.setEnvelopeEvent('sq1', 48, 'pattern', 9);

    // Selecting n1 and n2 ([16..48)) extracts offsets 0 and 16, excluding frame 48
    const copied = extractSelectedEnvelopes(store.getSnapshot().song.tracks.sq1, new Set([n1, n2]));
    expect(copied).toEqual({
      events: [
        { offsetFrame: 0, kind: 'pattern', value: 4 },
        { offsetFrame: 16, kind: 'pattern', value: 2 },
        { offsetFrame: 16, kind: 'speed', value: 4 },
      ],
      ranges: [{ offsetStart: 0, offsetEnd: 32 }],
    });

    // Discontiguous selection (n0 and n2, skipping n1) omits n1's envelope at frame 16
    const discontiguous = extractSelectedEnvelopes(
      store.getSnapshot().song.tracks.sq1,
      new Set([n0, n2]),
    );
    expect(discontiguous).toEqual({
      events: [
        { offsetFrame: 0, kind: 'pattern', value: 0 },
        { offsetFrame: 0, kind: 'speed', value: 8 },
        { offsetFrame: 32, kind: 'pattern', value: 2 },
        { offsetFrame: 32, kind: 'speed', value: 4 },
      ],
      ranges: [
        { offsetStart: 0, offsetEnd: 16 },
        { offsetStart: 32, offsetEnd: 48 },
      ],
    });

    // Notes with no envelope events return null
    const nEmpty = store.insertNote('sq1', 64, 16, 67);
    expect(
      extractSelectedEnvelopes(store.getSnapshot().song.tracks.sq1, new Set([nEmpty])),
    ).toBeNull();

    // Prepare sq2 with existing notes and a stale envelope at frame 72 inside [64..96)
    const sq2Note = store.insertNote('sq2', 64, 32, 72);
    store.setEnvelopeEvent('sq2', 72, 'pattern', 12);
    store.setEnvelopeEvent('sq2', 72, 'speed', 14);

    // Paste sq1's [n1, n2] envelopes onto sq2 at frame 64
    const pastedCount = store.pasteEnvelopes('sq2', 64, copied!);
    expect(pastedCount).toBe(3);

    const sq2After = store.getSnapshot().song.tracks.sq2;
    // Notes untouched
    expect(sq2After.notes.map((n) => n.id)).toEqual([sq2Note]);
    // Stale frame-72 pattern & speed cleared; pasted events placed at 64 and 80
    expect(sq2After.envelopeEvents).toEqual([
      { frame: 0, kind: 'pattern', value: 1 },
      { frame: 0, kind: 'speed', value: 8 },
      { frame: 64, kind: 'pattern', value: 4 },
      { frame: 80, kind: 'pattern', value: 2 },
      { frame: 80, kind: 'speed', value: 4 },
    ]);

    // Pattern-only paste at frame 0 updates frame-0 pattern while keeping pinned frame-0 speed & mid-range speed
    const patternOnly = extractSelectedEnvelopes(
      store.getSnapshot().song.tracks.sq1,
      new Set([n3]),
    );
    expect(patternOnly?.events).toEqual([{ offsetFrame: 0, kind: 'pattern', value: 9 }]);
    store.setEnvelopeEvent('sq2', 8, 'speed', 3);
    store.pasteEnvelopes('sq2', 0, patternOnly!);

    const sq2AtZero = store.getSnapshot().song.tracks.sq2.envelopeEvents;
    expect(sq2AtZero.find((e) => e.frame === 0 && e.kind === 'pattern')?.value).toBe(9);
    expect(sq2AtZero.find((e) => e.frame === 0 && e.kind === 'speed')?.value).toBe(8);
    expect(sq2AtZero.find((e) => e.frame === 8 && e.kind === 'speed')?.value).toBe(3);

    // Single Undo reverts the pattern-only paste cleanly
    expect(store.undo()).toBe(true);
    expect(
      store.getSnapshot().song.tracks.sq2.envelopeEvents.find(
        (e) => e.frame === 0 && e.kind === 'pattern',
      )?.value,
    ).toBe(1);
  });
});
