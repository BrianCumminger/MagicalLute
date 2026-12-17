import { LUT_NOTE_LENGTHS } from '../engine/index.ts';
import type { SongNote, TempoEvent } from './song-types.ts';

export interface DurationOption {
  /** Low-nibble FF1 length code (0..15). */
  readonly lengthIndex: number;
  /** Duration in 60 Hz frames. */
  readonly frames: number;
}

/**
 * Returns the unique valid note/rest durations for a tempo table (0..5),
 * preserving FF1's original tempo-table order (dropping duplicate frame entries).
 */
export function getTempoDurations(tempoIndex: number): readonly DurationOption[] {
  const table = LUT_NOTE_LENGTHS[clampTempoIndex(tempoIndex)];
  const seen = new Set<number>();
  const result: DurationOption[] = [];

  for (let i = 0; i < table.length; i++) {
    const frames = table[i];
    if (!seen.has(frames)) {
      seen.add(frames);
      result.push({ lengthIndex: i, frames });
    }
  }

  return result;
}

/**
 * Returns the unique valid durations for a tempo table sorted ascending by frames
 * (used for +/- length stepping and drag snapping).
 */
export function getSortedTempoDurations(tempoIndex: number): readonly DurationOption[] {
  return [...getTempoDurations(tempoIndex)].sort((a, b) => a.frames - b.frames);
}

/**
 * Steps from `currentFrames` to the next longer (+1) or shorter (-1) valid
 * duration in the given tempo table.
 */
export function stepDuration(
  tempoIndex: number,
  currentFrames: number,
  direction: 1 | -1,
): number {
  const sorted = getSortedTempoDurations(tempoIndex);
  if (sorted.length === 0) return currentFrames;

  if (direction > 0) {
    for (const opt of sorted) {
      if (opt.frames > currentFrames) return opt.frames;
    }
    return sorted[sorted.length - 1].frames;
  } else {
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].frames < currentFrames) return sorted[i].frames;
    }
    return sorted[0].frames;
  }
}

/**
 * Snaps a dragged frame duration to the closest single valid length in the tempo table.
 */
export function snapToValidDuration(rawFrames: number, tempoIndex: number): number {
  const sorted = getSortedTempoDurations(tempoIndex);
  let best = sorted[0].frames;
  let bestDist = Math.abs(rawFrames - best);

  for (let i = 1; i < sorted.length; i++) {
    const dist = Math.abs(rawFrames - sorted[i].frames);
    if (dist < bestDist) {
      best = sorted[i].frames;
      bestDist = dist;
    }
  }

  return best;
}

/**
 * Decomposes `totalFrames` into the minimum number of FF1 length codes (0..15)
 * from `LUT_NOTE_LENGTHS[tempoIndex]`.
 *
 * Returns:
 * - `[]` if `totalFrames === 0`
 * - `number[]` of FF1 length indices (largest-first) if representable
 * - `null` if `totalFrames` cannot be expressed as a sum of lengths in this tempo
 *   (e.g. 5 frames in Tempo 0 where all lengths are multiples of 12).
 */
