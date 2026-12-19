import { LUT_NOTE_LENGTHS } from '../engine/index.ts';
import type { ChannelId } from '../types/index.ts';
import { decomposeDuration } from './durations.ts';
import {
  createNoteId,
  getTempoAtFrame,
  type Song,
  type SongNote,
  type SquareEnvelopeEvent,
  type TempoEvent,
} from './song-types.ts';

/**
 * Atomic timed sound event (one FF1 note or rest byte) together with the exact
 * channel state required when it executes.
 */
export interface PlayableAtom {
  readonly kind: 'note' | 'rest';
  /** 0..11 for note, -1 for rest. */
  readonly semitone: number;
  /** 0..15 index into the active tempo table. */
  readonly lenIndex: number;
  /** 0..5 FF1 tempo table index ($F9-$FE). */
  readonly tempo: number;
  /** 0..3 for note, -1 for rest (octave does not affect rests). */
  readonly octave: number;
  /** 0..15 for sq1/sq2, -1 for tri. */
  readonly envPattern: number;
  /** 0..15 for sq1/sq2, -1 for tri. */
  readonly envSpeed: number;
}

export interface ChannelSegment {
  readonly atoms: readonly PlayableAtom[];
  /** Explicit user song-wide finite loop repeat count (1..7 -> $D1-$D7). No nested $D1-$D7 allowed inside. */
  readonly userFiniteRepeat?: number;
  /** True on the segment where a song-wide $D0 infinite loop begins. */
  readonly isInfiniteLoopStart?: boolean;
}

export interface OptimizedTrackResult {
  readonly bytes: Uint8Array;
  /** Number of per-track $D1-$D7 loops automatically inserted by the optimizer. */
  readonly autoLoopsInserted: number;
  /** True if the entire $D0 infinite loop body was folded to a shorter exact period. */
  readonly infiniteLoopFolded: boolean;
  /** True if matching intro suffix atoms were folded into the $D0 loop body. */
  readonly introSuffixFolded: boolean;
  /** True if trailing silence on a shorter non-looping track used a 4-byte `$C0 $D0 <self>` loop. */
  readonly trailingSilenceLooped: boolean;
}

interface ChannelEmitState {
  tempo: number;
  octave: number;
  envPattern: number;
  envSpeed: number;
}

interface StateSpanSummary {
  firstTempo: number;
  lastTempo: number;
  firstOctave: number;
  lastOctave: number;
  firstEnvPattern: number;
  lastEnvPattern: number;
  firstEnvSpeed: number;
  lastEnvSpeed: number;
}

const MAX_DP_LOOP_PERIOD = 256;
const MAX_FF1_REPEAT_PLAYS = 8; // $D7 repeats 7 extra times = 8 total plays

/**
 * Removes tempo events that do not change the already-active tempo (keeping frame 0).
 * Also deduplicates multiple events at the same frame (last one wins).
 */
export function pruneRedundantTempoEvents(events: readonly TempoEvent[]): TempoEvent[] {
  const byFrame = new Map<number, number>();
  for (const ev of events) {
    byFrame.set(ev.frame, ev.tempoIndex);
  }
  const sorted = Array.from(byFrame.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([frame, tempoIndex]) => ({ frame, tempoIndex }));

  if (sorted.length === 0) {
    return [{ frame: 0, tempoIndex: 5 }];
  }

  const pruned: TempoEvent[] = [sorted[0]];
  let activeTempo = sorted[0].tempoIndex;
  for (let i = 1; i < sorted.length; i++) {
    const ev = sorted[i];
    if (ev.tempoIndex === activeTempo) continue;
    pruned.push(ev);
    activeTempo = ev.tempoIndex;
  }
  return pruned;
}

/**
 * Removes envelope pattern and speed events that do not change the already-active value
 * (preserving frame 0 initial events). Deduplicates same-frame same-kind events.
 */
export function pruneRedundantEnvelopeEvents(
  events: readonly SquareEnvelopeEvent[],
): SquareEnvelopeEvent[] {
  const byFrameKind = new Map<string, SquareEnvelopeEvent>();
  for (const ev of events) {
    byFrameKind.set(`${ev.frame}:${ev.kind}`, ev);
  }

  const sorted = Array.from(byFrameKind.values()).sort((a, b) => {
    if (a.frame !== b.frame) return a.frame - b.frame;
    return a.kind === b.kind ? 0 : a.kind === 'pattern' ? -1 : 1;
  });

  const pruned: SquareEnvelopeEvent[] = [];
  let activePattern = -1;
  let activeSpeed = -1;

  for (const ev of sorted) {
    if (ev.kind === 'pattern') {
      if (ev.frame > 0 && ev.value === activePattern) continue;
      activePattern = ev.value;
      pruned.push(ev);
    } else {
      if (ev.frame > 0 && ev.value === activeSpeed) continue;
      activeSpeed = ev.value;
      pruned.push(ev);
    }
  }
  return pruned;
}

