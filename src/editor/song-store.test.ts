import { describe, expect, it } from 'vitest';
import { createEmptySong, type StorageLike } from '../model/index.ts';
import { SongStore } from './index.ts';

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
});
