import {
  DEFAULT_CHANNEL_BASE,
  formatHexByte,
  loadTracksIntoMemory,
  type LoadedSongMemory,
  type RawTrackData,
} from '../memory/index.ts';
import { CHANNELS, type ChannelId, type TrackPointers } from '../types/index.ts';
import { decomposeDuration } from './durations.ts';
import { expandedSpanLength, validateFiniteLoops } from './loop-timing.ts';
import {
  emitOptimizedChannelBytes,
  pruneRedundantEnvelopeEvents,
  pruneRedundantTempoEvents,
  type ChannelSegment,
  type PlayableAtom,
} from './optimizer.ts';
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
   * Target 16-bit base addresses used when emitting $D0/$D1-$D7 loop pointers.
   * Defaults to $8100 / $8600 / $8B00.
   */
  readonly targetBases?: TrackPointers;
  /**
   * When true, prunes redundant tempo/envelope/octave events, folds periodic $D0
   * loop bodies, and inserts per-track $D1-$D7 loops to minimize bytecode size.
   */
  readonly optimize?: boolean;
}

export interface OptimizationStats {
  readonly unoptimizedBytes: Readonly<Record<ChannelId, number>>;
  readonly optimizedBytes: Readonly<Record<ChannelId, number>>;
  readonly autoLoopsInserted: Readonly<Record<ChannelId, number>>;
  readonly infiniteLoopFolded: Readonly<Record<ChannelId, boolean>>;
  readonly introSuffixFolded: Readonly<Record<ChannelId, boolean>>;
  readonly trailingSilenceLooped: Readonly<Record<ChannelId, boolean>>;
  readonly finiteLoopsUnrolled: Readonly<Record<ChannelId, boolean>>;
  readonly totalSavedBytes: number;
}

export interface CompiledSong {
  readonly tracks: RawTrackData;
  readonly hex: Readonly<Record<ChannelId, string>>;
  readonly loaded: LoadedSongMemory;
  readonly totalFrames: number;
  readonly warnings: readonly CompileWarning[];
  readonly optimization?: OptimizationStats;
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
  const targetBases = options.targetBases ?? DEFAULT_CHANNEL_BASE;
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

  const sq1Raw = compileChannel(song, 'sq1', totalFrames, targetBases.sq1, activeFiniteLoops, warnings);
  const sq2Raw = compileChannel(song, 'sq2', totalFrames, targetBases.sq2, activeFiniteLoops, warnings);
  const triRaw = compileChannel(song, 'tri', totalFrames, targetBases.tri, activeFiniteLoops, warnings);

  let tracks: RawTrackData = { sq1: sq1Raw, sq2: sq2Raw, tri: triRaw };
  let optimization: OptimizationStats | undefined;