export interface RedundantDataCleanupStats {
  readonly removedTempoEvents: number;
  readonly removedEnvelopeEvents: number;
  readonly mergedTriangleNotes: number;
  readonly totalChanges: number;
}

/**
 * Cleans redundant data directly in the editable `Song` model using the same rules as the
 * export optimizer:
 * - Removes no-op tempo changes (`pruneRedundantTempoEvents`).
 * - Removes no-op Sq1/Sq2 envelope pattern & speed changes (`pruneRedundantEnvelopeEvents`).
 * - Combines contiguous identical-pitch Triangle notes (within the same tempo and loop region)
 *   whenever they can be cleanly replaced by strictly fewer valid single-length notes.
 */
export function removeRedundantSongData(song: Song): {
  readonly song: Song;
  readonly stats: RedundantDataCleanupStats;
} {
  const prunedTempos = pruneRedundantTempoEvents(song.tempoEvents);
  const prunedSq1Env = pruneRedundantEnvelopeEvents(song.tracks.sq1.envelopeEvents);
  const prunedSq2Env = pruneRedundantEnvelopeEvents(song.tracks.sq2.envelopeEvents);

  const removedTempoEvents = Math.max(0, song.tempoEvents.length - prunedTempos.length);
  const removedEnvelopeEvents =
    Math.max(0, song.tracks.sq1.envelopeEvents.length - prunedSq1Env.length) +
    Math.max(0, song.tracks.sq2.envelopeEvents.length - prunedSq2Env.length);

  // Boundaries that Triangle note merging must not cross
  const stopFrames = new Set<number>([0]);
  for (const ev of prunedTempos) {
    if (ev.frame > 0) stopFrames.add(ev.frame);
  }
  if (song.loop !== null) {
    stopFrames.add(song.loop.startFrame);
    stopFrames.add(song.loop.endFrame);
  }
  for (const fl of song.finiteLoops) {
    stopFrames.add(fl.startFrame);
    stopFrames.add(fl.endFrame);
  }

  const { notes: cleanedTriNotes, mergedCount: mergedTriangleNotes } = combineCleanTriangleNotes(
    song.tracks.tri.notes,
    prunedTempos,
    stopFrames,
  );

  const totalChanges = removedTempoEvents + removedEnvelopeEvents + mergedTriangleNotes;
  if (totalChanges === 0) {
    return {
      song,
      stats: { removedTempoEvents: 0, removedEnvelopeEvents: 0, mergedTriangleNotes: 0, totalChanges: 0 },
    };
  }

  return {
    song: {
      ...song,
      tempoEvents: prunedTempos,
      tracks: {
        sq1: {
          ...song.tracks.sq1,
          envelopeEvents: prunedSq1Env,
        },
        sq2: {
          ...song.tracks.sq2,
          envelopeEvents: prunedSq2Env,
        },
        tri: {
          notes: cleanedTriNotes,
        },
      },
    },
    stats: {
      removedTempoEvents,
      removedEnvelopeEvents,
      mergedTriangleNotes,
      totalChanges,
    },
  };
}

function combineCleanTriangleNotes(
  notes: readonly SongNote[],
  tempoEvents: readonly TempoEvent[],
  stopFrames: ReadonlySet<number>,
): { readonly notes: SongNote[]; readonly mergedCount: number } {
  const sorted = [...notes].sort((a, b) => a.startFrame - b.startFrame);
  const out: SongNote[] = [];
  let mergedCount = 0;

  let i = 0;
  while (i < sorted.length) {
    // Collect maximal run of directly adjacent same-pitch notes not crossing any stop boundary
    const run: SongNote[] = [sorted[i]];
    let j = i + 1;
    while (j < sorted.length) {
      const prev = run[run.length - 1];
      const next = sorted[j];
      const seam = prev.startFrame + prev.durationFrames;
      if (next.pitch === prev.pitch && next.startFrame === seam && !stopFrames.has(seam)) {
        run.push(next);
        j++;
      } else {
        break;
      }
    }

    if (run.length >= 2) {
      const runStart = run[0].startFrame;
      let runTotal = 0;
      for (const n of run) runTotal += n.durationFrames;

      const tempo = getTempoAtFrame(tempoEvents, runStart);
      const lenIndices = decomposeDuration(runTotal, tempo);

      // Only replace the run if decomposing yields strictly fewer valid single-length notes
      if (lenIndices !== null && lenIndices.length < run.length) {
        let cursor = runStart;
        for (let k = 0; k < lenIndices.length; k++) {
          const dur = LUT_NOTE_LENGTHS[tempo][lenIndices[k]];
          out.push({
            id: k === 0 ? run[0].id : createNoteId(),
            startFrame: cursor,
            durationFrames: dur,
            pitch: run[0].pitch,
          });
          cursor += dur;
        }
        mergedCount += run.length - lenIndices.length;
        i = j;
        continue;
      }
    }

    for (const n of run) out.push(n);
    i = j;
  }

  return { notes: out, mergedCount };
}

