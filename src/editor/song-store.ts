import {
  CHANNEL_PITCH_RANGE,
  DEFAULT_STORAGE_KEY,
  compileSong,
  createLoopId,
  createNoteId,
  loadSongFromLocalStorage,
  removeRedundantSongData,
  saveSongToLocalStorage,
  validateFiniteLoops,
  type ChannelMode,
  type CompiledSong,
  type EnvelopeEventKind,
  type FiniteLoop,
  type RedundantDataCleanupStats,
  type Song,
  type SongLoop,
  type SongNote,
  type SquareChannelId,
  type SquareEnvelopeEvent,
  type StorageLike,
  type TempoEvent,
} from '../model/index.ts';
import type { ChannelId } from '../types/index.ts';
import { createDemoSong } from './demo-song.ts';

const MAX_UNDO_HISTORY = 100;

export const CHANNEL_MODE_GAIN: Readonly<Record<ChannelMode, number>> = {
  enabled: 1.0,
  dimmed: 0.25,
  disabled: 0.0,
};

export interface SongStoreSnapshot {
  readonly song: Song;
  readonly compiled: CompiledSong | null;
  readonly compileError: string | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
}

export type SongStoreListener = (snapshot: SongStoreSnapshot) => void;

export interface SongStoreOptions {
  readonly initialSong?: Song;
  readonly storageKey?: string;
  readonly storage?: StorageLike;
  readonly persistToStorage?: boolean;
}

/**
 * Pure reactive editor state store managing immutable Song edits, Undo/Redo,
 * live FF1 bytecode compilation, and automatic localStorage persistence.
 */
export class SongStore {
  private song: Song;
  private compiled: CompiledSong | null = null;
  private compileError: string | null = null;

  private readonly undoStack: Song[] = [];
  private readonly redoStack: Song[] = [];
  private readonly listeners = new Set<SongStoreListener>();

  private readonly storageKey: string;
  private readonly storage?: StorageLike;
  private readonly persistToStorage: boolean;

  constructor(options: SongStoreOptions = {}) {
    this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.storage = options.storage;
    this.persistToStorage = options.persistToStorage ?? true;

    const restored =
      options.initialSong ??
      (this.persistToStorage
        ? loadSongFromLocalStorage(this.storageKey, this.storage)
        : null);

    this.song = restored ?? createDemoSong();
    this.recompile();
  }

  getSnapshot(): SongStoreSnapshot {
    return {
      song: this.song,
      compiled: this.compiled,
      compileError: this.compileError,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
    };
  }

