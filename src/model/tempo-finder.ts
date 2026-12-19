import { LUT_NOTE_LENGTHS, NTSC_FRAME_RATE } from '../engine/index.ts';
import { getTempoDurations } from './durations.ts';
import type { BeatUnit } from './song-types.ts';

export const FRAMES_PER_MINUTE = NTSC_FRAME_RATE * 60;

export type SubdivisionStatus = 'exact' | 'approx' | 'missing';

export interface TempoSubdivisions {
  readonly half: SubdivisionStatus;
  readonly quarter: SubdivisionStatus;
  readonly eighth: SubdivisionStatus;
  readonly sixteenth: SubdivisionStatus;
  readonly thirtysecond: SubdivisionStatus;
  readonly dotted: SubdivisionStatus;
  readonly triplets: SubdivisionStatus;
}

export interface TempoCandidate {
  readonly tempoIndex: number;
  readonly hexOpcode: string;
  readonly beatFrames: number;
  readonly barFrames: number;
  readonly actualBpm: number;
  /** Signed percentage error vs targetBpm (0 when no targetBpm given). */
  readonly errorPercent: number;
  readonly subdivisions: TempoSubdivisions;
  /** Higher score = more exact musical subdivisions available (used as tie-breaker). */
  readonly exactScore: number;
}

export interface TempoSearchOptions {
  readonly targetBpm: number | null;
  readonly beatsPerBar?: number;
  readonly requireEighth?: boolean;
  readonly requireSixteenth?: boolean;
  readonly requireThirtysecond?: boolean;
  readonly requireDotted?: boolean;
  readonly requireTriplets?: boolean;
  readonly minBpm?: number;
  readonly maxBpm?: number;
}

export type NoteValueKind =
  | 'whole'
  | 'dotted-half'
  | 'half'
  | 'dotted-quarter'
  | 'quarter'
  | 'dotted-eighth'
  | 'eighth'
  | 'dotted-sixteenth'
  | 'sixteenth'
  | 'dotted-thirtysecond'
  | 'thirtysecond'
  | 'sixtyfourth'
  | 'triplet-half'
  | 'triplet-quarter'
  | 'triplet-eighth'
  | 'triplet-sixteenth'
  | 'frames';

export interface RelativeDurationLabel {
  readonly kind: NoteValueKind;
  readonly text: string;
  readonly description: string;
  readonly frames: number;
}

function checkDuration(tableSet: ReadonlySet<number>, target: number): SubdivisionStatus {
  if (target < 1) return 'missing';
  if (Number.isInteger(target) && tableSet.has(target)) {
    return 'exact';
  }
  for (const d of tableSet) {
    if (Math.abs(d - target) <= 1) {
      return 'approx';
    }
  }
  return 'missing';
}

function bestOf(a: SubdivisionStatus, b: SubdivisionStatus): SubdivisionStatus {
  if (a === 'exact' || b === 'exact') return 'exact';
  if (a === 'approx' || b === 'approx') return 'approx';
  return 'missing';
}

export function evaluateTempoSubdivisions(
  tempoIndex: number,
  beatFrames: number,
): TempoSubdivisions {
  const tableSet = new Set(LUT_NOTE_LENGTHS[tempoIndex]);

  const half = checkDuration(tableSet, beatFrames * 2);
  const quarter = checkDuration(tableSet, beatFrames);
  const eighth = checkDuration(tableSet, beatFrames / 2);
  const sixteenth = checkDuration(tableSet, beatFrames / 4);
  const thirtysecond = checkDuration(tableSet, beatFrames / 8);

  const dottedQuarter = checkDuration(tableSet, beatFrames * 1.5);
  const dottedEighth = checkDuration(tableSet, beatFrames * 0.75);
  const dotted = bestOf(dottedQuarter, dottedEighth);

  const tripletQuarter = checkDuration(tableSet, (beatFrames * 2) / 3);
  const tripletEighth = checkDuration(tableSet, beatFrames / 3);
  const tripletSixteenth = checkDuration(tableSet, beatFrames / 6);
  const triplets = bestOf(tripletEighth, bestOf(tripletQuarter, tripletSixteenth));

  return { half, quarter, eighth, sixteenth, thirtysecond, dotted, triplets };
}

/**
 * Evaluates every practical `(tempoIndex, beatFrames)` pair across FF1's 6 tempo tables
 * ($F9-$FE) and ranks them by closeness to `targetBpm` (or subdivision richness when
 * `targetBpm` is null).
 */