/**
 * Emits size-optimized FF1 bytecode for a single channel:
 * - Prunes redundant tempo, envelope pattern/speed, and octave re-emissions across loop boundaries.
 * - Folds fully periodic `$D0` loop bodies to their shortest exact period on this channel.
 * - Folds matching intro suffixes into the `$D0` loop body (shifting `$D0` earlier).
 * - Finds the globally byte-minimal set of non-overlapping per-track `$D1-$D7` loops in every
 *   linear segment via 1D dynamic programming.
 * - Replaces long trailing silence on shorter non-looping (`$FF`) tracks with a 4-byte
 *   `$C0 $D0 <self>` loop when another channel emits `$FF` at `totalFrames`.
 */
export function emitOptimizedChannelBytes(
  channel: ChannelId,
  inputSegments: readonly ChannelSegment[],
  targetBase: number,
  hasInfiniteLoop: boolean,
  allowTrailingSilenceLoop = false,
): OptimizedTrackResult {
  const baseSegments = inputSegments.slice();
  let infiniteLoopFolded = false;

  // 1) $D0 infinite-loop period folding: if the entire $D0 region on this channel is a single
  // linear segment made of exact repetitions of a shorter period P, loop just P infinitely.
  const d0Idx = hasInfiniteLoop ? baseSegments.findIndex((s) => s.isInfiniteLoopStart) : -1;
  if (d0Idx >= 0 && d0Idx === baseSegments.length - 1 && !baseSegments[d0Idx].userFiniteRepeat) {
    const body = baseSegments[d0Idx].atoms;
    const shortestPeriod = findShortestExactPeriod(body, channel);
    if (shortestPeriod > 0 && shortestPeriod < body.length) {
      baseSegments[d0Idx] = {
        ...baseSegments[d0Idx],
        atoms: body.slice(0, shortestPeriod),
      };
      infiniteLoopFolded = true;
    }
  }

  let best = emitSegmentsCore(channel, baseSegments, targetBase, hasInfiniteLoop, false);
  let introSuffixFolded = false;
  let trailingSilenceLooped = false;

  // 2) Intro-to-$D0 suffix folding: if atoms at the end of the intro match the end of the
  // $D0 loop body, shift $D0 earlier and drop the duplicate tail. Keep only if strictly smaller.
  if (hasInfiniteLoop) {
    const foldedSegments = tryFoldIntroSuffixIntoLoop(baseSegments, channel);
    if (foldedSegments !== null) {
      const cand = emitSegmentsCore(channel, foldedSegments, targetBase, true, false);
      if (cand.bytes.length < best.bytes.length) {
        best = cand;
        introSuffixFolded = true;
      }
    }

    // 2b) Pure-silence $D0 folding: if the entire $D0 loop body on this channel is pure rests
    // (with no envelope changes), drop any trailing intro rests right before it and jump straight
    // into a 4-byte `$C0 $D0 <self>` infinite rest loop.
    const silentTrimmed = tryFoldSilentInfiniteLoop(baseSegments, channel);
    if (silentTrimmed !== null) {
      const cand = emitSegmentsCore(channel, silentTrimmed, targetBase, false, true);
      if (cand.bytes.length < best.bytes.length) {
        best = cand;
        infiniteLoopFolded = true;
        trailingSilenceLooped = true;
      }
    }
  }

  // 3) 4-byte looping trailing silence ($C0 $D0 <self>) on shorter channels in non-looping songs.
  if (!hasInfiniteLoop && allowTrailingSilenceLoop && baseSegments.length > 0) {
    const trimmed = tryTrimTrailingSilence(baseSegments, channel);
    if (trimmed !== null) {
      const cand = emitSegmentsCore(channel, trimmed, targetBase, false, true);
      if (cand.bytes.length < best.bytes.length) {
        best = cand;
        trailingSilenceLooped = true;
      }
    }
  }

  return {
    bytes: best.bytes,
    autoLoopsInserted: best.autoLoopsInserted,
    infiniteLoopFolded,
    introSuffixFolded,
    trailingSilenceLooped,
  };
}

