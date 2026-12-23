import type { ChannelId } from '../types/index.ts';
import { normalizeBarEvents, normalizeBeatUnit } from './bar-grid.ts';
import { compileSong } from './compiler.ts';
import {
  SONG_SCHEMA_VERSION,
  createLoopId,
  createNoteId,
  isPitchInRange,
  type BarChangeEvent,
  type ChannelMode,
  type FiniteLoop,
  type Song,
  type SongLoop,
  type SongNote,
  type SquareEnvelopeEvent,
  type TempoEvent,
} from './song-types.ts';

export const DEFAULT_STORAGE_KEY = 'magicallute:current-song';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class SongParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SongParseError';
  }
}

/**
 * 5-byte FF1 silent loop (`$FE $C0 $D0 $01 $00`) normalized to base `$0000`.
 * Emitted for empty channels inside `compiled` so every channel is directly safe
 * for FF1 Bank 0D / FF1Randomizer without special-case empty-channel handling.
 */
export const SILENT_LOOP_HEX_AT_ZERO = 'FEC0D00100';

export interface SerializedCompiledSong {
  /** Base address ($0000) that all $D0-$D7 loop pointers in `sq1`/`sq2`/`tri` are relative to. */
  readonly baseAddress: 0;
  readonly sq1: string;
  readonly sq2: string;
  readonly tri: string;
}

export interface SerializeSongOptions {
  /**
   * When true (default), embeds optimized 0-based FF1 bytecode under `compiled`
   * (omitted gracefully if the song currently has a compile error).
   * Pass `false` for fast auto-save writes (e.g. localStorage).
   */
  readonly includeCompiled?: boolean;
}

function stripRuntimeIds(song: Song) {
  const stripNotes = (notes: readonly SongNote[]) =>
    notes.map(({ startFrame, durationFrames, pitch }) => ({
      startFrame,
      durationFrames,
      pitch,
    }));

  return {
    version: song.version,
    title: song.title,
    barFrames: song.barFrames,
    barOffsetFrames: song.barOffsetFrames,
    beatDivisions: song.beatDivisions,
    barEvents: song.barEvents,
    channelModes: song.channelModes,
    tempoEvents: song.tempoEvents,
    finiteLoops: song.finiteLoops.map(({ startFrame, endFrame, repeatCount }) => ({
      startFrame,
      endFrame,
      repeatCount,
    })),
    loop: song.loop,
    tracks: {
      sq1: {
        notes: stripNotes(song.tracks.sq1.notes),
        envelopeEvents: song.tracks.sq1.envelopeEvents,
      },
      sq2: {
        notes: stripNotes(song.tracks.sq2.notes),
        envelopeEvents: song.tracks.sq2.envelopeEvents,
      },
      tri: {
        notes: stripNotes(song.tracks.tri.notes),
      },
    },
  };
}

export function serializeSong(song: Song, options: SerializeSongOptions = {}): string {
  const { tracks, ...header } = stripRuntimeIds(song);
  const includeCompiled = options.includeCompiled ?? true;
  if (!includeCompiled) {
    return JSON.stringify({ ...header, tracks }, null, 2);
  }

  let compiled: SerializedCompiledSong | undefined;
  try {
    const result = compileSong(song, {
      targetBases: { sq1: 0, sq2: 0, tri: 0 },
      optimize: true,
    });
    compiled = {
      baseAddress: 0,
      sq1: result.hex.sq1 || SILENT_LOOP_HEX_AT_ZERO,
      sq2: result.hex.sq2 || SILENT_LOOP_HEX_AT_ZERO,
      tri: result.hex.tri || SILENT_LOOP_HEX_AT_ZERO,
    };
  } catch {
    // Allow saving work-in-progress projects even when they currently have compile errors.
  }

  if (!compiled) {
    return JSON.stringify({ ...header, tracks }, null, 2);
  }

  return JSON.stringify({ ...header, compiled, tracks }, null, 2);
}