  if (options.optimize) {
    const optWarnings: CompileWarning[] = [];

    // In non-looping ($FF) songs, one active channel must emit $FF at totalFrames;
    // pick the channel whose notes reach furthest (least/no trailing silence) so shorter
    // channels can replace long trailing rests with a 4-byte `$C0 $D0 <self>` loop.
    const stopKeeper = song.loop === null ? pickStopKeeperChannel(song, totalFrames) : null;

    // When author-placed song-wide finite loops exist, also prepare an unrolled version of
    // the song so each channel can independently compare keeping the author's finite loops vs.
    // unrolling them for full DP/coalescing/$D0 optimization — picking whichever is strictly smaller.
    const unrolled =
      activeFiniteLoops.length > 0
        ? unrollSongFiniteLoops(song, activeFiniteLoops, totalFrames)
        : null;

    const optimizeOneChannel = (ch: ChannelId) => {
      const allowTrailing = song.loop === null && stopKeeper !== null && stopKeeper !== ch;
      const keepWarnings: CompileWarning[] = [];
      const keep = compileChannelOptimized(
        song,
        ch,
        totalFrames,
        targetBases[ch],
        activeFiniteLoops,
        allowTrailing,
        keepWarnings,
      );

      if (unrolled !== null && keep.bytes.length > 0) {
        const unrollWarnings: CompileWarning[] = [];
        const alt = compileChannelOptimized(
          unrolled.song,
          ch,
          unrolled.totalFrames,
          targetBases[ch],
          [],
          allowTrailing,
          unrollWarnings,
        );
        if (alt.bytes.length < keep.bytes.length) {
          optWarnings.push(...unrollWarnings);
          return { ...alt, finiteLoopsUnrolled: true };
        }
      }

      optWarnings.push(...keepWarnings);
      return { ...keep, finiteLoopsUnrolled: false };
    };

    const sq1Opt = optimizeOneChannel('sq1');
    const sq2Opt = optimizeOneChannel('sq2');
    const triOpt = optimizeOneChannel('tri');

    // Replace warnings with the post-pruning warnings (redundant events won't cause spurious split warnings).
    warnings.length = 0;
    warnings.push(...optWarnings);

    tracks = {
      sq1: sq1Opt.bytes,
      sq2: sq2Opt.bytes,
      tri: triOpt.bytes,
    };

    const unoptTotal = sq1Raw.length + sq2Raw.length + triRaw.length;
    const optTotal = sq1Opt.bytes.length + sq2Opt.bytes.length + triOpt.bytes.length;
    optimization = {
      unoptimizedBytes: { sq1: sq1Raw.length, sq2: sq2Raw.length, tri: triRaw.length },
      optimizedBytes: {
        sq1: sq1Opt.bytes.length,
        sq2: sq2Opt.bytes.length,
        tri: triOpt.bytes.length,
      },
      autoLoopsInserted: {
        sq1: sq1Opt.autoLoopsInserted,
        sq2: sq2Opt.autoLoopsInserted,
        tri: triOpt.autoLoopsInserted,
      },
      infiniteLoopFolded: {
        sq1: sq1Opt.infiniteLoopFolded,
        sq2: sq2Opt.infiniteLoopFolded,
        tri: triOpt.infiniteLoopFolded,
      },
      introSuffixFolded: {
        sq1: sq1Opt.introSuffixFolded,
        sq2: sq2Opt.introSuffixFolded,
        tri: triOpt.introSuffixFolded,
      },
      trailingSilenceLooped: {
        sq1: sq1Opt.trailingSilenceLooped,
        sq2: sq2Opt.trailingSilenceLooped,
        tri: triOpt.trailingSilenceLooped,
      },
      finiteLoopsUnrolled: {
        sq1: sq1Opt.finiteLoopsUnrolled,
        sq2: sq2Opt.finiteLoopsUnrolled,
        tri: triOpt.finiteLoopsUnrolled,
      },
      totalSavedBytes: Math.max(0, unoptTotal - optTotal),
    };
  }

  const loaded = loadTracksIntoMemory(tracks, { sourceBases: targetBases });