export function decomposeDuration(totalFrames: number, tempoIndex: number): number[] | null {
  if (!Number.isInteger(totalFrames) || totalFrames < 0) return null;
  if (totalFrames === 0) return [];

  const options = getSortedTempoDurations(tempoIndex);
  // Descending order so ties pick the largest chunk first (cleaner bytecode).
  const desc = [...options].reverse();

  // Fast path: exact single-entry match.
  for (const opt of desc) {
    if (opt.frames === totalFrames) {
      return [opt.lengthIndex];
    }
  }

  // Shortest-path DP over [0..totalFrames].
  const INF = 0x3fffffff;
  const minCoins = new Int32Array(totalFrames + 1);
  const chosenIdx = new Int16Array(totalFrames + 1);
  const chosenFrames = new Int16Array(totalFrames + 1);
  minCoins.fill(INF);
  minCoins[0] = 0;

  for (let f = 1; f <= totalFrames; f++) {
    let bestCount = INF;
    let bestLenIdx = -1;
    let bestLenFrames = 0;

    for (let k = 0; k < desc.length; k++) {
      const opt = desc[k];
      if (opt.frames <= f) {
        const candidate = minCoins[f - opt.frames] + 1;
        if (candidate < bestCount) {
          bestCount = candidate;
          bestLenIdx = opt.lengthIndex;
          bestLenFrames = opt.frames;
        }
      }
    }

    minCoins[f] = bestCount;
    chosenIdx[f] = bestLenIdx;
    chosenFrames[f] = bestLenFrames;
  }

  if (minCoins[totalFrames] >= INF) {
    return null;
  }

  const result: number[] = [];
  let rem = totalFrames;
  while (rem > 0) {
    result.push(chosenIdx[rem]);
    rem -= chosenFrames[rem];
  }

  // Order largest chunks first for clean, deterministic output.
  const table = LUT_NOTE_LENGTHS[clampTempoIndex(tempoIndex)];
  result.sort((a, b) => table[b] - table[a]);
  return result;
}

export function canEncodeDuration(totalFrames: number, tempoIndex: number): boolean {
  return decomposeDuration(totalFrames, tempoIndex) !== null;
}

/**
 * Checks whether a gap `[startFrame, endFrame)` can be cleanly encoded with rests,
 * automatically splitting across any global tempo changes inside the span.
 */
export function canEncodeSpan(
  startFrame: number,
  endFrame: number,
  tempoEvents: readonly TempoEvent[],
): boolean {
  if (endFrame < startFrame) return false;
  if (endFrame === startFrame) return true;

  let cursor = startFrame;
  let activeTempo = getActiveTempo(tempoEvents, cursor);

  for (const ev of tempoEvents) {
    if (ev.frame > cursor && ev.frame < endFrame) {
      if (!canEncodeDuration(ev.frame - cursor, activeTempo)) {
        return false;
      }
      cursor = ev.frame;
      activeTempo = ev.tempoIndex;
    }
  }

  return canEncodeDuration(endFrame - cursor, activeTempo);
}

/**
 * Checks whether inserting a note at `candidateFrame` on a track leaves a valid
 * encodable rest gap from the preceding note (or frame 0).
 */
export function isValidInsertFrame(
  notes: readonly SongNote[],
  candidateFrame: number,
  tempoEvents: readonly TempoEvent[],
): boolean {
  if (!Number.isInteger(candidateFrame) || candidateFrame < 0) return false;

  let prevEnd = 0;
  for (const note of notes) {
    if (note.startFrame < candidateFrame) {
      const end = note.startFrame + note.durationFrames;
      if (end > candidateFrame) {
        // Inserting inside an existing note would trim it; check trimmed note duration is valid.
        return canEncodeSpan(note.startFrame, candidateFrame, tempoEvents);
      }
      prevEnd = Math.max(prevEnd, end);
    } else {
      break;
    }
  }

  return canEncodeSpan(prevEnd, candidateFrame, tempoEvents);
}

/** Returns the greatest common divisor of all durations in a tempo table (useful as base snap grid). */
export function getTempoStepGcd(tempoIndex: number): number {
  const durations = getTempoDurations(tempoIndex);
  let g = durations[0]?.frames ?? 1;
  for (let i = 1; i < durations.length; i++) {
    g = gcd(g, durations[i].frames);
  }
  return g;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

function clampTempoIndex(tempoIndex: number): number {
  return Math.max(0, Math.min(LUT_NOTE_LENGTHS.length - 1, Math.floor(tempoIndex)));
}

function getActiveTempo(tempoEvents: readonly TempoEvent[], frame: number): number {
  let tempo = 0;
  for (const ev of tempoEvents) {
    if (ev.frame <= frame) {
      tempo = ev.tempoIndex;
    } else {
      break;
    }
  }
  return tempo;
}
