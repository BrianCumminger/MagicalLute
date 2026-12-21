import type { BarChangeEvent, BeatUnit } from './song-types.ts';

export interface BarLineMark {
  readonly frame: number;
  /** 1-based bar number for regular bars, `0` for a frame-0 pickup, or `null` for a mid-song free-time section start. */
  readonly barNumber: number | null;
  readonly barFrames: number;
  readonly subdivisions: number;
  /** Exclusive end frame of the current bar section (Infinity for the final section). */
  readonly sectionEndFrame: number;
  readonly isSectionStart: boolean;
  readonly isPickupStart: boolean;
}

export function clampBarFrames(val: number): number {
  return Math.max(4, Math.min(1024, Math.round(val)));
}

export function clampBarOffsetFrames(val: number): number {
  return Math.max(0, Math.min(1024, Math.round(val)));
}

export function clampBarSubdivisions(val: number): number {
  return Math.max(1, Math.min(32, Math.round(val)));
}

export function normalizeBeatUnit(val: number): BeatUnit {
  if (val === 2 || val === 4 || val === 8 || val === 16) return val;
  return 4;
}

/**
 * Sorts, deduplicates by frame (last wins), clamps values, and guarantees a frame-0 section.
 */
export function normalizeBarEvents(
  events: readonly BarChangeEvent[],
  fallbackBarFrames = 64,
  fallbackOffsetFrames = 0,
  fallbackSubdivisions = 4,
  fallbackBeatUnit: BeatUnit = 4,
): BarChangeEvent[] {
  const byFrame = new Map<number, BarChangeEvent>();
  for (const ev of events) {
    const frame = Math.max(0, Math.floor(ev.frame));
    byFrame.set(frame, {
      frame,
      barFrames: clampBarFrames(ev.barFrames),
      offsetFrames: clampBarOffsetFrames(ev.offsetFrames),
      subdivisions: clampBarSubdivisions(ev.subdivisions),
      beatUnit: normalizeBeatUnit(ev.beatUnit),
    });
  }

  if (!byFrame.has(0)) {
    byFrame.set(0, {
      frame: 0,
      barFrames: clampBarFrames(fallbackBarFrames),
      offsetFrames: clampBarOffsetFrames(fallbackOffsetFrames),
      subdivisions: clampBarSubdivisions(fallbackSubdivisions),
      beatUnit: normalizeBeatUnit(fallbackBeatUnit),
    });
  }

  return Array.from(byFrame.values()).sort((a, b) => a.frame - b.frame);
}

/** Returns the active `BarChangeEvent` section governing `frame`. */
export function getBarSectionAtFrame(
  barEvents: readonly BarChangeEvent[],
  frame: number,
): BarChangeEvent {
  const f = Math.max(0, frame);
  let active = barEvents[0] ?? {
    frame: 0,
    barFrames: 64,
    offsetFrames: 0,
    subdivisions: 4,
    beatUnit: 4 as const,
  };
  for (let i = 1; i < barEvents.length; i++) {
    if (barEvents[i].frame <= f) {
      active = barEvents[i];
    } else {
      break;
    }
  }
  return active;
}

/**
 * Generates all bar-line marks intersecting `[viewStartFrame, viewEndFrame]` across every
 * bar section, preserving continuous 1-based bar numbering and clipping beat subdivisions
 * cleanly at each section boundary.
 */