  subscribe(listener: SongStoreListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  replaceSong(nextSong: Song, recordUndo = true): void {
    this.commit(nextSong, recordUndo);
  }

  setTitle(title: string): void {
    this.commit({ ...this.song, title }, false, false);
  }

  setChannelMode(channel: ChannelId, mode: ChannelMode): void {
    if (this.song.channelModes[channel] === mode) return;
    this.commit(
      {
        ...this.song,
        channelModes: {
          ...this.song.channelModes,
          [channel]: mode,
        },
      },
      false,
      false,
    );
  }

  setBarFrames(barFrames: number): void {
    const clamped = Math.max(4, Math.min(1024, Math.round(barFrames)));
    if (clamped === this.song.barFrames) return;
    this.commit({ ...this.song, barFrames: clamped }, true, false);
  }

  setBarOffsetFrames(offsetFrames: number): void {
    const clamped = Math.max(0, Math.min(1024, Math.round(offsetFrames)));
    if (clamped === this.song.barOffsetFrames) return;
    this.commit({ ...this.song, barOffsetFrames: clamped }, true, false);
  }

  /**
   * Sets `barFrames` to the total frame span of a non-empty group of selected notes.
   * Returns the new bar length, or null if selection is empty.
   */
  setBarFramesFromSelection(selectedNotes: readonly SongNote[]): number | null {
    if (selectedNotes.length === 0) return null;
    let minStart = Infinity;
    let maxEnd = 0;
    for (const n of selectedNotes) {
      if (n.startFrame < minStart) minStart = n.startFrame;
      const end = n.startFrame + n.durationFrames;
      if (end > maxEnd) maxEnd = end;
    }
    const span = maxEnd - minStart;
    if (span <= 0) return null;
    this.setBarFrames(span);
    return this.song.barFrames;
  }

  setLoop(loop: SongLoop | null): string | null {
    if (loop !== null && (loop.startFrame < 0 || loop.endFrame <= loop.startFrame)) {
      return 'Invalid loop bounds: expected 0 <= startFrame < endFrame.';
    }
    const err = validateFiniteLoops(this.song.finiteLoops, loop);
    if (err) return err;
    this.commit({ ...this.song, loop }, true);
    return null;
  }

  /**
   * Adds or updates a song-wide finite loop ($D1-$D7).
   * Returns an error message string if the loop overlaps another finite loop or crosses $D0; otherwise null.
   */
  upsertFiniteLoop(
    loop: Omit<FiniteLoop, 'id'> & { readonly id?: string },
  ): string | null {
    const id = loop.id ?? createLoopId();
    const candidate: FiniteLoop = {
      id,
      startFrame: Math.max(0, Math.floor(loop.startFrame)),
      endFrame: Math.floor(loop.endFrame),
      repeatCount: Math.max(1, Math.min(7, Math.floor(loop.repeatCount))),
    };
    const next = [...this.song.finiteLoops.filter((fl) => fl.id !== id), candidate].sort(
      (a, b) => a.startFrame - b.startFrame,
    );
    const err = validateFiniteLoops(next, this.song.loop);
    if (err) return err;
    this.commit({ ...this.song, finiteLoops: next }, true);
    return null;
  }

  removeFiniteLoop(id: string): void {
    const next = this.song.finiteLoops.filter((fl) => fl.id !== id);
    if (next.length === this.song.finiteLoops.length) return;
    this.commit({ ...this.song, finiteLoops: next }, true);
  }

  setTempoEvent(frame: number, tempoIndex: number): void {
    const f = Math.max(0, Math.floor(frame));
    const t = Math.max(0, Math.min(5, Math.floor(tempoIndex)));
    const filtered = this.song.tempoEvents.filter((e) => e.frame !== f);
    const next: TempoEvent[] = [...filtered, { frame: f, tempoIndex: t }].sort(
      (a, b) => a.frame - b.frame,
    );
    this.commit({ ...this.song, tempoEvents: next }, true);
  }

  removeTempoEvent(frame: number): void {
    // Frame 0 tempo is pinned so every song always has an initial tempo.
    if (frame === 0) return;
    const next = this.song.tempoEvents.filter((e) => e.frame !== frame);
    if (next.length === this.song.tempoEvents.length) return;
    this.commit({ ...this.song, tempoEvents: next }, true);
  }

  setEnvelopeEvent(
    channel: SquareChannelId,
    frame: number,
    kind: EnvelopeEventKind,
    value: number,
  ): void {
    const f = Math.max(0, Math.floor(frame));
    const v = Math.max(0, Math.min(15, Math.floor(value)));
    const existing = this.song.tracks[channel].envelopeEvents;
    const filtered = existing.filter((e) => !(e.frame === f && e.kind === kind));
    const next: SquareEnvelopeEvent[] = [...filtered, { frame: f, kind, value: v }].sort(
      (a, b) => a.frame - b.frame,
    );
    this.commit(
      {
        ...this.song,
        tracks: {
          ...this.song.tracks,
          [channel]: {
            ...this.song.tracks[channel],
            envelopeEvents: next,
          },
        },
      },
      true,
    );
  }

  removeEnvelopeEvent(channel: SquareChannelId, frame: number, kind: EnvelopeEventKind): void {
    // Frame 0 defaults are pinned so Sq1/Sq2 always have an initial envelope.
    if (frame === 0) return;
    const existing = this.song.tracks[channel].envelopeEvents;
    const next = existing.filter((e) => !(e.frame === frame && e.kind === kind));
    if (next.length === existing.length) return;
    this.commit(
      {
        ...this.song,
        tracks: {
          ...this.song.tracks,
          [channel]: {
            ...this.song.tracks[channel],
            envelopeEvents: next,
          },
        },
      },
      true,
    );
  }

  /**
   * Inserts a note on `channel`, trimming or replacing any overlapping notes on
   * that same channel to preserve FF1 monophony. Returns the created note's id.
   */
  insertNote(
    channel: ChannelId,
    startFrame: number,
    durationFrames: number,
    pitch: number,
  ): string {
    const range = CHANNEL_PITCH_RANGE[channel];
    const clampedPitch = Math.max(range.min, Math.min(range.max, Math.round(pitch)));
    const start = Math.max(0, Math.floor(startFrame));
    const dur = Math.max(1, Math.floor(durationFrames));
    const id = createNoteId();
    const newNote: SongNote = { id, startFrame: start, durationFrames: dur, pitch: clampedPitch };

    const merged = mergeMonophonicNotes(this.song.tracks[channel].notes, [newNote]);
    this.commit(withChannelNotes(this.song, channel, merged), true);
    return id;
  }

  deleteNotes(channel: ChannelId, ids: ReadonlySet<string>): void {
    if (ids.size === 0) return;
    const prev = this.song.tracks[channel].notes;
    const next = prev.filter((n) => !ids.has(n.id));
    if (next.length === prev.length) return;
    this.commit(withChannelNotes(this.song, channel, next), true);
  }

  resizeNote(channel: ChannelId, id: string, newDurationFrames: number): void {
    const merged = computeResizedChannelNotes(
      this.song.tracks[channel].notes,
      id,
      newDurationFrames,
    );
    if (!merged) return;
    this.commit(withChannelNotes(this.song, channel, merged), true);
  }

  moveNotes(
    channel: ChannelId,
    ids: ReadonlySet<string>,
    deltaFrames: number,
    deltaPitch: number,
  ): void {
    const merged = computeMovedChannelNotes(
      this.song.tracks[channel].notes,
      channel,
      ids,
      deltaFrames,
      deltaPitch,
    );
    if (!merged) return;
    this.commit(withChannelNotes(this.song, channel, merged), true);
  }

  /**
   * Swaps all notes and envelope events (pattern + speed) between Square 1 and Square 2.
   */
  swapSquareChannels(): void {
    const { sq1, sq2 } = this.song.tracks;
    this.commit(
      {
        ...this.song,
        tracks: {
          ...this.song.tracks,
          sq1: sq2,
          sq2: sq1,
        },
      },
      true,
    );
  }

  /**
   * Removes redundant tempo/envelope events and cleanly combines contiguous identical-pitch
   * Triangle notes using the optimizer's rules as a single undoable step.
   */
  removeRedundantData(): RedundantDataCleanupStats {
    const { song: cleaned, stats } = removeRedundantSongData(this.song);
    if (stats.totalChanges > 0) {
      this.commit(cleaned, true);
    }
    return stats;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push(this.song);
    this.song = prev;
    this.afterMutation();
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push(this.song);
    this.song = next;
    this.afterMutation();
    return true;
  }

  private commit(nextSong: Song, recordUndo: boolean, needsRecompile = true): void {
    if (recordUndo) {
      this.undoStack.push(this.song);
      if (this.undoStack.length > MAX_UNDO_HISTORY) {
        this.undoStack.shift();
      }
      this.redoStack.length = 0;
    }
    this.song = nextSong;
    this.afterMutation(needsRecompile);
  }

  private afterMutation(needsRecompile = true): void {
    if (needsRecompile) {
      this.recompile();
    }
    if (this.persistToStorage) {
      saveSongToLocalStorage(this.song, this.storageKey, this.storage);
    }
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private recompile(): void {
    try {
      this.compiled = compileSong(this.song);
      this.compileError = null;
    } catch (err) {
      this.compiled = null;
      this.compileError = err instanceof Error ? err.message : String(err);
    }
  }
}

function withChannelNotes(song: Song, channel: ChannelId, notes: readonly SongNote[]): Song {
  if (channel === 'tri') {
    return {
      ...song,
      tracks: {
        ...song.tracks,
        tri: { notes },
      },
    };
  }
  return {
    ...song,
    tracks: {
      ...song.tracks,
      [channel]: {
        ...song.tracks[channel],
        notes,
      },
    },
  };
}

/**
 * Pure preview/transform for moving `ids` by `(deltaFrames, deltaPitch)` on `channel`,
 * clamping to channel bounds and applying FF1 monophonic overlap rules.
 * Returns null if the clamped delta is (0, 0) or no selected notes exist.
 */
export function computeMovedChannelNotes(
  notes: readonly SongNote[],
  channel: ChannelId,
  ids: ReadonlySet<string>,
  deltaFrames: number,
  deltaPitch: number,
): SongNote[] | null {
  if (ids.size === 0 || (deltaFrames === 0 && deltaPitch === 0)) return null;
  const selected = notes.filter((n) => ids.has(n.id));
  if (selected.length === 0) return null;

  const range = CHANNEL_PITCH_RANGE[channel];

  // Clamp deltas so no note in the selection leaves [0, ∞) or channel pitch range.
  let clampedDf = Math.round(deltaFrames);
  let clampedDp = Math.round(deltaPitch);
  for (const n of selected) {
    if (n.startFrame + clampedDf < 0) clampedDf = -n.startFrame;
    if (n.pitch + clampedDp < range.min) clampedDp = range.min - n.pitch;
    if (n.pitch + clampedDp > range.max) clampedDp = range.max - n.pitch;
  }

  if (clampedDf === 0 && clampedDp === 0) return null;

  const moved = selected.map((n) => ({
    ...n,
    startFrame: n.startFrame + clampedDf,
    pitch: n.pitch + clampedDp,
  }));
  const stationary = notes.filter((n) => !ids.has(n.id));
  return mergeMonophonicNotes(stationary, moved);
}

/**
 * Pure preview/transform for resizing note `id` to `newDurationFrames`,
 * applying FF1 monophonic overlap rules. Returns null if unchanged.
 */
export function computeResizedChannelNotes(
  notes: readonly SongNote[],
  id: string,
  newDurationFrames: number,
): SongNote[] | null {
  const dur = Math.max(1, Math.floor(newDurationFrames));
  const target = notes.find((n) => n.id === id);
  if (!target || target.durationFrames === dur) return null;

  const updated: SongNote = { ...target, durationFrames: dur };
  const others = notes.filter((n) => n.id !== id);
  return mergeMonophonicNotes(others, [updated]);
}

/**
 * Merges incoming notes into existing monophonic notes on a single channel,
 * trimming or removing any existing notes overlapped by incoming notes.
 */
export function mergeMonophonicNotes(
  existing: readonly SongNote[],
  incoming: readonly SongNote[],
): SongNote[] {
  let kept = existing.slice();

  for (const inc of incoming) {
    const incStart = inc.startFrame;
    const incEnd = inc.startFrame + inc.durationFrames;
    const nextKept: SongNote[] = [];

    for (const ex of kept) {
      const exStart = ex.startFrame;
      const exEnd = ex.startFrame + ex.durationFrames;

      if (exEnd <= incStart || exStart >= incEnd) {
        // Completely non-overlapping
        nextKept.push(ex);
      } else if (exStart < incStart) {
        // Existing starts before incoming -> trim its tail at incStart
        nextKept.push({ ...ex, durationFrames: incStart - exStart });
      }
      // Otherwise existing starts inside [incStart, incEnd) -> replaced by incoming
    }

    nextKept.push(inc);
    kept = nextKept;
  }

  kept.sort((a, b) => a.startFrame - b.startFrame);
  return kept;
}
