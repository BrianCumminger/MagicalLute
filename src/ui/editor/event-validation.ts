import {
  decomposeDuration,
  getTempoAtFrame,
  validateFiniteLoops,
  type FiniteLoop,
  type Song,
  type SongLoop,
  type SquareChannelId,
  type SquareEnvelopeEvent,
  type TempoEvent,
} from '../../model/index.ts';
import { CHANNELS, type ChannelId } from '../../types/index.ts';

function computeTotalFrames(
  song: Song,
  loop: SongLoop | null,
  finiteLoops: readonly FiniteLoop[],
): number {
  if (loop !== null) return loop.endFrame;
  let maxEnd = 0;
  for (const ch of CHANNELS) {
    for (const n of song.tracks[ch].notes) {
      const end = n.startFrame + n.durationFrames;
      if (end > maxEnd) maxEnd = end;
    }
  }
  for (const fl of finiteLoops) {
    if (fl.endFrame > maxEnd) maxEnd = fl.endFrame;
  }
  return maxEnd;
}

function collectChannelBoundaries(
  song: Song,
  channel: ChannelId,
  totalFrames: number,
  opts: {
    readonly tempoEvents: readonly TempoEvent[];
    readonly envEvents: readonly SquareEnvelopeEvent[];
    readonly loop: SongLoop | null;
    readonly finiteLoops: readonly FiniteLoop[];
  },
): number[] {
  const set = new Set<number>([0, totalFrames]);
  if (opts.loop !== null) {
    if (opts.loop.startFrame > 0 && opts.loop.startFrame < totalFrames) {
      set.add(opts.loop.startFrame);
    }
    if (opts.loop.endFrame > 0 && opts.loop.endFrame <= totalFrames) {
      set.add(opts.loop.endFrame);
    }
  }
  for (const fl of opts.finiteLoops) {
    if (fl.startFrame > 0 && fl.startFrame < totalFrames) set.add(fl.startFrame);
    if (fl.endFrame > 0 && fl.endFrame < totalFrames) set.add(fl.endFrame);
  }
  for (const ev of opts.tempoEvents) {
    if (ev.frame > 0 && ev.frame < totalFrames) set.add(ev.frame);
  }
  for (const ev of opts.envEvents) {
    if (ev.frame > 0 && ev.frame < totalFrames) set.add(ev.frame);
  }
  for (const n of song.tracks[channel].notes) {
    if (n.startFrame >= totalFrames || n.durationFrames <= 0) continue;
    set.add(n.startFrame);
    set.add(Math.min(n.startFrame + n.durationFrames, totalFrames));
  }
  return Array.from(set).sort((a, b) => a - b);
}

function formatEncodeError(channel: ChannelId, frame: number, span: number, tempo: number): string {
  const hex = `$${(0xf9 + tempo).toString(16).toUpperCase()}`;
  return `[${channel.toUpperCase()} @ frame ${frame}] Duration of ${span} frame(s) cannot be encoded in tempo ${tempo} (${hex}).`;
}

function checkSingleBoundary(
  boundaries: readonly number[],
  frame: number,
  tempoEvents: readonly TempoEvent[],
  channel: ChannelId,
  totalFrames: number,
): string | null {
  if (frame <= 0 || frame >= totalFrames) return null;
  // Placing an event on an existing boundary creates no new split spans.
  if (boundaries.includes(frame)) return null;

  let prev: number | undefined;
  let next: number | undefined;
  for (const b of boundaries) {
    if (b < frame) {
      prev = b;
    } else if (b > frame) {
      next = b;
      break;
    }
  }

  if (prev !== undefined) {
    const span = frame - prev;
    const tempo = getTempoAtFrame(tempoEvents, prev);
    if (decomposeDuration(span, tempo) === null) {
      return formatEncodeError(channel, prev, span, tempo);
    }
  }
  if (next !== undefined) {
    const span = next - frame;
    const tempo = getTempoAtFrame(tempoEvents, frame);
    if (decomposeDuration(span, tempo) === null) {
      return formatEncodeError(channel, frame, span, tempo);
    }
  }
  return null;
}