export function findTempoMatches(options: TempoSearchOptions): TempoCandidate[] {
  const beatsPerBar = Math.max(1, Math.floor(options.beatsPerBar ?? 4));
  const minBpm = options.minBpm ?? 45;
  const maxBpm = options.maxBpm ?? 260;
  const targetBpm =
    options.targetBpm !== null && Number.isFinite(options.targetBpm) && options.targetBpm > 0
      ? options.targetBpm
      : null;

  const candidates: TempoCandidate[] = [];

  for (let tempoIndex = 0; tempoIndex < LUT_NOTE_LENGTHS.length; tempoIndex++) {
    const durations = getTempoDurations(tempoIndex);
    const hexOpcode = `$${(0xf9 + tempoIndex).toString(16).toUpperCase()}`;

    for (const opt of durations) {
      const beatFrames = opt.frames;
      const actualBpm = FRAMES_PER_MINUTE / beatFrames;
      if (actualBpm < minBpm || actualBpm > maxBpm) continue;

      const subdivisions = evaluateTempoSubdivisions(tempoIndex, beatFrames);

      if (options.requireEighth && subdivisions.eighth !== 'exact') continue;
      if (options.requireSixteenth && subdivisions.sixteenth !== 'exact') continue;
      if (options.requireThirtysecond && subdivisions.thirtysecond !== 'exact') continue;
      if (options.requireDotted && subdivisions.dotted !== 'exact') continue;
      if (options.requireTriplets && subdivisions.triplets !== 'exact') continue;

      const exactScore =
        (subdivisions.half === 'exact' ? 1 : 0) +
        (subdivisions.quarter === 'exact' ? 1 : 0) +
        (subdivisions.eighth === 'exact' ? 2 : 0) +
        (subdivisions.sixteenth === 'exact' ? 2 : 0) +
        (subdivisions.thirtysecond === 'exact' ? 1 : 0) +
        (subdivisions.dotted === 'exact' ? 1 : 0) +
        (subdivisions.triplets === 'exact' ? 1 : 0);

      const errorPercent =
        targetBpm !== null ? ((actualBpm - targetBpm) / targetBpm) * 100 : 0;

      candidates.push({
        tempoIndex,
        hexOpcode,
        beatFrames,
        barFrames: beatFrames * beatsPerBar,
        actualBpm,
        errorPercent,
        subdivisions,
        exactScore,
      });
    }
  }

  candidates.sort((a, b) => {
    if (targetBpm !== null) {
      const errDiff = Math.abs(a.errorPercent) - Math.abs(b.errorPercent);
      if (Math.abs(errDiff) > 0.05) return errDiff;
    }
    if (b.exactScore !== a.exactScore) return b.exactScore - a.exactScore;
    if (a.tempoIndex !== b.tempoIndex) return a.tempoIndex - b.tempoIndex;
    return b.beatFrames - a.beatFrames;
  });

  return candidates;
}

const RELATIVE_RATIOS: readonly {
  readonly num: number;
  readonly den: number;
  readonly kind: NoteValueKind;
  readonly text: string;
  readonly description: string;
}[] = [
  { num: 1, den: 1, kind: 'whole', text: '1', description: 'Whole note' },
  { num: 3, den: 4, kind: 'dotted-half', text: '1/2.', description: 'Dotted half' },
  { num: 1, den: 2, kind: 'half', text: '1/2', description: 'Half note' },
  { num: 3, den: 8, kind: 'dotted-quarter', text: '1/4.', description: 'Dotted quarter' },
  { num: 1, den: 3, kind: 'triplet-half', text: '1/2T', description: 'Half triplet' },
  { num: 1, den: 4, kind: 'quarter', text: '1/4', description: 'Quarter note' },
  { num: 3, den: 16, kind: 'dotted-eighth', text: '1/8.', description: 'Dotted 8th' },
  { num: 1, den: 6, kind: 'triplet-quarter', text: '1/4T', description: 'Quarter triplet' },
  { num: 1, den: 8, kind: 'eighth', text: '1/8', description: '8th note' },
  { num: 3, den: 32, kind: 'dotted-sixteenth', text: '1/16.', description: 'Dotted 16th' },
  { num: 1, den: 12, kind: 'triplet-eighth', text: '1/8T', description: '8th triplet' },
  { num: 1, den: 16, kind: 'sixteenth', text: '1/16', description: '16th note' },
  { num: 3, den: 64, kind: 'dotted-thirtysecond', text: '1/32.', description: 'Dotted 32nd' },
  { num: 1, den: 24, kind: 'triplet-sixteenth', text: '1/16T', description: '16th triplet' },
  { num: 1, den: 32, kind: 'thirtysecond', text: '1/32', description: '32nd note' },
  { num: 1, den: 64, kind: 'sixtyfourth', text: '1/64', description: '64th note' },
];

/**
 * Classifies a frame duration relative to the active bar's time signature
 * (`barFrames` spanning `subdivisions` beats of note value `1 / beatUnit`, e.g.
 * 7/4 -> `barFrames = 224, subdivisions = 7, beatUnit = 4` -> quarter = 32f, 16th = 8f).
 * Falls back to `${frames}f` when not an exact musical note value.
 */
export function classifyBarRelativeDuration(
  frames: number,
  barFrames: number,
  subdivisions = 4,
  beatUnit: BeatUnit = 4,
): RelativeDurationLabel {
  const subs = Math.max(1, Math.round(subdivisions));
  const unit = Math.max(1, Math.round(beatUnit));
  if (barFrames > 0 && frames > 0) {
    for (const ratio of RELATIVE_RATIOS) {
      if (frames * ratio.den * subs === barFrames * unit * ratio.num) {
        return {
          kind: ratio.kind,
          text: ratio.text,
          description: ratio.description,
          frames,
        };
      }
    }
  }

  return {
    kind: 'frames',
    text: `${frames}f`,
    description: `${frames} frames`,
    frames,
  };
}
