import type { FiniteLoop, SongLoop } from './song-types.ts';

/**
 * Validates that finite loops do not overlap each other (FF1 only has one loop counter
 * per channel) and do not straddle the infinite `$D0` loop boundary.
 */
export function validateFiniteLoops(
  finiteLoops: readonly FiniteLoop[],
  infiniteLoop: SongLoop | null,
): string | null {
  const sorted = [...finiteLoops].sort((a, b) => a.startFrame - b.startFrame);

  for (let i = 0; i < sorted.length; i++) {
    const fl = sorted[i];
    if (
      !Number.isInteger(fl.startFrame) ||
      !Number.isInteger(fl.endFrame) ||
      fl.startFrame < 0 ||
      fl.endFrame <= fl.startFrame
    ) {
      return `Invalid finite loop bounds [${fl.startFrame}, ${fl.endFrame}).`;
    }
    if (!Number.isInteger(fl.repeatCount) || fl.repeatCount < 1 || fl.repeatCount > 7) {
      return `Finite loop repeat count must be 1..7 ($D1-$D7), got ${fl.repeatCount}.`;
    }
    if (i > 0 && fl.startFrame < sorted[i - 1].endFrame) {
      return `Finite loops cannot overlap or nest in FF1 (${sorted[i - 1].startFrame}f-${sorted[i - 1].endFrame}f overlaps ${fl.startFrame}f-${fl.endFrame}f).`;
    }
    if (infiniteLoop !== null) {
      const crossesStart =
        fl.startFrame < infiniteLoop.startFrame && fl.endFrame > infiniteLoop.startFrame;
      const crossesEnd =
        fl.startFrame < infiniteLoop.endFrame && fl.endFrame > infiniteLoop.endFrame;
      if (crossesStart || crossesEnd) {
        return `Finite loop (${fl.startFrame}f-${fl.endFrame}f) cannot cross the infinite loop boundary (${infiniteLoop.startFrame}f-${infiniteLoop.endFrame}f).`;
      }
    }
  }

  return null;
}

/**
 * Computes how many engine playback frames elapse to cover timeline range `[fromTimeline, toTimeline)`,
 * accounting for extra passes of any finite loops contained within that range.
 */
export function expandedSpanLength(
  fromTimeline: number,
  toTimeline: number,
  finiteLoops: readonly FiniteLoop[],
): number {
  if (toTimeline <= fromTimeline) return 0;
  let total = toTimeline - fromTimeline;
  for (const fl of finiteLoops) {
    if (fl.startFrame >= fromTimeline && fl.endFrame <= toTimeline) {
      total += (fl.endFrame - fl.startFrame) * fl.repeatCount;
    }
  }
  return total;
}

/**
 * Maps a timeline frame `t` (on the visual piano roll) to the first monotonic
 * engine playback frame where `t` occurs (used when seeking from the playhead ruler).
 */
export function timelineFrameToEngineFrame(
  timelineFrame: number,
  finiteLoops: readonly FiniteLoop[],
): number {
  const t = Math.max(0, Math.floor(timelineFrame));
  let engineFrame = t;
  for (const fl of finiteLoops) {
    // Only finite loops that fully finish before or at `t` add extra elapsed frames before `t`.
    if (fl.endFrame <= t) {
      engineFrame += (fl.endFrame - fl.startFrame) * fl.repeatCount;
    }
  }
  return engineFrame;
}

/**
 * Maps a monotonic `Ff1MusicEngine` playback frame back to the visual timeline frame
 * on the piano roll, properly wrapping through both finite `$D1-$D7` loops and the
 * infinite `$D0` song loop.
 */
export function engineFrameToTimelineFrame(
  engineFrame: number,
  finiteLoops: readonly FiniteLoop[],
  infiniteLoop: SongLoop | null,
): number {
  let rem = Math.max(0, Math.floor(engineFrame));
  const sortedLoops = [...finiteLoops].sort((a, b) => a.startFrame - b.startFrame);

  if (infiniteLoop !== null) {
    const introExpanded = expandedSpanLength(0, infiniteLoop.startFrame, sortedLoops);
    const loopExpanded = expandedSpanLength(
      infiniteLoop.startFrame,
      infiniteLoop.endFrame,
      sortedLoops,
    );

    if (rem >= introExpanded && loopExpanded > 0) {
      const intoLoop = (rem - introExpanded) % loopExpanded;
      return walkExpandedWithinRange(
        infiniteLoop.startFrame,
        infiniteLoop.endFrame,
        intoLoop,
        sortedLoops,
      );
    }

    return walkExpandedWithinRange(0, infiniteLoop.startFrame, rem, sortedLoops);
  }

  // No infinite loop: walk sequentially across finite loops from frame 0.
  let timelineCursor = 0;
  for (const fl of sortedLoops) {
    const beforeLen = fl.startFrame - timelineCursor;
    if (rem < beforeLen) {
      return timelineCursor + rem;
    }
    rem -= beforeLen;
    timelineCursor = fl.startFrame;

    const bodyLen = fl.endFrame - fl.startFrame;
    const totalLoopFrames = bodyLen * (fl.repeatCount + 1);
    if (rem < totalLoopFrames) {
      return fl.startFrame + (rem % bodyLen);
    }
    rem -= totalLoopFrames;
    timelineCursor = fl.endFrame;
  }

  return timelineCursor + rem;
}

function walkExpandedWithinRange(
  rangeStart: number,
  rangeEnd: number,
  offsetEngineFrames: number,
  sortedLoops: readonly FiniteLoop[],
): number {
  let rem = offsetEngineFrames;
  let cursor = rangeStart;

  for (const fl of sortedLoops) {
    if (fl.endFrame <= rangeStart) continue;
    if (fl.startFrame >= rangeEnd) break;

    const beforeLen = fl.startFrame - cursor;
    if (rem < beforeLen) {
      return cursor + rem;
    }
    rem -= beforeLen;
    cursor = fl.startFrame;

    const bodyLen = fl.endFrame - fl.startFrame;
    const totalLoopFrames = bodyLen * (fl.repeatCount + 1);
    if (rem < totalLoopFrames) {
      return fl.startFrame + (rem % bodyLen);
    }
    rem -= totalLoopFrames;
    cursor = fl.endFrame;
  }

  return Math.min(rangeEnd, cursor + rem);
}
