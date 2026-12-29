import {
  CHANNEL_PITCH_RANGE,
  DEFAULT_STORAGE_KEY,
  clampBarFrames,
  clampBarOffsetFrames,
  clampBarSubdivisions,
  compileSong,
  createLoopId,
  createNoteId,
  getBarSectionAtFrame,
  loadSongFromLocalStorage,
  normalizeBarEvents,
  normalizeBeatUnit,
  removeRedundantSongData,
  saveSongToLocalStorage,
  validateFiniteLoops,
  type BarChangeEvent,
  type BeatUnit,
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
  type SquareTrackModel,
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

export interface CopiedNote {
  /** Frame offset relative to the earliest copied note (>= 0). */
  readonly offsetFrame: number;
  readonly durationFrames: number;
  readonly pitch: number;
}

export interface CopiedEnvelopeEvent {
  /** Frame offset relative to the earliest selected note's startFrame (>= 0). */
  readonly offsetFrame: number;
  readonly kind: EnvelopeEventKind;
  readonly value: number;
}

export interface CopiedEnvelopeRange {
  readonly offsetStart: number;
  readonly offsetEnd: number;
}

export interface CopiedEnvelopes {
  readonly events: readonly CopiedEnvelopeEvent[];
  /** Relative frame intervals covered by the source selection (excluding unselected notes). */
  readonly ranges: readonly CopiedEnvelopeRange[];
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
  private batchDepth = 0;
  private batchStartSong: Song | null = null;
  private batchRecordUndo = false;
  private batchNeedsRecompile = false;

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

  private commitBarEvents(nextEvents: readonly BarChangeEvent[]): void {
    const normalized = normalizeBarEvents(
      nextEvents,
      this.song.barFrames,
      this.song.barOffsetFrames,
      this.song.beatDivisions,
    );
    const root = normalized[0];
    this.commit(
      {
        ...this.song,
        barFrames: root.barFrames,
        barOffsetFrames: root.offsetFrames,
        beatDivisions: root.subdivisions,
        barEvents: normalized,
      },
      true,
      false,
    );
  }

  /** Inserts or updates a bar-line section starting at `frame`. */
  setBarEvent(
    frame: number,
    barFrames: number,
    offsetFrames: number,
    subdivisions: number,
    beatUnit: BeatUnit = 4,
  ): void {
    const f = Math.max(0, Math.floor(frame));
    const nextEvent: BarChangeEvent = {
      frame: f,
      barFrames: clampBarFrames(barFrames),
      offsetFrames: clampBarOffsetFrames(offsetFrames),
      subdivisions: clampBarSubdivisions(subdivisions),
      beatUnit: normalizeBeatUnit(beatUnit),
    };
    const existing = this.song.barEvents.find((e) => e.frame === f);
    if (
      existing &&
      existing.barFrames === nextEvent.barFrames &&
      existing.offsetFrames === nextEvent.offsetFrames &&
      existing.subdivisions === nextEvent.subdivisions &&
      existing.beatUnit === nextEvent.beatUnit
    ) {
      return;
    }
    const filtered = this.song.barEvents.filter((e) => e.frame !== f);
    this.commitBarEvents([...filtered, nextEvent]);
  }

  /** Removes a mid-song bar-line change event at `frame` (frame 0 is pinned). */
  removeBarEvent(frame: number): void {
    if (frame <= 0) return;
    const next = this.song.barEvents.filter((e) => e.frame !== frame);
    if (next.length === this.song.barEvents.length) return;
    this.commitBarEvents(next);
  }

  /** Updates the bar length of whichever bar section governs `atFrame` (default frame 0). */
  setBarFrames(barFrames: number, atFrame = 0): void {
    const sec = getBarSectionAtFrame(this.song.barEvents, atFrame);
    const clamped = clampBarFrames(barFrames);
    if (clamped === sec.barFrames) return;
    this.setBarEvent(sec.frame, clamped, sec.offsetFrames, sec.subdivisions, sec.beatUnit);
  }

  /** Updates the free-time / pickup offset of whichever bar section governs `atFrame` (default frame 0). */
  setBarOffsetFrames(offsetFrames: number, atFrame = 0): void {
    const sec = getBarSectionAtFrame(this.song.barEvents, atFrame);
    const clamped = clampBarOffsetFrames(offsetFrames);
    if (clamped === sec.offsetFrames) return;
    this.setBarEvent(sec.frame, sec.barFrames, clamped, sec.subdivisions, sec.beatUnit);
  }

  /** Updates the beat count (time signature top number) of whichever bar section governs `atFrame`. */
  setBarSubdivisions(subdivisions: number, atFrame = 0): void {
    const sec = getBarSectionAtFrame(this.song.barEvents, atFrame);
    const clamped = clampBarSubdivisions(subdivisions);
    if (clamped === sec.subdivisions) return;
    this.setBarEvent(sec.frame, sec.barFrames, sec.offsetFrames, clamped, sec.beatUnit);
  }

  /** Updates the beat note value (time signature bottom number: 2/4/8/16) of whichever bar section governs `atFrame`. */
  setBarBeatUnit(beatUnit: number, atFrame = 0): void {
    const sec = getBarSectionAtFrame(this.song.barEvents, atFrame);
    const normalized = normalizeBeatUnit(beatUnit);
    if (normalized === sec.beatUnit) return;
    this.setBarEvent(sec.frame, sec.barFrames, sec.offsetFrames, sec.subdivisions, normalized);
  }

  /**
   * Sets `barFrames` for the bar section governing `atFrame` to the total frame span of
   * a non-empty group of selected notes. Returns the new bar length, or null if empty.
   */
  setBarFramesFromSelection(selectedNotes: readonly SongNote[], atFrame = 0): number | null {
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
    this.setBarFrames(span, atFrame);
    return getBarSectionAtFrame(this.song.barEvents, atFrame).barFrames;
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

  /**
   * Pastes copied notes onto `channel` starting at `targetStartFrame`, clamping pitches
   * to the target channel's valid range and enforcing FF1 monophony as a single undo step.
   * Returns the IDs of the newly pasted notes.
   */
  pasteNotes(
    channel: ChannelId,
    targetStartFrame: number,
    clipboard: readonly CopiedNote[],
  ): string[] {
    if (clipboard.length === 0) return [];
    const baseFrame = Math.max(0, Math.floor(targetStartFrame));
    const range = CHANNEL_PITCH_RANGE[channel];
    const incoming: SongNote[] = clipboard.map((item) => ({
      id: createNoteId(),
      startFrame: baseFrame + Math.max(0, Math.floor(item.offsetFrame)),
      durationFrames: Math.max(1, Math.floor(item.durationFrames)),
      pitch: Math.max(range.min, Math.min(range.max, Math.round(item.pitch))),
    }));

    const merged = mergeMonophonicNotes(this.song.tracks[channel].notes, incoming);
    this.commit(withChannelNotes(this.song, channel, merged), true);
    return incoming.map((n) => n.id);
  }

  /**
   * Pastes copied envelope changes onto Square `channel` starting at `targetStartFrame`
   * as a single undoable step. Replaces existing non-zero envelope events of the copied
   * kind(s) within the pasted selection ranges while preserving frame-0 pinned defaults
   * (updating their values if a pasted event lands on frame 0).
   * Returns the number of pasted envelope events.
   */
  pasteEnvelopes(
    channel: SquareChannelId,
    targetStartFrame: number,
    clipboard: CopiedEnvelopes,
  ): number {
    if (clipboard.events.length === 0) return 0;
    const baseFrame = Math.max(0, Math.floor(targetStartFrame));
    const copiedKinds = new Set<EnvelopeEventKind>(clipboard.events.map((e) => e.kind));

    const incoming: SquareEnvelopeEvent[] = clipboard.events.map((item) => ({
      frame: baseFrame + Math.max(0, Math.floor(item.offsetFrame)),
      kind: item.kind,
      value: Math.max(0, Math.min(15, Math.floor(item.value))),
    }));
    const incomingKeys = new Set(incoming.map((e) => `${e.frame}:${e.kind}`));

    const existing = this.song.tracks[channel].envelopeEvents;
    const kept = existing.filter((ev) => {
      if (incomingKeys.has(`${ev.frame}:${ev.kind}`)) return false;
      if (
        ev.frame > 0 &&
        copiedKinds.has(ev.kind) &&
        clipboard.ranges.some(
          (r) => ev.frame >= baseFrame + r.offsetStart && ev.frame < baseFrame + r.offsetEnd,
        )
      ) {
        return false;
      }
      return true;
    });

    const next: SquareEnvelopeEvent[] = [...kept, ...incoming].sort(
      (a, b) => a.frame - b.frame || (a.kind === b.kind ? 0 : a.kind === 'pattern' ? -1 : 1),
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
    return incoming.length;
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

  /**
   * Resizes one or more notes on `channel` according to `durationById` in a single undoable step,
   * preserving chronological onsets and FF1 monophony.
   */
  resizeNotes(channel: ChannelId, durationById: ReadonlyMap<string, number>): void {
    const merged = computeResizedNotesMap(this.song.tracks[channel].notes, durationById);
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

  /**
   * Inserts `deltaFrames` of silence immediately before `atFrame` across all channels,
   * shifting notes, tempo/envelope/bar events at or after `atFrame` forward by `deltaFrames`
   * and adjusting loop bounds cleanly in a single undoable step.
   */
  insertSilence(atFrame: number, deltaFrames: number): void {
    const delta = Math.floor(deltaFrames);
    if (delta <= 0) return;
    const next = insertSilenceInSong(this.song, atFrame, delta);
    this.commit(next, true);
  }

  /**
   * Executes multiple store mutations as a single atomic Undo step,
   * recompiling, persisting, and notifying listeners once at the end.
   * If `fn` throws, reverts the song to its pre-batch state.
   */
  batch<T>(fn: () => T): T {
    const isOuter = this.batchDepth === 0;
    if (isOuter) {
      this.batchStartSong = this.song;
      this.batchRecordUndo = false;
      this.batchNeedsRecompile = false;
    }
    this.batchDepth++;
    try {
      const result = fn();
      this.batchDepth--;
      if (isOuter) {
        const before = this.batchStartSong!;
        this.batchStartSong = null;
        if (this.song !== before) {
          if (this.batchRecordUndo) {
            this.undoStack.push(before);
            if (this.undoStack.length > MAX_UNDO_HISTORY) {
              this.undoStack.shift();
            }
            this.redoStack.length = 0;
          }
          this.afterMutation(this.batchNeedsRecompile);
        }
      }
      return result;
    } catch (err) {
      this.batchDepth--;
      if (isOuter && this.batchStartSong !== null) {
        this.song = this.batchStartSong;
        this.batchStartSong = null;
      }
      throw err;
    }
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
    if (this.batchDepth > 0) {
      this.song = nextSong;
      if (recordUndo) this.batchRecordUndo = true;
      if (needsRecompile) this.batchNeedsRecompile = true;
      return;
    }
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
 * Pure transform that inserts `deltaFrames` of silence immediately before `atFrame`
 * across all 3 channels:
 * - Notes starting at `>= atFrame` shift forward by `+deltaFrames`.
 * - Any note straddling `atFrame` (`start < atFrame < end`) is trimmed at `atFrame` so the
 *   inserted region `[atFrame, atFrame + deltaFrames)` is silent.
 * - Non-zero tempo, envelope, and bar-change events at `>= atFrame` shift forward by `+deltaFrames`
 *   (frame-0 pinned defaults remain at frame 0).
 * - Infinite and finite loop bounds shift forward if starting at `>= atFrame`, or expand their
 *   `endFrame` by `+deltaFrames` if `atFrame` falls inside `(startFrame, endFrame)`.
 */
export function insertSilenceInSong(song: Song, atFrame: number, deltaFrames: number): Song {
  const cut = Math.max(0, Math.floor(atFrame));
  const delta = Math.max(0, Math.floor(deltaFrames));
  if (delta === 0) return song;

  const shiftNotes = (notes: readonly SongNote[]): SongNote[] =>
    notes.map((n) => {
      if (n.startFrame >= cut) {
        return { ...n, startFrame: n.startFrame + delta };
      }
      if (n.startFrame + n.durationFrames > cut) {
        return { ...n, durationFrames: cut - n.startFrame };
      }
      return n;
    });

  const shiftEnvEvents = (events: readonly SquareEnvelopeEvent[]): SquareEnvelopeEvent[] =>
    events
      .map((ev) => (ev.frame > 0 && ev.frame >= cut ? { ...ev, frame: ev.frame + delta } : ev))
      .sort((a, b) => a.frame - b.frame);

  const shiftRange = <T extends { readonly startFrame: number; readonly endFrame: number }>(
    r: T,
  ): T => {
    if (r.startFrame >= cut) {
      return { ...r, startFrame: r.startFrame + delta, endFrame: r.endFrame + delta };
    }
    if (r.endFrame > cut) {
      return { ...r, endFrame: r.endFrame + delta };
    }
    return r;
  };

  const tempoEvents: TempoEvent[] = song.tempoEvents
    .map((ev) => (ev.frame > 0 && ev.frame >= cut ? { ...ev, frame: ev.frame + delta } : ev))
    .sort((a, b) => a.frame - b.frame);

  const barEvents: BarChangeEvent[] = song.barEvents
    .map((ev) => (ev.frame > 0 && ev.frame >= cut ? { ...ev, frame: ev.frame + delta } : ev))
    .sort((a, b) => a.frame - b.frame);

  return {
    ...song,
    barEvents,
    tempoEvents,
    loop: song.loop ? shiftRange(song.loop) : null,
    finiteLoops: song.finiteLoops.map(shiftRange),
    tracks: {
      sq1: {
        notes: shiftNotes(song.tracks.sq1.notes),
        envelopeEvents: shiftEnvEvents(song.tracks.sq1.envelopeEvents),
      },
      sq2: {
        notes: shiftNotes(song.tracks.sq2.notes),
        envelopeEvents: shiftEnvEvents(song.tracks.sq2.envelopeEvents),
      },
      tri: {
        notes: shiftNotes(song.tracks.tri.notes),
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
  return computeResizedNotesMap(notes, new Map([[id, newDurationFrames]]));
}

/**
 * Pure preview/transform for resizing one or more notes on a channel using `durationById`.
 * Processes resized notes in chronological order so later selected notes keep their onsets
 * (trimming earlier lengthened notes instead of being deleted by them). Returns null if unchanged.
 */
export function computeResizedNotesMap(
  notes: readonly SongNote[],
  durationById: ReadonlyMap<string, number>,
): SongNote[] | null {
  if (durationById.size === 0) return null;

  let changed = false;
  const resized: SongNote[] = [];
  const stationary: SongNote[] = [];

  for (const n of notes) {
    const targetDur = durationById.get(n.id);
    if (targetDur !== undefined) {
      const dur = Math.max(1, Math.floor(targetDur));
      if (dur !== n.durationFrames) changed = true;
      resized.push({ ...n, durationFrames: dur });
    } else {
      stationary.push(n);
    }
  }

  if (!changed || resized.length === 0) return null;
  resized.sort((a, b) => a.startFrame - b.startFrame);
  return mergeMonophonicNotes(stationary, resized);
}

/**
 * Extracts all envelope changes belonging to `selectedIds` on a Square channel,
 * with offsets anchored to the earliest selected note's `startFrame`.
 * Events occurring during unselected notes between discontiguous selected notes
 * are excluded; events during rests between selected notes are included.
 * Returns null if no selected notes exist or no envelope changes fall in their span.
 */
export function extractSelectedEnvelopes(
  track: SquareTrackModel,
  selectedIds: ReadonlySet<string>,
): CopiedEnvelopes | null {
  if (selectedIds.size === 0) return null;

  const selected: SongNote[] = [];
  const unselected: SongNote[] = [];
  for (const n of track.notes) {
    if (selectedIds.has(n.id)) selected.push(n);
    else unselected.push(n);
  }
  if (selected.length === 0) return null;

  let minStart = Infinity;
  let maxEnd = 0;
  for (const n of selected) {
    if (n.startFrame < minStart) minStart = n.startFrame;
    const end = n.startFrame + n.durationFrames;
    if (end > maxEnd) maxEnd = end;
  }
  if (maxEnd <= minStart) return null;

  const blocking = unselected
    .filter((u) => u.startFrame < maxEnd && u.startFrame + u.durationFrames > minStart)
    .sort((a, b) => a.startFrame - b.startFrame);

  const ranges: CopiedEnvelopeRange[] = [];
  let cursor = minStart;
  for (const u of blocking) {
    const uStart = Math.max(minStart, u.startFrame);
    const uEnd = Math.min(maxEnd, u.startFrame + u.durationFrames);
    if (uStart > cursor) {
      ranges.push({ offsetStart: cursor - minStart, offsetEnd: uStart - minStart });
    }
    if (uEnd > cursor) cursor = uEnd;
  }
  if (cursor < maxEnd) {
    ranges.push({ offsetStart: cursor - minStart, offsetEnd: maxEnd - minStart });
  }
  if (ranges.length === 0) return null;

  const events: CopiedEnvelopeEvent[] = [];
  for (const ev of track.envelopeEvents) {
    const rel = ev.frame - minStart;
    if (rel < 0) continue;
    if (ranges.some((r) => rel >= r.offsetStart && rel < r.offsetEnd)) {
      events.push({
        offsetFrame: rel,
        kind: ev.kind,
        value: ev.value,
      });
    }
  }
  if (events.length === 0) return null;

  return { events, ranges };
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
