import { describe, expect, it } from 'vitest';
import { createEmptySong, type StorageLike } from '../model/index.ts';
import { SongStore, computeMovedChannelNotes } from './index.ts';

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
});