  return {
    tracks,
    hex: {
      sq1: formatBytesAsHex(tracks.sq1),
      sq2: formatBytesAsHex(tracks.sq2),
      tri: formatBytesAsHex(tracks.tri),
    },
    loaded,
    totalFrames,
    warnings,
    ...(optimization ? { optimization } : {}),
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

function compileChannelOptimized(
  song: Song,
  channel: ChannelId,
  totalFrames: number,
  targetBase: number,
  finiteLoops: readonly FiniteLoop[],
  allowTrailingSilenceLoop: boolean,
  warnings: CompileWarning[],
): {
  readonly bytes: Uint8Array;
  readonly autoLoopsInserted: number;
  readonly infiniteLoopFolded: boolean;
  readonly introSuffixFolded: boolean;
  readonly trailingSilenceLooped: boolean;
} {
  const rawNotes = song.tracks[channel].notes
    .filter((n) => n.startFrame < totalFrames && n.durationFrames > 0)
    .slice()
    .sort((a, b) => a.startFrame - b.startFrame);

  if (rawNotes.length === 0 || totalFrames === 0) {
    return {
      bytes: new Uint8Array(0),
      autoLoopsInserted: 0,
      infiniteLoopFolded: false,
      introSuffixFolded: false,
      trailingSilenceLooped: false,
    };
  }

  // Prune redundant tempo & envelope events BEFORE creating timeline boundaries so
  // no-op events do not split rests or sustained notes.
  const tempoEvents = pruneRedundantTempoEvents(song.tempoEvents);
  const envEvents: readonly SquareEnvelopeEvent[] =
    channel === 'tri' ? [] : pruneRedundantEnvelopeEvents(song.tracks[channel].envelopeEvents);

  // Build structural segment boundaries: [0, totalFrames], $D0 startFrame, and user finite loops.
  const segFrameSet = new Set<number>([0, totalFrames]);
  if (song.loop !== null && song.loop.startFrame > 0 && song.loop.startFrame < totalFrames) {
    segFrameSet.add(song.loop.startFrame);
  }
  for (const fl of finiteLoops) {
    segFrameSet.add(fl.startFrame);
    segFrameSet.add(fl.endFrame);
  }
  const segFrames = Array.from(segFrameSet).sort((a, b) => a - b);

  // Coalesce contiguous identical-pitch Triangle notes, or absorb trailing rests into
  // Square notes (since Squares sustain across $C0-$CF rests) when it strictly saves bytes.
  const coalescedNoteIds = new Set<string>();
  let effectiveNotes: SongNote[] = rawNotes;
  if (channel === 'tri') {
    const mergeStopFrames = new Set<number>(segFrames);
    for (const ev of tempoEvents) {
      if (ev.frame > 0 && ev.frame < totalFrames) mergeStopFrames.add(ev.frame);
    }
    effectiveNotes = coalesceContiguousTriangleNotes(
      rawNotes,
      totalFrames,
      mergeStopFrames,
      coalescedNoteIds,
    );
  } else {
    const stopFrames = new Set<number>(segFrames);
    for (const ev of tempoEvents) {
      if (ev.frame > 0 && ev.frame < totalFrames) stopFrames.add(ev.frame);
    }
    for (const ev of envEvents) {
      if (ev.frame > 0 && ev.frame < totalFrames) stopFrames.add(ev.frame);
    }
    effectiveNotes = absorbTrailingSquareRests(
      rawNotes,
      totalFrames,
      tempoEvents,
      stopFrames,
      allowTrailingSilenceLoop,
    );
  }

  const finiteLoopBySpan = new Map<number, FiniteLoop>();
  for (const fl of finiteLoops) {
    finiteLoopBySpan.set(fl.startFrame, fl);
  }

  // Event & note boundaries within the track
  const detailBoundarySet = new Set<number>(segFrames);
  for (const ev of tempoEvents) {
    if (ev.frame > 0 && ev.frame < totalFrames) detailBoundarySet.add(ev.frame);
  }
  for (const ev of envEvents) {
    if (ev.frame > 0 && ev.frame < totalFrames) detailBoundarySet.add(ev.frame);
  }
  for (const note of effectiveNotes) {
    detailBoundarySet.add(note.startFrame);
    detailBoundarySet.add(Math.min(note.startFrame + note.durationFrames, totalFrames));
  }
  const detailBoundaries = Array.from(detailBoundarySet).sort((a, b) => a - b);

  const segments: ChannelSegment[] = [];
  for (let s = 0; s < segFrames.length - 1; s++) {
    const segStart = segFrames[s];
    const segEnd = segFrames[s + 1];
    if (segEnd <= segStart) continue;

    const userFl = finiteLoopBySpan.get(segStart);
    const userFiniteRepeat =
      userFl && userFl.endFrame === segEnd ? userFl.repeatCount : undefined;
    const isInfiniteLoopStart = song.loop !== null && segStart === song.loop.startFrame;

    const atoms: PlayableAtom[] = [];
    for (let i = 0; i < detailBoundaries.length - 1; i++) {
      const f0 = detailBoundaries[i];
      const f1 = detailBoundaries[i + 1];
      if (f1 <= segStart) continue;
      if (f0 >= segEnd) break;
      const span = f1 - f0;
      if (span <= 0) continue;

      const activeTempo = getTempoAtFrame(tempoEvents, f0);
      const envState =
        channel === 'tri'
          ? { pattern: -1, speed: -1 }
          : getEnvelopeStateAtFrame(envEvents, f0);

      const lengths = decomposeDuration(span, activeTempo);
      if (lengths === null) {
        throw new SongCompileError(
          channel,
          f0,
          `Duration of ${span} frame(s) cannot be encoded in tempo ${activeTempo} ($${(0xf9 + activeTempo).toString(16).toUpperCase()}).`,
        );
      }

      const activeNote = findCoveringNote(effectiveNotes, f0);
      if (!activeNote) {
        for (const lenIdx of lengths) {
          atoms.push({
            kind: 'rest',
            semitone: -1,
            lenIndex: lenIdx & 0x0f,
            tempo: activeTempo,
            octave: -1,
            envPattern: envState.pattern,
            envSpeed: envState.speed,
          });
        }
      } else {
        const { octave, semitone } = pitchToFf1(channel, activeNote.pitch);
        const isNoteStart = activeNote.startFrame === f0;

        if (isNoteStart) {
          atoms.push({
            kind: 'note',
            semitone,
            lenIndex: lengths[0] & 0x0f,
            tempo: activeTempo,
            octave,
            envPattern: envState.pattern,
            envSpeed: envState.speed,
          });

          for (let k = 1; k < lengths.length; k++) {
            if (channel === 'tri') {
              if (!coalescedNoteIds.has(activeNote.id)) {
                warnings.push({
                  channel,
                  frame: f0,
                  message: 'Triangle note exceeded a single tempo length and was split into re-triggered notes.',
                });
              }
              atoms.push({
                kind: 'note',
                semitone,
                lenIndex: lengths[k] & 0x0f,
                tempo: activeTempo,
                octave,
                envPattern: -1,
                envSpeed: -1,
              });
            } else {
              atoms.push({
                kind: 'rest',
                semitone: -1,
                lenIndex: lengths[k] & 0x0f,
                tempo: activeTempo,
                octave: -1,
                envPattern: envState.pattern,
                envSpeed: envState.speed,
              });
            }
          }
        } else if (channel === 'tri') {
          warnings.push({
            channel,
            frame: f0,
            message: 'Triangle note crossed an event or loop boundary and was re-triggered.',
          });
          for (const lenIdx of lengths) {
            atoms.push({
              kind: 'note',
              semitone,
              lenIndex: lenIdx & 0x0f,
              tempo: activeTempo,
              octave,
              envPattern: -1,
              envSpeed: -1,
            });
          }
        } else {
          for (const lenIdx of lengths) {
            atoms.push({
              kind: 'rest',
              semitone: -1,
              lenIndex: lenIdx & 0x0f,
              tempo: activeTempo,
              octave: -1,
              envPattern: envState.pattern,
              envSpeed: envState.speed,
            });
          }
        }
      }
    }

    segments.push({
      atoms,
      userFiniteRepeat,
      isInfiniteLoopStart,
    });
  }

  return emitOptimizedChannelBytes(
    channel,
    segments,
    targetBase,
    song.loop !== null,
    allowTrailingSilenceLoop,
  );
}

function pickStopKeeperChannel(song: Song, totalFrames: number): ChannelId | null {
  let bestChannel: ChannelId | null = null;
  let bestEnd = -1;
  for (const ch of CHANNELS) {
    const notes = song.tracks[ch].notes.filter((n) => n.startFrame < totalFrames && n.durationFrames > 0);
    if (notes.length === 0) continue;
    let maxEnd = 0;
    for (const n of notes) {
      const end = Math.min(n.startFrame + n.durationFrames, totalFrames);
      if (end > maxEnd) maxEnd = end;
    }
    if (maxEnd > bestEnd) {
      bestEnd = maxEnd;
      bestChannel = ch;
    }
  }
  return bestChannel;
}

/**
 * Unrolls all validated, non-overlapping `finiteLoops` into an equivalent linear `Song`
 * (with `finiteLoops: []`) so the per-channel optimizer can evaluate whether unrolling
 * enables tighter per-track loops, coalescing, or `$D0` folding than keeping the author's loops.
 */
function unrollSongFiniteLoops(
  song: Song,
  finiteLoops: readonly FiniteLoop[],
  totalFrames: number,
): { readonly song: Song; readonly totalFrames: number } {
  const ranges: { readonly start: number; readonly end: number; readonly plays: number }[] = [];
  let cursor = 0;
  for (const fl of finiteLoops) {
    if (fl.startFrame > cursor) {
      ranges.push({ start: cursor, end: fl.startFrame, plays: 1 });
    }
    ranges.push({ start: fl.startFrame, end: fl.endFrame, plays: fl.repeatCount + 1 });
    cursor = fl.endFrame;
  }
  if (cursor < totalFrames) {
    ranges.push({ start: cursor, end: totalFrames, plays: 1 });
  }

  const sortedTempos = [...song.tempoEvents].sort((a, b) => a.frame - b.frame);
  const sq1EnvSrc = [...song.tracks.sq1.envelopeEvents].sort((a, b) => a.frame - b.frame);
  const sq2EnvSrc = [...song.tracks.sq2.envelopeEvents].sort((a, b) => a.frame - b.frame);

  const outTempos: { frame: number; tempoIndex: number }[] = [];
  const outEnv: Record<'sq1' | 'sq2', SquareEnvelopeEvent[]> = { sq1: [], sq2: [] };
  const outNotes: Record<ChannelId, SongNote[]> = { sq1: [], sq2: [], tri: [] };

  let outFrame = 0;
  let noteCounter = 0;

  for (const r of ranges) {
    const span = r.end - r.start;
    if (span <= 0) continue;

    for (let p = 0; p < r.plays; p++) {
      // Tempo state at start of pass + any changes inside (r.start, r.end)
      outTempos.push({ frame: outFrame, tempoIndex: getTempoAtFrame(sortedTempos, r.start) });
      for (const ev of sortedTempos) {
        if (ev.frame > r.start && ev.frame < r.end) {
          outTempos.push({ frame: outFrame + (ev.frame - r.start), tempoIndex: ev.tempoIndex });
        }
      }

      // Square envelope state at start of pass + any changes inside (r.start, r.end)
      for (const sqCh of ['sq1', 'sq2'] as const) {
        const src = sqCh === 'sq1' ? sq1EnvSrc : sq2EnvSrc;
        const startEnv = getEnvelopeStateAtFrame(src, r.start);
        outEnv[sqCh].push(
          { frame: outFrame, kind: 'pattern', value: startEnv.pattern },
          { frame: outFrame, kind: 'speed', value: startEnv.speed },
        );
        for (const ev of src) {
          if (ev.frame > r.start && ev.frame < r.end) {
            outEnv[sqCh].push({
              frame: outFrame + (ev.frame - r.start),
              kind: ev.kind,
              value: ev.value,
            });
          }
        }
      }

      // Notes inside [r.start, r.end)
      for (const ch of CHANNELS) {
        for (const n of song.tracks[ch].notes) {
          const nEnd = n.startFrame + n.durationFrames;
          if (nEnd <= r.start || n.startFrame >= r.end) continue;

          if (n.startFrame >= r.start) {
            const clippedEnd = Math.min(nEnd, r.end);
            const dur = clippedEnd - n.startFrame;
            if (dur > 0) {
              outNotes[ch].push({
                id: `${n.id}_u${noteCounter++}`,
                startFrame: outFrame + (n.startFrame - r.start),
                durationFrames: dur,
                pitch: n.pitch,
              });
            }
          } else if (ch === 'tri') {
            // Triangle re-triggers when crossing a loop boundary (matching compileChannel)
            const clippedEnd = Math.min(nEnd, r.end);
            const dur = clippedEnd - r.start;
            if (dur > 0) {
              outNotes.tri.push({
                id: `${n.id}_u${noteCounter++}`,
                startFrame: outFrame,
                durationFrames: dur,
                pitch: n.pitch,
              });
            }
          }
          // For Sq1/Sq2 notes that started before r.start: leaving [r.start, min(nEnd, r.end)) empty
          // produces sustain rests ($C0-$CF), matching compileChannel's continuation behavior.
        }
      }

      outFrame += span;
    }
  }

  const unrolledLoop =
    song.loop !== null
      ? {
          startFrame: expandedSpanLength(0, song.loop.startFrame, finiteLoops),
          endFrame: expandedSpanLength(0, song.loop.endFrame, finiteLoops),
        }
      : null;

  return {
    totalFrames: outFrame,
    song: {
      ...song,
      tempoEvents: pruneRedundantTempoEvents(outTempos),
      finiteLoops: [],
      loop: unrolledLoop,
      tracks: {
        sq1: {
          notes: outNotes.sq1,
          envelopeEvents: pruneRedundantEnvelopeEvents(outEnv.sq1),
        },
        sq2: {
          notes: outNotes.sq2,
          envelopeEvents: pruneRedundantEnvelopeEvents(outEnv.sq2),
        },
        tri: {
          notes: outNotes.tri,
        },
      },
    },
  };
}

/**
 * On Square channels, `$C0-$CF` rests sustain the previous note without re-triggering or muting.
 * When a Square note is followed by an empty gap within the same segment/tempo/envelope state
 * and `decomposeDuration(noteDur + gap)` uses strictly fewer bytes than encoding them separately,
 * absorbs the gap into the note (saving 1+ byte per absorbed rest).
 */
function absorbTrailingSquareRests(
  notes: readonly SongNote[],
  totalFrames: number,
  tempoEvents: readonly { readonly frame: number; readonly tempoIndex: number }[],
  stopFrames: ReadonlySet<number>,
  allowTrailingSilenceLoop: boolean,
): SongNote[] {
  const sortedStops = Array.from(stopFrames).sort((a, b) => a - b);
  const out: SongNote[] = [];

  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const start = n.startFrame;
    const dur = Math.min(start + n.durationFrames, totalFrames) - start;
    if (dur <= 0) continue;
    const end = start + dur;

    // Do not merge across a boundary that already splits this note
    const splitsNote = sortedStops.some((f) => f > start && f < end);
    if (splitsNote || stopFrames.has(end)) {
      out.push({ ...n, durationFrames: dur });
      continue;
    }

    const nextNoteStart = i + 1 < notes.length ? notes[i + 1].startFrame : totalFrames;
    let nextStop = totalFrames;
    for (const f of sortedStops) {
      if (f > end) {
        nextStop = f;
        break;
      }
    }
    const gapEnd = Math.min(nextNoteStart, nextStop);
    const gap = gapEnd - end;

    // If this is the final note on a shorter channel that may use a 4-byte trailing silence loop,
    // leave long final silence gaps (>= 4 rest bytes) intact so `$C0 $D0 <self>` can fold them.
    const isFinalTrailingGap = i === notes.length - 1 && gapEnd === totalFrames;
    if (gap <= 0) {
      out.push({ ...n, durationFrames: dur });
      continue;
    }

    const tempo = getTempoAtFrame(tempoEvents, start);
    const noteLens = decomposeDuration(dur, tempo);
    const gapLens = decomposeDuration(gap, tempo);
    const combinedLens = decomposeDuration(dur + gap, tempo);

    if (
      noteLens &&
      gapLens &&
      combinedLens &&
      !(allowTrailingSilenceLoop && isFinalTrailingGap && gapLens.length >= 4) &&
      combinedLens.length < noteLens.length + gapLens.length
    ) {
      out.push({ ...n, durationFrames: dur + gap });
    } else {
      out.push({ ...n, durationFrames: dur });
    }
  }

  return out;
}

/**
 * Merges directly adjacent Triangle notes of identical pitch when no segment or tempo
 * boundary lies between them, letting `decomposeDuration` encode the combined span in
 * the fewest possible note bytes.
 */
function coalesceContiguousTriangleNotes(
  notes: readonly SongNote[],
  totalFrames: number,
  stopFrames: ReadonlySet<number>,
  coalescedIds: Set<string>,
): SongNote[] {
  const merged: SongNote[] = [];
  for (const raw of notes) {
    const clippedDur = Math.min(raw.startFrame + raw.durationFrames, totalFrames) - raw.startFrame;
    if (clippedDur <= 0) continue;

    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.pitch === raw.pitch &&
      prev.startFrame + prev.durationFrames === raw.startFrame &&
      !stopFrames.has(raw.startFrame)
    ) {
      merged[merged.length - 1] = {
        ...prev,
        durationFrames: prev.durationFrames + clippedDur,
      };
      coalescedIds.add(prev.id);
    } else {
      merged.push({ ...raw, durationFrames: clippedDur });
    }
  }
  return merged;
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