export function deserializeSong(json: string): Song {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    throw new SongParseError(
      `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isRecord(raw)) {
    throw new SongParseError('Song JSON must be an object.');
  }

  if (raw.version !== SONG_SCHEMA_VERSION) {
    throw new SongParseError(
      `Unsupported song schema version: ${String(raw.version)} (expected ${SONG_SCHEMA_VERSION}).`,
    );
  }

  const title = typeof raw.title === 'string' ? raw.title : 'Untitled FF1 Song';
  const legacyBarFrames = parsePositiveInt(raw.barFrames, 'barFrames', 64);
  const legacyBarOffset = parseNonNegativeInt(raw.barOffsetFrames, 'barOffsetFrames', 0);
  const legacyBeatDivisions = parsePositiveInt(raw.beatDivisions, 'beatDivisions', 4);
  const barEvents = parseBarEvents(
    raw.barEvents,
    legacyBarFrames,
    legacyBarOffset,
    legacyBeatDivisions,
  );
  const barFrames = barEvents[0].barFrames;
  const barOffsetFrames = barEvents[0].offsetFrames;
  const beatDivisions = barEvents[0].subdivisions;
  const channelModes = parseChannelModes(raw.channelModes);
  const tempoEvents = parseTempoEvents(raw.tempoEvents);
  const finiteLoops = parseFiniteLoops(raw.finiteLoops);
  const loop = parseLoop(raw.loop);

  if (!isRecord(raw.tracks)) {
    throw new SongParseError('Missing "tracks" object.');
  }

  const sq1Raw = isRecord(raw.tracks.sq1) ? raw.tracks.sq1 : {};
  const sq2Raw = isRecord(raw.tracks.sq2) ? raw.tracks.sq2 : {};
  const triRaw = isRecord(raw.tracks.tri) ? raw.tracks.tri : {};
  const seenNoteIds = new Set<string>();

  return {
    version: SONG_SCHEMA_VERSION,
    title,
    barFrames,
    barOffsetFrames,
    beatDivisions,
    barEvents,
    channelModes,
    tempoEvents,
    finiteLoops,
    loop,
    tracks: {
      sq1: {
        notes: parseNotes(sq1Raw.notes, 'sq1', seenNoteIds),
        envelopeEvents: parseEnvelopeEvents(sq1Raw.envelopeEvents, 'sq1'),
      },
      sq2: {
        notes: parseNotes(sq2Raw.notes, 'sq2', seenNoteIds),
        envelopeEvents: parseEnvelopeEvents(sq2Raw.envelopeEvents, 'sq2'),
      },
      tri: {
        notes: parseNotes(triRaw.notes, 'tri', seenNoteIds),
      },
    },
  };
}

export function saveSongToLocalStorage(
  song: Song,
  key: string = DEFAULT_STORAGE_KEY,
  storage?: StorageLike,
): boolean {
  const target = storage ?? getBrowserLocalStorage();
  if (!target) return false;

  try {
    target.setItem(key, serializeSong(song, { includeCompiled: false }));
    return true;
  } catch {
    return false;
  }
}

export function loadSongFromLocalStorage(
  key: string = DEFAULT_STORAGE_KEY,
  storage?: StorageLike,
): Song | null {
  const target = storage ?? getBrowserLocalStorage();
  if (!target) return null;

  try {
    const saved = target.getItem(key);
    if (!saved) return null;
    return deserializeSong(saved);
  } catch {
    return null;
  }
}

export function clearSongFromLocalStorage(
  key: string = DEFAULT_STORAGE_KEY,
  storage?: StorageLike,
): void {
  const target = storage ?? getBrowserLocalStorage();
  if (!target) return;

  try {
    target.removeItem(key);
  } catch {
    // Ignore storage removal errors in restricted browser contexts.
  }
}

function getBrowserLocalStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage;
    }
  } catch {
    // Accessing localStorage can throw in restricted contexts.
  }
  return null;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function parsePositiveInt(val: unknown, name: string, fallback: number): number {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
    throw new SongParseError(`"${name}" must be a positive integer.`);
  }
  return val;
}

function parseNonNegativeInt(val: unknown, name: string, fallback: number): number {
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new SongParseError(`"${name}" must be a non-negative integer.`);
  }
  return val;
}

function parseChannelMode(val: unknown): ChannelMode {
  if (val === 'enabled' || val === 'dimmed' || val === 'disabled') {
    return val;
  }
  return 'enabled';
}

function parseChannelModes(raw: unknown): Record<ChannelId, ChannelMode> {
  if (!isRecord(raw)) {
    return { sq1: 'enabled', sq2: 'enabled', tri: 'enabled' };
  }
  return {
    sq1: parseChannelMode(raw.sq1),
    sq2: parseChannelMode(raw.sq2),
    tri: parseChannelMode(raw.tri),
  };
}

function parseBarEvents(
  raw: unknown,
  fallbackBarFrames: number,
  fallbackOffsetFrames: number,
  fallbackSubdivisions: number,
): BarChangeEvent[] {
  if (raw === undefined || raw === null) {
    return normalizeBarEvents([], fallbackBarFrames, fallbackOffsetFrames, fallbackSubdivisions);
  }
  if (!Array.isArray(raw)) {
    throw new SongParseError('"barEvents" must be an array.');
  }

  const parsed: BarChangeEvent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new SongParseError('Each bar event must be an object.');
    }
    const frame = parseNonNegativeInt(item.frame, 'barEvents[].frame', 0);
    const barFrames = parsePositiveInt(item.barFrames, 'barEvents[].barFrames', fallbackBarFrames);
    const offsetFrames = parseNonNegativeInt(
      item.offsetFrames,
      'barEvents[].offsetFrames',
      0,
    );
    const subdivisions = parsePositiveInt(
      item.subdivisions,
      'barEvents[].subdivisions',
      fallbackSubdivisions,
    );
    const beatUnit = normalizeBeatUnit(
      typeof item.beatUnit === 'number' ? item.beatUnit : 4,
    );
    parsed.push({ frame, barFrames, offsetFrames, subdivisions, beatUnit });
  }

  return normalizeBarEvents(parsed, fallbackBarFrames, fallbackOffsetFrames, fallbackSubdivisions);
}

function parseTempoEvents(raw: unknown): TempoEvent[] {
  if (!Array.isArray(raw)) {
    throw new SongParseError('"tempoEvents" must be an array.');
  }

  const parsed: TempoEvent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new SongParseError('Each tempo event must be an object.');
    }
    const frame = item.frame;
    const tempoIndex = item.tempoIndex;
    if (typeof frame !== 'number' || !Number.isInteger(frame) || frame < 0) {
      throw new SongParseError('Tempo event "frame" must be a non-negative integer.');
    }
    if (
      typeof tempoIndex !== 'number' ||
      !Number.isInteger(tempoIndex) ||
      tempoIndex < 0 ||
      tempoIndex > 5
    ) {
      throw new SongParseError('Tempo event "tempoIndex" must be an integer in 0..5.');
    }
    parsed.push({ frame, tempoIndex });
  }

  parsed.sort((a, b) => a.frame - b.frame);
  if (parsed.length === 0 || parsed[0].frame !== 0) {
    parsed.unshift({ frame: 0, tempoIndex: 5 });
  }
  return parsed;
}

function parseFiniteLoops(raw: unknown): FiniteLoop[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new SongParseError('"finiteLoops" must be an array.');
  }

  const loops: FiniteLoop[] = [];
  const seenLoopIds = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new SongParseError('Each finite loop must be an object.');
    }
    const { startFrame, endFrame, repeatCount } = item;
    let id = typeof item.id === 'string' && item.id.length > 0 ? item.id : createLoopId();
    while (seenLoopIds.has(id)) {
      id = createLoopId();
    }
    seenLoopIds.add(id);
    if (
      typeof startFrame !== 'number' ||
      !Number.isInteger(startFrame) ||
      startFrame < 0 ||
      typeof endFrame !== 'number' ||
      !Number.isInteger(endFrame) ||
      endFrame <= startFrame
    ) {
      throw new SongParseError('Invalid finite loop bounds: expected 0 <= startFrame < endFrame.');
    }
    if (
      typeof repeatCount !== 'number' ||
      !Number.isInteger(repeatCount) ||
      repeatCount < 1 ||
      repeatCount > 7
    ) {
      throw new SongParseError('Finite loop "repeatCount" must be an integer in 1..7.');
    }
    loops.push({ id, startFrame, endFrame, repeatCount });
  }

  loops.sort((a, b) => a.startFrame - b.startFrame);
  return loops;
}

function parseLoop(raw: unknown): SongLoop | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) {
    throw new SongParseError('"loop" must be null or { startFrame, endFrame }.');
  }
  const { startFrame, endFrame } = raw;
  if (
    typeof startFrame !== 'number' ||
    !Number.isInteger(startFrame) ||
    startFrame < 0 ||
    typeof endFrame !== 'number' ||
    !Number.isInteger(endFrame) ||
    endFrame <= startFrame
  ) {
    throw new SongParseError('Invalid loop bounds: expected 0 <= startFrame < endFrame.');
  }
  return { startFrame, endFrame };
}

function parseNotes(raw: unknown, channel: ChannelId, seenIds: Set<string>): SongNote[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new SongParseError(`"${channel}.notes" must be an array.`);
  }

  const notes: SongNote[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new SongParseError(`Each note in "${channel}" must be an object.`);
    }
    const startFrame = item.startFrame;
    const durationFrames = item.durationFrames;
    const pitch = item.pitch;
    let id = typeof item.id === 'string' && item.id.length > 0 ? item.id : createNoteId();
    while (seenIds.has(id)) {
      id = createNoteId();
    }
    seenIds.add(id);

    if (typeof startFrame !== 'number' || !Number.isInteger(startFrame) || startFrame < 0) {
      throw new SongParseError(`Note "startFrame" in "${channel}" must be a non-negative integer.`);
    }
    if (
      typeof durationFrames !== 'number' ||
      !Number.isInteger(durationFrames) ||
      durationFrames <= 0
    ) {
      throw new SongParseError(`Note "durationFrames" in "${channel}" must be a positive integer.`);
    }
    if (typeof pitch !== 'number' || !isPitchInRange(channel, pitch)) {
      throw new SongParseError(
        `Note "pitch" (${String(pitch)}) in "${channel}" is outside the channel's playable range.`,
      );
    }
    notes.push({ id, startFrame, durationFrames, pitch });
  }

  notes.sort((a, b) => a.startFrame - b.startFrame);
  return notes;
}