export function getBarLinesInRange(
  barEvents: readonly BarChangeEvent[],
  viewStartFrame: number,
  viewEndFrame: number,
): BarLineMark[] {
  const sections = barEvents.length > 0
    ? barEvents
    : [{ frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 as const }];
  const marks: BarLineMark[] = [];

  let runningBarNumber = 1;

  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    const secStart = sec.frame;
    const secEnd = i + 1 < sections.length ? sections[i + 1].frame : Infinity;
    const barFrames = Math.max(1, sec.barFrames);
    const offset = Math.max(0, sec.offsetFrames);
    const subdivisions = Math.max(1, sec.subdivisions);
    const firstBarFrame = secStart + offset;

    if (secEnd <= viewStartFrame) {
      if (firstBarFrame < secEnd) {
        runningBarNumber += Math.ceil((secEnd - firstBarFrame) / barFrames);
      }
      continue;
    }

    if (secStart > viewEndFrame) {
      break;
    }

    // Free-time / pickup section start before regular bar lines begin
    if (offset > 0 && secStart <= viewEndFrame && firstBarFrame >= viewStartFrame) {
      marks.push({
        frame: secStart,
        barNumber: secStart === 0 ? 0 : null,
        barFrames: Math.min(offset, secEnd - secStart),
        subdivisions: 1,
        sectionEndFrame: Math.min(firstBarFrame, secEnd),
        isSectionStart: true,
        isPickupStart: true,
      });
    }

    if (firstBarFrame < secEnd) {
      const kStart = Math.max(0, Math.floor((viewStartFrame - firstBarFrame) / barFrames) - 1);
      let kEnd = Math.floor((viewEndFrame - firstBarFrame) / barFrames);
      if (Number.isFinite(secEnd)) {
        const maxK = Math.ceil((secEnd - firstBarFrame) / barFrames) - 1;
        kEnd = Math.min(kEnd, maxK);
      }

      for (let k = kStart; k <= kEnd; k++) {
        const frame = firstBarFrame + k * barFrames;
        if (frame >= secEnd) break;
        marks.push({
          frame,
          barNumber: runningBarNumber + k,
          barFrames,
          subdivisions,
          sectionEndFrame: secEnd,
          isSectionStart: k === 0 && offset === 0,
          isPickupStart: false,
        });
      }

      if (Number.isFinite(secEnd)) {
        runningBarNumber += Math.ceil((secEnd - firstBarFrame) / barFrames);
      }
    }
  }

  return marks;
}

/**
 * Steps `currentFrame` strictly forward (`+1`) or backward (`-1`) to the adjacent bar line
 * across all bar sections (including section starts and pickup bar boundaries).
 */
export function stepToAdjacentBarLine(
  barEvents: readonly BarChangeEvent[],
  currentFrame: number,
  direction: -1 | 1,
): number {
  const sections = barEvents.length > 0
    ? barEvents
    : [{ frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 as const }];
  const cur = Math.max(0, Math.floor(currentFrame));

  if (direction > 0) {
    let sIdx = 0;
    for (let i = 1; i < sections.length; i++) {
      if (sections[i].frame <= cur) sIdx = i;
      else break;
    }
    const sec = sections[sIdx];
    const bar = Math.max(1, sec.barFrames);
    const firstBar = sec.frame + Math.max(0, sec.offsetFrames);
    const candidate =
      cur < firstBar
        ? firstBar
        : firstBar + (Math.floor((cur - firstBar) / bar) + 1) * bar;

    const nextSec = sections[sIdx + 1];
    if (nextSec && nextSec.frame <= candidate) {
      return nextSec.frame;
    }
    return candidate;
  }

  // Backward (-1)
  if (cur <= 0) return 0;

  // Pick the last section whose start frame is strictly < cur
  let sIdx = 0;
  for (let i = 1; i < sections.length; i++) {
    if (sections[i].frame < cur) sIdx = i;
    else break;
  }
  const sec = sections[sIdx];
  const bar = Math.max(1, sec.barFrames);
  const firstBar = sec.frame + Math.max(0, sec.offsetFrames);

  if (cur <= firstBar) {
    return sec.frame;
  }
  return firstBar + (Math.ceil((cur - firstBar) / bar) - 1) * bar;
}

/**
 * Returns the bar-line frame closest to `rawFrame` across all bar sections
 * (used for magnetic 10px playhead snapping).
 */
