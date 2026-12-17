import {
  FIXED_CHANNEL_BASE,
  formatHexByte,
  loadTracksIntoMemory,
  type LoadedSongMemory,
  type RawTrackData,
} from '../memory/index.ts';
import { CHANNELS, type ChannelId, type TrackPointers } from '../types/index.ts';
import { decomposeDuration } from './durations.ts';
import { validateFiniteLoops } from './loop-timing.ts';
import {
  getTempoAtFrame,
  pitchToFf1,
  type FiniteLoop,
  type Song,
  type SongNote,
  type SquareEnvelopeEvent,
} from './song-types.ts';

export interface CompileWarning {
  readonly channel: ChannelId;
  readonly frame: number;
  readonly message: string;
}

export class SongCompileError extends Error {
  readonly channel: ChannelId;
  readonly frame: number;

  constructor(channel: ChannelId, frame: number, message: string) {
    super(`[${channel.toUpperCase()} @ frame ${frame}] ${message}`);
    this.name = 'SongCompileError';
    this.channel = channel;
    this.frame = frame;
  }
}

export interface CompileSongOptions {
  /**
   * Target 16-bit base addresses used when emitting $D0 loop pointers.
   * Defaults to fixed playback slots ($8000 / $9000 / $A000).
   */
  readonly targetBases?: TrackPointers;
}

export interface CompiledSong {
  readonly tracks: RawTrackData;
  readonly hex: Readonly<Record<ChannelId, string>>;
  readonly loaded: LoadedSongMemory;
  readonly totalFrames: number;
  readonly warnings: readonly CompileWarning[];
}

/**
 * Compiles a high-level `Song` model into FF1 bytecode for all 3 channels.
 *
 * - Automatically fills empty gaps between notes with minimal `$C0-$CF` rests.
 * - Re-emits active tempo, envelope, and octave state at `loop.startFrame` so
 *   looped passes always sound identical to pass 1.
 * - Appends an implicit `$FF` end-of-song stop if no song-wide `$D0` loop is set,
 *   padding shorter channels with rests to the song's total frame length so `$FF`
 *   never cuts other channels off early.
 */
export function compileSong(song: Song, options: CompileSongOptions = {}): CompiledSong {
  const targetBases = options.targetBases ?? FIXED_CHANNEL_BASE;
  const warnings: CompileWarning[] = [];

  const totalFrames = computeTotalFrames(song);
  if (song.loop !== null) {
    if (
      !Number.isInteger(song.loop.startFrame) ||
      !Number.isInteger(song.loop.endFrame) ||
      song.loop.startFrame < 0 ||
      song.loop.endFrame <= song.loop.startFrame
    ) {
      throw new SongCompileError(
        'sq1',
        song.loop.startFrame,
        `Invalid loop range [${song.loop.startFrame}, ${song.loop.endFrame}).`,
      );
    }
  }

  const activeFiniteLoops = song.finiteLoops
    .filter((fl) => fl.endFrame <= totalFrames)
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame);

  const loopValidationErr = validateFiniteLoops(activeFiniteLoops, song.loop);
  if (loopValidationErr) {
    throw new SongCompileError('sq1', activeFiniteLoops[0]?.startFrame ?? 0, loopValidationErr);
  }

  const sq1 = compileChannel(song, 'sq1', totalFrames, targetBases.sq1, activeFiniteLoops, warnings);
  const sq2 = compileChannel(song, 'sq2', totalFrames, targetBases.sq2, activeFiniteLoops, warnings);
  const tri = compileChannel(song, 'tri', totalFrames, targetBases.tri, activeFiniteLoops, warnings);

  const tracks: RawTrackData = { sq1, sq2, tri };
  const loaded = loadTracksIntoMemory(tracks, { sourceBases: targetBases });

  return {
    tracks,
    hex: {
      sq1: formatBytesAsHex(sq1),
      sq2: formatBytesAsHex(sq2),
      tri: formatBytesAsHex(tri),
    },
    loaded,
    totalFrames,
    warnings,
  };
}

function computeTotalFrames(song: Song): number {
  if (song.loop !== null) {
    return song.loop.endFrame;
  }

  let maxEnd = 0;
  for (const ch of CHANNELS) {
    for (const note of song.tracks[ch].notes) {
      const end = note.startFrame + note.durationFrames;
      if (end > maxEnd) maxEnd = end;
    }
  }
  for (const fl of song.finiteLoops) {
    if (fl.endFrame > maxEnd) maxEnd = fl.endFrame;
  }
  return maxEnd;
}