function parseEnvelopeEvents(raw: unknown, channel: ChannelId): SquareEnvelopeEvent[] {
  if (raw === undefined) {
    return [
      { frame: 0, kind: 'pattern', value: 0 },
      { frame: 0, kind: 'speed', value: 8 },
    ];
  }
  if (!Array.isArray(raw)) {
    throw new SongParseError(`"${channel}.envelopeEvents" must be an array.`);
  }

  const events: SquareEnvelopeEvent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new SongParseError(`Each envelope event in "${channel}" must be an object.`);
    }
    const { frame, kind, value } = item;
    if (typeof frame !== 'number' || !Number.isInteger(frame) || frame < 0) {
      throw new SongParseError(`Envelope event "frame" in "${channel}" must be >= 0.`);
    }
    if (kind !== 'pattern' && kind !== 'speed') {
      throw new SongParseError(`Envelope event "kind" must be "pattern" or "speed".`);
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 15) {
      throw new SongParseError(`Envelope event "value" must be an integer in 0..15.`);
    }
    events.push({ frame, kind, value });
  }

  events.sort((a, b) => a.frame - b.frame);
  if (!events.some((e) => e.frame === 0 && e.kind === 'pattern')) {
    events.unshift({ frame: 0, kind: 'pattern', value: 0 });
  }
  if (!events.some((e) => e.frame === 0 && e.kind === 'speed')) {
    events.unshift({ frame: 0, kind: 'speed', value: 8 });
  }
  return events;
}