function tryFoldIntroSuffixIntoLoop(
  inputSegments: readonly ChannelSegment[],
  channel: ChannelId,
): ChannelSegment[] | null {
  const segments = inputSegments.slice();
  let currentD0Idx = segments.findIndex((s) => s.isInfiniteLoopStart);
  let foldedAny = false;

  while (currentD0Idx > 0) {
    const introSeg = segments[currentD0Idx - 1];
    const d0StartSeg = segments[currentD0Idx];
    const d0EndSeg = segments[segments.length - 1];
    if (
      introSeg.userFiniteRepeat !== undefined ||
      d0StartSeg.userFiniteRepeat !== undefined ||
      d0EndSeg.userFiniteRepeat !== undefined
    ) {
      break;
    }

    const intro = introSeg.atoms;
    const loopEnd = d0EndSeg.atoms;
    let k = 0;
    while (
      k < intro.length &&
      k < loopEnd.length &&
      atomsEqual(intro[intro.length - 1 - k], loopEnd[loopEnd.length - 1 - k], channel)
    ) {
      k++;
    }
    if (k === 0) break;

    const moved = intro.slice(intro.length - k);
    const nextIntro = intro.slice(0, intro.length - k);

    if (currentD0Idx === segments.length - 1) {
      segments[currentD0Idx] = {
        ...d0StartSeg,
        atoms: [...moved, ...loopEnd.slice(0, loopEnd.length - k)],
      };
    } else {
      segments[currentD0Idx] = {
        ...d0StartSeg,
        atoms: [...moved, ...d0StartSeg.atoms],
      };
      segments[segments.length - 1] = {
        ...d0EndSeg,
        atoms: loopEnd.slice(0, loopEnd.length - k),
      };
    }

    foldedAny = true;

    if (nextIntro.length === 0) {
      segments.splice(currentD0Idx - 1, 1);
      currentD0Idx--;
    } else {
      segments[currentD0Idx - 1] = { ...introSeg, atoms: nextIntro };
    }
  }

  return foldedAny ? segments : null;
}

/**
 * When a channel's entire `$D0` loop body consists solely of rests (with no envelope changes
 * on Square channels), strips any trailing intro rests immediately preceding the loop so the
 * channel can enter a 4-byte `$C0 $D0 <self>` infinite rest loop right after its last note.
 */
function tryFoldSilentInfiniteLoop(
  inputSegments: readonly ChannelSegment[],
  channel: ChannelId,
): ChannelSegment[] | null {
  const d0Idx = inputSegments.findIndex((s) => s.isInfiniteLoopStart);
  if (d0Idx <= 0) return null;

  const d0Atoms = flattenSegmentAtoms(inputSegments, d0Idx, inputSegments.length);
  if (d0Atoms.length === 0) return null;

  const tailPat = d0Atoms[0].envPattern;
  const tailSpd = d0Atoms[0].envSpeed;
  for (const atom of d0Atoms) {
    if (atom.kind !== 'rest') return null;
    if (channel !== 'tri' && (atom.envPattern !== tailPat || atom.envSpeed !== tailSpd)) {
      return null;
    }
  }

  // Trim any trailing rests from linear intro segments right before the silent $D0 loop.
  const intro = inputSegments.slice(0, d0Idx).map((s) => ({
    ...s,
    isInfiniteLoopStart: false,
  }));

  while (intro.length > 0) {
    const last = intro[intro.length - 1];
    if (last.userFiniteRepeat !== undefined) break;

    let end = last.atoms.length;
    while (end > 0) {
      const a = last.atoms[end - 1];
      if (a.kind !== 'rest') break;
      if (channel !== 'tri' && (a.envPattern !== tailPat || a.envSpeed !== tailSpd)) break;
      end--;
    }

    if (end === 0) {
      intro.pop();
    } else {
      if (end < last.atoms.length) {
        intro[intro.length - 1] = { ...last, atoms: last.atoms.slice(0, end) };
      }
      break;
    }
  }

  // Must leave at least one atom emitted before `$C0 $D0 <self>` so tempo is initialized.
  if (intro.length === 0) return null;
  const lastIntroAtoms = intro[intro.length - 1].atoms;
  if (lastIntroAtoms.length === 0) return null;

  // On Square channels, refuse to fold if an envelope change occurs right at the silent tail start.
  if (channel !== 'tri') {
    const prevAtom = lastIntroAtoms[lastIntroAtoms.length - 1];
    if (prevAtom.envPattern !== tailPat || prevAtom.envSpeed !== tailSpd) {
      return null;
    }
  }

  return intro;
}