function compileChannel(
  song: Song,
  channel: ChannelId,
  totalFrames: number,
  targetBase: number,
  finiteLoops: readonly FiniteLoop[],
  warnings: CompileWarning[],
): Uint8Array {
  const rawNotes = song.tracks[channel].notes
    .filter((n) => n.startFrame < totalFrames && n.durationFrames > 0)
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame);

  if (rawNotes.length === 0 || totalFrames === 0) {
    return new Uint8Array(0);
  }

  // Validate monophony (notes must not overlap on the same channel).
  for (let i = 1; i < rawNotes.length; i++) {
    const prevEnd = rawNotes[i - 1].startFrame + rawNotes[i - 1].durationFrames;
    if (rawNotes[i].startFrame < prevEnd) {
      throw new SongCompileError(
        channel,
        rawNotes[i].startFrame,
        `Overlapping notes detected (previous note ends at frame ${prevEnd}).`,
      );
    }
  }

  const envEvents: readonly SquareEnvelopeEvent[] =
    channel === 'tri'
      ? []
      : [...song.tracks[channel].envelopeEvents].sort((a, b) => a.frame - b.frame);

  const tempoEvents = [...song.tempoEvents].sort((a, b) => a.frame - b.frame);

  // Build sorted unique timeline boundary frames in [0, totalFrames].
  const boundarySet = new Set<number>([0, totalFrames]);
  if (song.loop !== null) {
    boundarySet.add(song.loop.startFrame);
    boundarySet.add(song.loop.endFrame);
  }
  for (const fl of finiteLoops) {
    boundarySet.add(fl.startFrame);
    boundarySet.add(fl.endFrame);
  }
  for (const ev of tempoEvents) {
    if (ev.frame > 0 && ev.frame < totalFrames) boundarySet.add(ev.frame);
  }
  for (const ev of envEvents) {
    if (ev.frame > 0 && ev.frame < totalFrames) boundarySet.add(ev.frame);
  }
  for (const note of rawNotes) {
    boundarySet.add(note.startFrame);
    boundarySet.add(Math.min(note.startFrame + note.durationFrames, totalFrames));
  }

  const boundaries = Array.from(boundarySet).sort((a, b) => a - b);
  const bytes: number[] = [];

  const finiteLoopByStart = new Map<number, FiniteLoop>();
  const finiteLoopByEnd = new Map<number, FiniteLoop>();
  for (const fl of finiteLoops) {
    finiteLoopByStart.set(fl.startFrame, fl);
    finiteLoopByEnd.set(fl.endFrame, fl);
  }
  const finiteLoopStartOffset = new Map<string, number>();

  let emittedTempo = -1;
  let emittedEnvPattern = -1;
  let emittedEnvSpeed = -1;
  let emittedOctave = -1;
  let loopTargetOffset = 0;

  for (let i = 0; i < boundaries.length - 1; i++) {
    const f0 = boundaries[i];
    const f1 = boundaries[i + 1];
    const span = f1 - f0;
    if (span <= 0) continue;

    const isInfiniteLoopStart = song.loop !== null && f0 === song.loop.startFrame;
    const startingFiniteLoop = finiteLoopByStart.get(f0) ?? null;
    const isAnyLoopStart = isInfiniteLoopStart || startingFiniteLoop !== null;

    if (isInfiniteLoopStart) {
      loopTargetOffset = bytes.length;
    }
    if (startingFiniteLoop) {
      finiteLoopStartOffset.set(startingFiniteLoop.id, bytes.length);
    }

    // Determine active tempo & envelope state at frame f0.
    const activeTempo = getTempoAtFrame(tempoEvents, f0);
    if (isAnyLoopStart || activeTempo !== emittedTempo) {
      bytes.push(0xf9 + activeTempo);
      emittedTempo = activeTempo;
    }

    if (channel !== 'tri') {
      const { pattern, speed } = getEnvelopeStateAtFrame(envEvents, f0);
      if (isAnyLoopStart || pattern !== emittedEnvPattern) {
        bytes.push(0xe0 + (pattern & 0x0f));
        emittedEnvPattern = pattern;
      }
      if (isAnyLoopStart || speed !== emittedEnvSpeed) {
        bytes.push(0xf8, speed & 0x0f);
        emittedEnvSpeed = speed;
      }
    }

    if (isAnyLoopStart) {
      // Force the next note inside the loop to re-emit its octave so pass 2..N matches pass 1.
      emittedOctave = -1;
    }

    const lengths = decomposeDuration(span, activeTempo);
    if (lengths === null) {
      throw new SongCompileError(
        channel,
        f0,
        `Duration of ${span} frame(s) cannot be encoded in tempo ${activeTempo} ($${(0xf9 + activeTempo).toString(16).toUpperCase()}).`,
      );
    }

    const activeNote = findCoveringNote(rawNotes, f0);

    if (!activeNote) {
      // Empty gap -> fill with minimal $C0-$CF rests.
      for (const lenIdx of lengths) {
        bytes.push(0xc0 | (lenIdx & 0x0f));
      }
    } else {
      const { octave, semitone } = pitchToFf1(channel, activeNote.pitch);
      const isNoteStart = activeNote.startFrame === f0;

      if (isNoteStart) {
        if (octave !== emittedOctave) {
          bytes.push(0xd8 + octave);
          emittedOctave = octave;
        }
        bytes.push(((semitone & 0x0f) << 4) | (lengths[0] & 0x0f));

        // Any extra chunks needed for a note longer than a single table entry:
        for (let k = 1; k < lengths.length; k++) {
          if (channel === 'tri') {
            warnings.push({
              channel,
              frame: f0,
              message: 'Triangle note exceeded a single tempo length and was split into re-triggered notes.',
            });
            bytes.push(((semitone & 0x0f) << 4) | (lengths[k] & 0x0f));
          } else {
            // Squares sustain across $C0-$CF rests without re-triggering.
            bytes.push(0xc0 | (lengths[k] & 0x0f));
          }
        }
      } else {
        // Continuation of a note split across a tempo/envelope/loop-start boundary.
        if (channel === 'tri') {
          warnings.push({
            channel,
            frame: f0,
            message: 'Triangle note crossed an event or loop boundary and was re-triggered.',
          });
          if (octave !== emittedOctave) {
            bytes.push(0xd8 + octave);
            emittedOctave = octave;
          }
          for (const lenIdx of lengths) {
            bytes.push(((semitone & 0x0f) << 4) | (lenIdx & 0x0f));
          }
        } else {
          for (const lenIdx of lengths) {
            bytes.push(0xc0 | (lenIdx & 0x0f));
          }
        }
      }
    }

    // Emit finite loop ($D1-$D7) if a finite loop ends at frame f1.
    const endingFiniteLoop = finiteLoopByEnd.get(f1);
    if (endingFiniteLoop) {
      const startOff = finiteLoopStartOffset.get(endingFiniteLoop.id) ?? 0;
      const targetAddr = (targetBase + startOff) & 0xffff;
      bytes.push(
        0xd0 | (endingFiniteLoop.repeatCount & 0x07),
        targetAddr & 0xff,
        (targetAddr >> 8) & 0xff,
      );
    }
  }

  // End-of-track marker: $D0 song-wide loop or implicit $FF stop.
  if (song.loop !== null) {
    const targetAddr = (targetBase + loopTargetOffset) & 0xffff;
    bytes.push(0xd0, targetAddr & 0xff, (targetAddr >> 8) & 0xff);
  } else {
    bytes.push(0xff);
  }

  return Uint8Array.from(bytes);
}

function findCoveringNote(notes: readonly SongNote[], frame: number): SongNote | null {
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (n.startFrame <= frame && frame < n.startFrame + n.durationFrames) {
      return n;
    }
    if (n.startFrame > frame) break;
  }
  return null;
}

function getEnvelopeStateAtFrame(
  events: readonly SquareEnvelopeEvent[],
  frame: number,
): { readonly pattern: number; readonly speed: number } {
  let pattern = 0;
  let speed = 8;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.frame > frame) break;
    if (ev.kind === 'pattern') pattern = ev.value;
    else speed = ev.value;
  }

  return { pattern, speed };
}

function formatBytesAsHex(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    parts.push(formatHexByte(bytes[i]));
  }
  return parts.join(' ');
}
