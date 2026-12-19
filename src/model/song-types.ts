import type { ChannelId } from '../types/index.ts';

export const SONG_SCHEMA_VERSION = 1 as const;

export type ChannelMode = 'enabled' | 'dimmed' | 'disabled';

export type SquareChannelId = 'sq1' | 'sq2';

export interface PitchRange {
  readonly min: number; // inclusive MIDI note
  readonly max: number; // inclusive MIDI note
}

/**
 * Sounding MIDI pitch ranges for each FF1 channel.
 * All 3 channels share the 4-octave LUT_NOTE_FREQS ($D8-$DB),
 * but 2A03 Triangle divides by 32 instead of 16 and sounds 1 octave lower.
 *
 *   sq1 / sq2: C3 (48) .. B6 (95)
 *   tri:       C2 (36) .. B5 (83)
 */
export const PIANO_ROLL_PITCH_RANGE: PitchRange = { min: 36, max: 95 };

export const CHANNEL_PITCH_RANGE: Readonly<Record<ChannelId, PitchRange>> = {
  sq1: { min: 48, max: 95 },
  sq2: { min: 48, max: 95 },
  tri: { min: 36, max: 83 },
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export interface SongNote {
  readonly id: string;
  readonly startFrame: number;
  readonly durationFrames: number;
  /** Sounding MIDI pitch (C2=36..B5=83 for tri, C3=48..B6=95 for sq1/sq2). */
  readonly pitch: number;
}

export interface TempoEvent {
  readonly frame: number;
  /** FF1 tempo table index 0..5 ($F9-$FE). */
  readonly tempoIndex: number;
}

export type BeatUnit = 2 | 4 | 8 | 16;

/**
 * Visual bar-line section starting at `frame`.
 * Regular bar lines begin at `frame + offsetFrames` and repeat every `barFrames`
 * until the next `BarChangeEvent`, each divided into `subdivisions` even beat lines
 * where each subdivision represents a `1 / beatUnit` note (e.g. 7/4 -> subdivisions=7, beatUnit=4).
 */
export interface BarChangeEvent {
  readonly frame: number;
  readonly barFrames: number;
  readonly offsetFrames: number;
  readonly subdivisions: number;
  readonly beatUnit: BeatUnit;
}

export interface SongLoop {
  readonly startFrame: number;
  readonly endFrame: number;
}

/** Song-wide finite loop ($D1-$D7). Plays `repeatCount + 1` times total. */
export interface FiniteLoop {
  readonly id: string;
  readonly startFrame: number;
  readonly endFrame: number;
  /** FF1 $D1-$D7 repeat count in 1..7 (e.g. 1 = repeat once / 2 total plays). */
  readonly repeatCount: number;
}

export type EnvelopeEventKind = 'pattern' | 'speed';

export interface SquareEnvelopeEvent {
  readonly frame: number;
  readonly kind: EnvelopeEventKind;
  /** 0..15 ($E0-$EF for pattern, $F8 $00-$0F for speed). */
  readonly value: number;
}

export interface SquareTrackModel {
  readonly notes: readonly SongNote[];
  readonly envelopeEvents: readonly SquareEnvelopeEvent[];
}

export interface TriangleTrackModel {
  readonly notes: readonly SongNote[];
}

export interface Song {
  readonly version: typeof SONG_SCHEMA_VERSION;
  readonly title: string;
  /** Visual bar-line period in frames for frame-0 section (mirrored from `barEvents[0]` for compatibility). */
  readonly barFrames: number;
  /** Visual pickup-bar offset in frames for frame-0 section (mirrored from `barEvents[0]`). */
  readonly barOffsetFrames: number;
  /** Number of visual beat subdivisions per bar for frame-0 section (mirrored from `barEvents[0]`). */
  readonly beatDivisions: number;
  /** Sorted bar-line sections (frame 0 always exists as the initial section). */
  readonly barEvents: readonly BarChangeEvent[];
  readonly channelModes: Readonly<Record<ChannelId, ChannelMode>>;
  /** Global tempo changes (frame 0 always has an initial tempo). */
  readonly tempoEvents: readonly TempoEvent[];
  /** Non-overlapping song-wide finite loops ($D1-$D7). Cannot nest inside each other, may nest inside `loop`. */
  readonly finiteLoops: readonly FiniteLoop[];
  /** Optional song-wide infinite loop ($D0). When null, export/playback appends an implicit $FF stop. */
  readonly loop: SongLoop | null;
  readonly tracks: {
    readonly sq1: SquareTrackModel;
    readonly sq2: SquareTrackModel;
    readonly tri: TriangleTrackModel;
  };
}

const SESSION_UID =
  typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let nextNoteIdCounter = 1;

export function createNoteId(): string {
  return `n_${SESSION_UID}_${nextNoteIdCounter++}`;
}

let nextLoopIdCounter = 1;

export function createLoopId(): string {
  return `fl_${SESSION_UID}_${nextLoopIdCounter++}`;
}

export function isPitchInRange(channel: ChannelId, pitch: number): boolean {
  const range = CHANNEL_PITCH_RANGE[channel];
  return Number.isInteger(pitch) && pitch >= range.min && pitch <= range.max;
}

/** Converts a sounding MIDI pitch into FF1's (octave 0..3, semitone 0..11) for a channel. */
export function pitchToFf1(
  channel: ChannelId,
  pitch: number,
): { readonly octave: number; readonly semitone: number } {
  const range = CHANNEL_PITCH_RANGE[channel];
  if (!isPitchInRange(channel, pitch)) {
    throw new RangeError(
      `Pitch ${pitch} (${formatPitchName(pitch)}) is outside ${channel.toUpperCase()} playable range (${formatPitchName(range.min)}-${formatPitchName(range.max)}).`,
    );
  }
  const offset = pitch - range.min;
  return {
    octave: Math.floor(offset / 12),
    semitone: offset % 12,
  };
}

/** Converts an FF1 (octave 0..3, semitone 0..11) into a sounding MIDI pitch for a channel. */
export function ff1ToPitch(channel: ChannelId, octave: number, semitone: number): number {
  const range = CHANNEL_PITCH_RANGE[channel];
  return range.min + octave * 12 + semitone;
}

export function formatPitchName(pitch: number): string {
  const note = NOTE_NAMES[((pitch % 12) + 12) % 12];
  const octave = Math.floor(pitch / 12) - 1;
  return `${note}${octave}`;
}

/** Returns the active tempo table index (0..5) at a given frame. */
export function getTempoAtFrame(tempoEvents: readonly TempoEvent[], frame: number): number {
  let active = 0;
  for (let i = 0; i < tempoEvents.length; i++) {
    if (tempoEvents[i].frame <= frame) {
      active = tempoEvents[i].tempoIndex;
    } else {
      break;
    }
  }
  return active;
}

/** Creates a valid blank FF1 song with pinned frame-0 tempo and envelope defaults. */
export function createEmptySong(title = 'Untitled FF1 Song'): Song {
  return {
    version: SONG_SCHEMA_VERSION,
    title,
    barFrames: 64,
    barOffsetFrames: 0,
    beatDivisions: 4,
    barEvents: [{ frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 }],
    channelModes: {
      sq1: 'enabled',
      sq2: 'enabled',
      tri: 'enabled',
    },
    tempoEvents: [{ frame: 0, tempoIndex: 5 }], // $FE: clean 2/4/8/16/32/64 frame lengths
    finiteLoops: [],
    loop: null,
    tracks: {
      sq1: {
        notes: [],
        envelopeEvents: [
          { frame: 0, kind: 'pattern', value: 0 }, // $E0
          { frame: 0, kind: 'speed', value: 8 }, // $F8 $08 (1.0 step/frame)
        ],
      },
      sq2: {
        notes: [],
        envelopeEvents: [
          { frame: 0, kind: 'pattern', value: 1 }, // $E1
          { frame: 0, kind: 'speed', value: 8 }, // $F8 $08
        ],
      },
      tri: {
        notes: [],
      },
    },
  };
}