function tryTrimTrailingSilence(
  inputSegments: readonly ChannelSegment[],
  channel: ChannelId,
): ChannelSegment[] | null {
  const lastIdx = inputSegments.length - 1;
  const lastSeg = inputSegments[lastIdx];
  if (lastSeg.userFiniteRepeat !== undefined || lastSeg.atoms.length < 4) {
    return null;
  }

  const atoms = lastSeg.atoms;
  let trailStart = atoms.length;

  if (channel === 'tri') {
    while (trailStart > 0 && atoms[trailStart - 1].kind === 'rest') {
      trailStart--;
    }
  } else {
    // On Square channels, only trim trailing rests that do NOT introduce a mid-tail envelope change.
    const tailPat = atoms[atoms.length - 1].envPattern;
    const tailSpd = atoms[atoms.length - 1].envSpeed;
    while (
      trailStart > 0 &&
      atoms[trailStart - 1].kind === 'rest' &&
      atoms[trailStart - 1].envPattern === tailPat &&
      atoms[trailStart - 1].envSpeed === tailSpd
    ) {
      trailStart--;
    }
    // Verify the rest's envelope state matches the immediately preceding atom (no envelope switch at trailStart).
    const prevAtom =
      trailStart > 0
        ? atoms[trailStart - 1]
        : lastIdx > 0
          ? inputSegments[lastIdx - 1].atoms[inputSegments[lastIdx - 1].atoms.length - 1]
          : undefined;
    if (!prevAtom || prevAtom.envPattern !== tailPat || prevAtom.envSpeed !== tailSpd) {
      return null;
    }
  }

  const trailCount = atoms.length - trailStart;
  if (trailCount < 4) return null;
  // Must have at least one atom emitted before the trailing silence loop (so tempo is initialized).
  if (trailStart === 0 && lastIdx === 0) return null;

  const trimmed = inputSegments.slice();
  trimmed[lastIdx] = {
    ...lastSeg,
    atoms: atoms.slice(0, trailStart),
  };
  return trimmed;
}

function emitSegmentsCore(
  channel: ChannelId,
  segments: readonly ChannelSegment[],
  targetBase: number,
  hasInfiniteLoop: boolean,
  endWithInfiniteRest: boolean,
): { readonly bytes: Uint8Array; readonly autoLoopsInserted: number } {
  const bytes: number[] = [];
  const state: ChannelEmitState = {
    tempo: -1,
    octave: -1,
    envPattern: -1,
    envSpeed: -1,
  };

  let loopTargetOffset = 0;
  let autoLoopsInserted = 0;

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];

    if (seg.isInfiniteLoopStart) {
      if (bytes.length === 0) {
        // Loop starts at frame 0: keep $D0 target cleanly at offset 0 (same size, $100-friendly).
        loopTargetOffset = 0;
      } else {
        const d0Atoms = flattenSegmentAtoms(segments, sIdx, segments.length);
        const summary = summarizeStateSpan(d0Atoms, channel);
        emitPreLoopState(bytes, state, summary, channel);
        loopTargetOffset = bytes.length;
        invalidateMismatchedLoopState(state, summary, channel);
      }
    }

    if (seg.userFiniteRepeat !== undefined) {
      const summary = summarizeStateSpan(seg.atoms, channel);
      emitPreLoopState(bytes, state, summary, channel);
      const finiteStartOff = bytes.length;
      invalidateMismatchedLoopState(state, summary, channel);

      for (const atom of seg.atoms) {
        emitAtom(bytes, state, atom, channel);
      }

      const targetAddr = (targetBase + finiteStartOff) & 0xffff;
      bytes.push(
        0xd0 | (seg.userFiniteRepeat & 0x07),
        targetAddr & 0xff,
        (targetAddr >> 8) & 0xff,
      );
    } else {
      autoLoopsInserted += emitLinearSegmentWithOptimalLoops(
        channel,
        seg.atoms,
        state,
        bytes,
        targetBase,
      );
    }
  }

  if (hasInfiniteLoop) {
    const targetAddr = (targetBase + loopTargetOffset) & 0xffff;
    bytes.push(0xd0, targetAddr & 0xff, (targetAddr >> 8) & 0xff);
  } else if (endWithInfiniteRest) {
    // 4-byte infinite rest loop ($C0 $D0 <self>); another active channel emits $FF at totalFrames.
    const restAddr = (targetBase + bytes.length) & 0xffff;
    bytes.push(0xc0, 0xd0, restAddr & 0xff, (restAddr >> 8) & 0xff);
  } else {
    bytes.push(0xff);
  }

  return {
    bytes: Uint8Array.from(bytes),
    autoLoopsInserted,
  };
}