/**
 * Validates whether placing/moving an envelope event at `frame` on `channel`
 * creates an unencodable duration on that channel, ignoring unrelated errors
 * on other channels or at other frames.
 */
export function validateEnvelopeFramePlacement(
  song: Song,
  channel: SquareChannelId,
  frame: number,
  originalFrame: number | null = null,
): string | null {
  const totalFrames = computeTotalFrames(song, song.loop, song.finiteLoops);
  if (totalFrames === 0) return null;

  const hasNotes = song.tracks[channel].notes.some(
    (n) => n.startFrame < totalFrames && n.durationFrames > 0,
  );
  if (!hasNotes) return null;

  const tempoEvents = [...song.tempoEvents].sort((a, b) => a.frame - b.frame);
  const envEvents = song.tracks[channel].envelopeEvents.filter(
    (ev) => !(originalFrame !== null && originalFrame > 0 && ev.frame === originalFrame),
  );
  const boundaries = collectChannelBoundaries(song, channel, totalFrames, {
    tempoEvents,
    envEvents,
    loop: song.loop,
    finiteLoops: song.finiteLoops,
  });

  return checkSingleBoundary(boundaries, frame, tempoEvents, channel, totalFrames);
}

/**
 * Validates whether placing/moving a tempo event at `frame` with `tempoIndex`
 * creates an unencodable duration right before `frame` or within the new tempo's span.
 */
export function validateTempoEventPlacement(
  song: Song,
  frame: number,
  tempoIndex: number,
  originalFrame: number | null = null,
): string | null {
  const totalFrames = computeTotalFrames(song, song.loop, song.finiteLoops);
  if (totalFrames === 0) return null;

  let nextTempos = song.tempoEvents.filter((ev) => ev.frame !== frame);
  if (originalFrame !== null && originalFrame > 0 && originalFrame !== frame) {
    nextTempos = nextTempos.filter((ev) => ev.frame !== originalFrame);
  }
  nextTempos = [...nextTempos, { frame, tempoIndex }].sort((a, b) => a.frame - b.frame);

  const nextTempoEvent = nextTempos.find((ev) => ev.frame > frame);
  const affectedEnd = nextTempoEvent ? Math.min(nextTempoEvent.frame, totalFrames) : totalFrames;

  for (const ch of CHANNELS) {
    const hasNotes = song.tracks[ch].notes.some(
      (n) => n.startFrame < totalFrames && n.durationFrames > 0,
    );
    if (!hasNotes) continue;

    const envEvents = ch === 'tri' ? [] : song.tracks[ch].envelopeEvents;
    const boundaries = collectChannelBoundaries(song, ch, totalFrames, {
      tempoEvents: nextTempos,
      envEvents,
      loop: song.loop,
      finiteLoops: song.finiteLoops,
    });

    // Check span immediately preceding `frame` (split by the new tempo event)
    if (frame > 0 && frame < totalFrames) {
      let prev: number | undefined;
      for (const b of boundaries) {
        if (b < frame) prev = b;
        else break;
      }
      if (prev !== undefined) {
        const span = frame - prev;
        const prevTempo = getTempoAtFrame(nextTempos, prev);
        if (decomposeDuration(span, prevTempo) === null) {
          return formatEncodeError(ch, prev, span, prevTempo);
        }
      }
    }

    // Check all spans governed by the new tempo [frame, affectedEnd]
    for (let i = 0; i < boundaries.length - 1; i++) {
      const f0 = boundaries[i];
      const f1 = boundaries[i + 1];
      if (f1 <= frame) continue;
      if (f0 >= affectedEnd) break;
      const span = f1 - f0;
      if (span <= 0) continue;
      if (decomposeDuration(span, tempoIndex) === null) {
        return formatEncodeError(ch, f0, span, tempoIndex);
      }
    }
  }

  return null;
}