export function findNearestBarLineFrame(
  barEvents: readonly BarChangeEvent[],
  rawFrame: number,
): number {
  const f = Math.max(0, rawFrame);
  const sections = barEvents.length > 0
    ? barEvents
    : [{ frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 as const }];

  let sIdx = 0;
  for (let i = 1; i < sections.length; i++) {
    if (sections[i].frame <= f) sIdx = i;
    else break;
  }

  const candidates: number[] = [0];

  // Check active section plus immediate neighbors so snapping works cleanly near section boundaries
  for (let idx = Math.max(0, sIdx - 1); idx <= Math.min(sections.length - 1, sIdx + 1); idx++) {
    const sec = sections[idx];
    const secEnd = idx + 1 < sections.length ? sections[idx + 1].frame : Infinity;
    const bar = Math.max(1, sec.barFrames);
    const firstBar = sec.frame + Math.max(0, sec.offsetFrames);

    candidates.push(sec.frame);
    if (firstBar < secEnd) {
      const k = Math.max(0, Math.round((f - firstBar) / bar));
      const c1 = firstBar + k * bar;
      if (c1 < secEnd) candidates.push(c1);
      if (k > 0) {
        const c0 = firstBar + (k - 1) * bar;
        if (c0 < secEnd) candidates.push(c0);
      }
      if (Number.isFinite(secEnd)) {
        const lastK = Math.max(0, Math.ceil((secEnd - firstBar) / bar) - 1);
        const lastBar = firstBar + lastK * bar;
        if (lastBar < secEnd) candidates.push(lastBar);
      }
    }
  }

  let bestFrame = 0;
  let bestDist = Infinity;
  for (const c of candidates) {
    const dist = Math.abs(c - f);
    if (dist < bestDist) {
      bestDist = dist;
      bestFrame = c;
    }
  }
  return bestFrame;
}

/**
 * Snaps `rawFrame` to the nearest `step`-frame grid point aligned to the active bar section:
 * - Inside a section's free-time/pickup region `[secStart, firstBar)`, aligns to `secStart`
 *   (and also considers `firstBar` so Bar 1's downbeat is directly reachable).
 * - Inside regular bars `[firstBar, secEnd)`, aligns to the current bar's downbeat `barStart`
 *   (and also considers `nextBar` / `secEnd` so bar boundaries are always reachable even when
 *   `step` does not evenly divide `barFrames`).
 */
export function snapFrameToBarGrid(
  barEvents: readonly BarChangeEvent[],
  rawFrame: number,
  step: number,
): number {
  const f = Math.max(0, rawFrame);
  const s = Math.max(1, Math.round(step));
  const sections = barEvents.length > 0
    ? barEvents
    : [{ frame: 0, barFrames: 64, offsetFrames: 0, subdivisions: 4, beatUnit: 4 as const }];

  let sIdx = 0;
  for (let i = 1; i < sections.length; i++) {
    if (sections[i].frame <= f) sIdx = i;
    else break;
  }

  const sec = sections[sIdx];
  const secStart = sec.frame;
  const secEnd = sIdx + 1 < sections.length ? sections[sIdx + 1].frame : Infinity;
  const bar = Math.max(1, sec.barFrames);
  const firstBar = secStart + Math.max(0, sec.offsetFrames);

  const candidates: number[] = [];

  if (f < firstBar) {
    const k = Math.max(0, Math.round((f - secStart) / s));
    const snapped = secStart + k * s;
    if (snapped <= firstBar && snapped <= secEnd) {
      candidates.push(snapped);
    }
    if (firstBar <= secEnd) {
      candidates.push(firstBar);
    }
    candidates.push(secStart);
  } else {
    const barIndex = Math.floor((f - firstBar) / bar);
    const barStart = firstBar + barIndex * bar;
    const nextBar = Math.min(secEnd, barStart + bar);
    const k = Math.max(0, Math.round((f - barStart) / s));
    const snapped = barStart + k * s;
    if (snapped <= nextBar) {
      candidates.push(snapped);
    } else if (k > 0) {
      candidates.push(barStart + (k - 1) * s);
    }
    candidates.push(barStart);
    if (Number.isFinite(nextBar)) {
      candidates.push(nextBar);
    }
  }

  let best = Math.max(0, Math.round(f));
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = Math.abs(c - f);
    if (d < bestDist || (d === bestDist && c > best)) {
      bestDist = d;
      best = c;
    }
  }
  return Math.max(0, Math.round(best));
}