function atomsEqual(a: PlayableAtom, b: PlayableAtom, channel: ChannelId): boolean {
  if (a.kind !== b.kind || a.lenIndex !== b.lenIndex || a.tempo !== b.tempo) {
    return false;
  }
  if (a.kind === 'note' && (a.semitone !== b.semitone || a.octave !== b.octave)) {
    return false;
  }
  if (channel !== 'tri' && (a.envPattern !== b.envPattern || a.envSpeed !== b.envSpeed)) {
    return false;
  }
  return true;
}

function findShortestExactPeriod(atoms: readonly PlayableAtom[], channel: ChannelId): number {
  const n = atoms.length;
  if (n < 2) return n;
  const maxPeriod = Math.floor(n / 2);
  for (let p = 1; p <= maxPeriod; p++) {
    if (n % p !== 0) continue;
    let matches = true;
    for (let i = p; i < n; i++) {
      if (!atomsEqual(atoms[i], atoms[i - p], channel)) {
        matches = false;
        break;
      }
    }
    if (matches) return p;
  }
  return n;
}

function flattenSegmentAtoms(
  segments: readonly ChannelSegment[],
  fromIdx: number,
  toIdx: number,
): PlayableAtom[] {
  const out: PlayableAtom[] = [];
  for (let i = fromIdx; i < toIdx; i++) {
    for (const a of segments[i].atoms) {
      out.push(a);
    }
  }
  return out;
}

function summarizeStateSpan(
  atoms: readonly PlayableAtom[],
  channel: ChannelId,
  start = 0,
  end = atoms.length,
): StateSpanSummary {
  const summary: StateSpanSummary = {
    firstTempo: -1,
    lastTempo: -1,
    firstOctave: -1,
    lastOctave: -1,
    firstEnvPattern: -1,
    lastEnvPattern: -1,
    firstEnvSpeed: -1,
    lastEnvSpeed: -1,
  };

  for (let i = start; i < end; i++) {
    const a = atoms[i];
    if (summary.firstTempo === -1) summary.firstTempo = a.tempo;
    summary.lastTempo = a.tempo;

    if (a.kind === 'note') {
      if (summary.firstOctave === -1) summary.firstOctave = a.octave;
      summary.lastOctave = a.octave;
    }

    if (channel !== 'tri') {
      if (summary.firstEnvPattern === -1) summary.firstEnvPattern = a.envPattern;
      summary.lastEnvPattern = a.envPattern;

      if (summary.firstEnvSpeed === -1) summary.firstEnvSpeed = a.envSpeed;
      summary.lastEnvSpeed = a.envSpeed;
    }
  }

  return summary;
}

/**
 * Before a loop target label: for any state variable whose end-of-loop value ALREADY matches
 * its first-needed value inside the loop, emit it once outside the loop if the incoming state differs.
 */
function emitPreLoopState(
  bytes: number[],
  state: ChannelEmitState,
  summary: StateSpanSummary,
  channel: ChannelId,
): void {
  if (
    summary.firstTempo !== -1 &&
    summary.lastTempo === summary.firstTempo &&
    state.tempo !== summary.firstTempo
  ) {
    bytes.push(0xf9 + summary.firstTempo);
    state.tempo = summary.firstTempo;
  }

  if (channel !== 'tri') {
    if (
      summary.firstEnvPattern !== -1 &&
      summary.lastEnvPattern === summary.firstEnvPattern &&
      state.envPattern !== summary.firstEnvPattern
    ) {
      bytes.push(0xe0 + (summary.firstEnvPattern & 0x0f));
      state.envPattern = summary.firstEnvPattern;
    }
    if (
      summary.firstEnvSpeed !== -1 &&
      summary.lastEnvSpeed === summary.firstEnvSpeed &&
      state.envSpeed !== summary.firstEnvSpeed
    ) {
      bytes.push(0xf8, summary.firstEnvSpeed & 0x0f);
      state.envSpeed = summary.firstEnvSpeed;
    }
  }

  if (
    summary.firstOctave !== -1 &&
    summary.lastOctave === summary.firstOctave &&
    state.octave !== summary.firstOctave
  ) {
    bytes.push(0xd8 + summary.firstOctave);
    state.octave = summary.firstOctave;
  }
}