export interface LoopValidationResult {
  readonly boundsError: string | null;
  readonly startError: string | null;
  readonly endError: string | null;
}

/**
 * Validates loop nesting bounds and checks `startFrame` and `endFrame` independently
 * across all active channels so fixing one boundary immediately clears its error.
 */
export function validateLoopEventPlacement(
  song: Song,
  startFrame: number,
  endFrame: number,
  repeatCount: number,
  editedInfinite: boolean,
  editedFiniteId: string | null,
): LoopValidationResult {
  let candidateLoop: SongLoop | null;
  let candidateFinite: FiniteLoop[];

  if (repeatCount === 0) {
    candidateLoop = { startFrame, endFrame };
    candidateFinite =
      editedFiniteId !== null
        ? song.finiteLoops.filter((l) => l.id !== editedFiniteId)
        : [...song.finiteLoops];
  } else {
    candidateLoop = editedInfinite ? null : song.loop;
    const id = editedFiniteId ?? '__preview_loop__';
    candidateFinite = [
      ...song.finiteLoops.filter((l) => l.id !== id),
      { id, startFrame, endFrame, repeatCount },
    ].sort((a, b) => a.startFrame - b.startFrame);
  }

  const boundsError = validateFiniteLoops(candidateFinite, candidateLoop);
  if (boundsError) {
    return { boundsError, startError: null, endError: null };
  }

  const totalFrames = computeTotalFrames(song, candidateLoop, candidateFinite);
  if (totalFrames === 0) {
    return { boundsError: null, startError: null, endError: null };
  }

  const tempoEvents = [...song.tempoEvents].sort((a, b) => a.frame - b.frame);
  let startError: string | null = null;
  let endError: string | null = null;

  for (const ch of CHANNELS) {
    const hasNotes = song.tracks[ch].notes.some(
      (n) => n.startFrame < totalFrames && n.durationFrames > 0,
    );
    if (!hasNotes) continue;

    const envEvents = ch === 'tri' ? [] : song.tracks[ch].envelopeEvents;
    // Collect existing boundaries excluding the candidate loop itself so we actually test
    // whether inserting startFrame / endFrame splits any existing span into an unencodable length.
    const baseLoop = repeatCount === 0 || editedInfinite ? null : song.loop;
    const baseFinite =
      editedFiniteId !== null
        ? song.finiteLoops.filter((l) => l.id !== editedFiniteId)
        : song.finiteLoops;
    const baseBoundaries = collectChannelBoundaries(song, ch, totalFrames, {
      tempoEvents,
      envEvents,
      loop: baseLoop,
      finiteLoops: baseFinite,
    });

    if (!startError) {
      const withEnd = baseBoundaries.includes(endFrame)
        ? baseBoundaries
        : [...baseBoundaries, endFrame].sort((a, b) => a - b);
      startError = checkSingleBoundary(withEnd, startFrame, tempoEvents, ch, totalFrames);
    }
    if (!endError) {
      const withStart = baseBoundaries.includes(startFrame)
        ? baseBoundaries
        : [...baseBoundaries, startFrame].sort((a, b) => a - b);
      if (endFrame === totalFrames) {
        // For $D0 endFrame === totalFrames, check the final span ending at totalFrames
        let prev: number | undefined;
        for (const b of withStart) {
          if (b < endFrame) prev = b;
          else break;
        }
        if (prev !== undefined) {
          const span = endFrame - prev;
          const tempo = getTempoAtFrame(tempoEvents, prev);
          if (decomposeDuration(span, tempo) === null) {
            endError = formatEncodeError(ch, prev, span, tempo);
          }
        }
      } else {
        endError = checkSingleBoundary(withStart, endFrame, tempoEvents, ch, totalFrames);
      }
    }
  }

  return { boundsError: null, startError, endError };
}