/**
 * Right after a loop target label: any state variable whose end-of-loop value differs from
 * its first-needed value inside the loop MUST be emitted inside the loop body so iterations 2..N
 * restore it cleanly. Invalidating it in `state` forces `emitAtom` to emit it at first use.
 */
function invalidateMismatchedLoopState(
  state: ChannelEmitState,
  summary: StateSpanSummary,
  channel: ChannelId,
): void {
  if (summary.firstTempo !== -1 && summary.lastTempo !== summary.firstTempo) {
    state.tempo = -1;
  }
  if (summary.firstOctave !== -1 && summary.lastOctave !== summary.firstOctave) {
    state.octave = -1;
  }
  if (channel !== 'tri') {
    if (summary.firstEnvPattern !== -1 && summary.lastEnvPattern !== summary.firstEnvPattern) {
      state.envPattern = -1;
    }
    if (summary.firstEnvSpeed !== -1 && summary.lastEnvSpeed !== summary.firstEnvSpeed) {
      state.envSpeed = -1;
    }
  }
}

function countAtomBytes(state: ChannelEmitState, atom: PlayableAtom, channel: ChannelId): number {
  let cost = 1; // note or rest byte itself
  if (atom.tempo !== state.tempo) {
    cost += 1;
    state.tempo = atom.tempo;
  }
  if (channel !== 'tri') {
    if (atom.envPattern !== state.envPattern) {
      cost += 1;
      state.envPattern = atom.envPattern;
    }
    if (atom.envSpeed !== state.envSpeed) {
      cost += 2;
      state.envSpeed = atom.envSpeed;
    }
  }
  if (atom.kind === 'note' && atom.octave !== state.octave) {
    cost += 1;
    state.octave = atom.octave;
  }
  return cost;
}

function emitAtom(
  bytes: number[],
  state: ChannelEmitState,
  atom: PlayableAtom,
  channel: ChannelId,
): void {
  if (atom.tempo !== state.tempo) {
    bytes.push(0xf9 + atom.tempo);
    state.tempo = atom.tempo;
  }
  if (channel !== 'tri') {
    if (atom.envPattern !== state.envPattern) {
      bytes.push(0xe0 + (atom.envPattern & 0x0f));
      state.envPattern = atom.envPattern;
    }
    if (atom.envSpeed !== state.envSpeed) {
      bytes.push(0xf8, atom.envSpeed & 0x0f);
      state.envSpeed = atom.envSpeed;
    }
  }
  if (atom.kind === 'note') {
    if (atom.octave !== state.octave) {
      bytes.push(0xd8 + atom.octave);
      state.octave = atom.octave;
    }
    bytes.push(((atom.semitone & 0x0f) << 4) | (atom.lenIndex & 0x0f));
  } else {
    bytes.push(0xc0 | (atom.lenIndex & 0x0f));
  }
}

function computeLoopCost(
  atoms: readonly PlayableAtom[],
  start: number,
  period: number,
  incoming: ChannelEmitState,
  channel: ChannelId,
): number {
  const sim: ChannelEmitState = { ...incoming };
  const summary = summarizeStateSpan(atoms, channel, start, start + period);

  let cost = 3; // $D1-$D7 opcode + 16-bit target pointer

  // Pre-loop state setup bytes
  if (
    summary.firstTempo !== -1 &&
    summary.lastTempo === summary.firstTempo &&
    sim.tempo !== summary.firstTempo
  ) {
    cost += 1;
    sim.tempo = summary.firstTempo;
  }
  if (channel !== 'tri') {
    if (
      summary.firstEnvPattern !== -1 &&
      summary.lastEnvPattern === summary.firstEnvPattern &&
      sim.envPattern !== summary.firstEnvPattern
    ) {
      cost += 1;
      sim.envPattern = summary.firstEnvPattern;
    }
    if (
      summary.firstEnvSpeed !== -1 &&
      summary.lastEnvSpeed === summary.firstEnvSpeed &&
      sim.envSpeed !== summary.firstEnvSpeed
    ) {
      cost += 2;
      sim.envSpeed = summary.firstEnvSpeed;
    }
  }
  if (
    summary.firstOctave !== -1 &&
    summary.lastOctave === summary.firstOctave &&
    sim.octave !== summary.firstOctave
  ) {
    cost += 1;
    sim.octave = summary.firstOctave;
  }

  invalidateMismatchedLoopState(sim, summary, channel);

  for (let i = start; i < start + period; i++) {
    cost += countAtomBytes(sim, atoms[i], channel);
  }

  return cost;
}

type DpChoice =
  | { readonly kind: 'single' }
  | { readonly kind: 'loop'; readonly period: number; readonly plays: number };

/**
 * Uses 1D exact dynamic programming to find the globally byte-minimal encoding of a linear
 * atom segment using non-overlapping FF1 `$D1-$D7` loops (2..8 plays each).
 */
function emitLinearSegmentWithOptimalLoops(
  channel: ChannelId,
  atoms: readonly PlayableAtom[],
  state: ChannelEmitState,
  bytes: number[],
  targetBase: number,
): number {
  const n = atoms.length;
  if (n === 0) return 0;

  // Because every encoding preserves exact channel execution semantics, the channel state
  // entering atom `i` is invariant across all valid compressions of `atoms[0..i-1]`.
  const stateBefore: ChannelEmitState[] = new Array(n + 1);
  const linearAtomCost = new Int32Array(n);
  const prefixCost = new Int32Array(n + 1);

  const sim: ChannelEmitState = { ...state };
  stateBefore[0] = { ...sim };
  for (let i = 0; i < n; i++) {
    linearAtomCost[i] = countAtomBytes(sim, atoms[i], channel);
    prefixCost[i + 1] = prefixCost[i] + linearAtomCost[i];
    stateBefore[i + 1] = { ...sim };
  }

  const dp = new Int32Array(n + 1);
  const choice: DpChoice[] = new Array(n);
  dp[n] = 0;

  for (let i = n - 1; i >= 0; i--) {
    let bestCost = linearAtomCost[i] + dp[i + 1];
    let bestChoice: DpChoice = { kind: 'single' };

    const maxPeriod = Math.min(MAX_DP_LOOP_PERIOD, Math.floor((n - i) / 2));
    for (let period = 1; period <= maxPeriod; period++) {
      // Fast O(1) rejection on the first atom of the repeat
      if (!atomsEqual(atoms[i], atoms[i + period], channel)) continue;

      // Verify full first repeat and extend up to MAX_FF1_REPEAT_PLAYS (8 total plays -> $D7)
      let plays = 1;
      const maxPlays = Math.min(MAX_FF1_REPEAT_PLAYS, Math.floor((n - i) / period));
      for (let rep = 1; rep < maxPlays; rep++) {
        const repStart = i + rep * period;
        let same = true;
        for (let k = 0; k < period; k++) {
          if (!atomsEqual(atoms[i + k], atoms[repStart + k], channel)) {
            same = false;
            break;
          }
        }
        if (!same) break;
        plays++;
      }

      if (plays < 2) continue;

      const loopBytes = computeLoopCost(atoms, i, period, stateBefore[i], channel);
      for (let k = 2; k <= plays; k++) {
        const unrolledBytes = prefixCost[i + k * period] - prefixCost[i];
        if (loopBytes >= unrolledBytes) continue;

        const totalCost = loopBytes + dp[i + k * period];
        if (totalCost < bestCost) {
          bestCost = totalCost;
          bestChoice = { kind: 'loop', period, plays: k };
        }
      }
    }

    dp[i] = bestCost;
    choice[i] = bestChoice;
  }

  // Reconstruct optimal bytecode forward
  let loopsInserted = 0;
  let i = 0;
  while (i < n) {
    const c = choice[i];
    if (c.kind === 'single') {
      emitAtom(bytes, state, atoms[i], channel);
      i += 1;
    } else {
      const summary = summarizeStateSpan(atoms, channel, i, i + c.period);
      emitPreLoopState(bytes, state, summary, channel);
      const loopStartOff = bytes.length;
      invalidateMismatchedLoopState(state, summary, channel);

      for (let k = 0; k < c.period; k++) {
        emitAtom(bytes, state, atoms[i + k], channel);
      }

      const repeatCount = c.plays - 1; // 1..7 -> $D1..$D7
      const targetAddr = (targetBase + loopStartOff) & 0xffff;
      bytes.push(0xd0 | (repeatCount & 0x07), targetAddr & 0xff, (targetAddr >> 8) & 0xff);
      loopsInserted++;
      i += c.plays * c.period;
    }
  }

  return loopsInserted;
}
