import { LUT_NOTE_LENGTHS } from '../engine/index.ts';
import { CHANNELS, type ChannelId, type MemoryReader, type TrackPointers } from '../types/index.ts';
import {
  SONG_SCHEMA_VERSION,
  createLoopId,
  createNoteId,
  ff1ToPitch,
  type FiniteLoop,
  type Song,
  type SongLoop,
  type SongNote,
  type SquareEnvelopeEvent,
  type TempoEvent,
} from './song-types.ts';

const DEFAULT_MAX_FRAMES = 36_000; // 10 minutes at 60 Hz
const MAX_CONTROL_OPS_PER_STEP = 256;

export interface DecompileOptions {
  readonly title?: string;
  readonly barFrames?: number;
  readonly barOffsetFrames?: number;
  readonly beatDivisions?: number;
  readonly maxFrames?: number;
}

interface TracedFiniteLoop {
  /** Unrolled frame where pass 1 of the $D1-$D7 loop began. */
  readonly startFrame: number;
  /** Unrolled frame where pass 1 ended (start of pass 2). */
  readonly endFrame: number;
  /** Unrolled frame where the final pass exited the loop. */
  readonly totalEndFrame: number;
  /** FF1 repeat count 1..7 ($D1-$D7 -> plays repeatCount + 1 times total). */
  readonly repeatCount: number;
}

interface ChannelTrace {
  readonly notes: SongNote[];
  readonly tempoEvents: TempoEvent[];
  readonly envEvents: SquareEnvelopeEvent[];
  readonly finiteLoops: TracedFiniteLoop[];
  readonly stopFrame: number | null;
  readonly loop: SongLoop | null;
}

/**
 * Decompiles raw FF1 bytecode from memory into a linear, editable `Song` model.
 *
 * - Finite loops ($D1-$D7) that occur identically on all active channels at the same
 *   frames and repeat count are preserved as song-wide `FiniteLoop`s; channel-specific
 *   finite loops are unrolled into linear notes & events.
 * - Infinite loops ($D0) are detected and unified into a song-wide `SongLoop`
 *   (unrolling shorter channel loops to the LCM period when needed).
 * - End-of-song markers ($FF) terminate all channels cleanly with `loop: null`.
 */
export function decompileTracks(
  memory: MemoryReader,
  pointers: TrackPointers,
  active?: Readonly<Partial<Record<ChannelId, boolean>>>,
  options: DecompileOptions = {},
): Song {
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const activeMask: Record<ChannelId, boolean> = {
    sq1: active?.sq1 ?? true,
    sq2: active?.sq2 ?? true,
    tri: active?.tri ?? true,
  };

  // Pass 1: discover stop frames and per-channel $D0 loop bounds.
  const initialTraces: Record<ChannelId, ChannelTrace> = {
    sq1: activeMask.sq1
      ? traceChannel(memory, pointers.sq1, 'sq1', maxFrames, true)
      : emptyTrace(),
    sq2: activeMask.sq2
      ? traceChannel(memory, pointers.sq2, 'sq2', maxFrames, true)
      : emptyTrace(),
    tri: activeMask.tri
      ? traceChannel(memory, pointers.tri, 'tri', maxFrames, true)
      : emptyTrace(),
  };

  // Check if any channel hit $FF (which stops all channels globally in FF1).
  let earliestStop: number | null = null;
  for (const ch of CHANNELS) {
    const sf = initialTraces[ch].stopFrame;
    if (sf !== null && (earliestStop === null || sf < earliestStop)) {
      earliestStop = sf;
    }
  }

  let songLoop: SongLoop | null = null;
  let targetEndFrame: number;

  if (earliestStop !== null) {
    targetEndFrame = earliestStop;
  } else {
    const loops = CHANNELS.map((ch) => initialTraces[ch].loop).filter(
      (l): l is SongLoop => l !== null,
    );

    if (loops.length > 0) {
      const loopStart = Math.max(...loops.map((l) => l.startFrame));
      let period = 1;
      for (const l of loops) {
        const p = Math.max(1, l.endFrame - l.startFrame);
        period = lcm(period, p);
        if (loopStart + period > maxFrames) {
          period = Math.max(1, maxFrames - loopStart);
          break;
        }
      }
      songLoop = { startFrame: loopStart, endFrame: loopStart + period };
      targetEndFrame = songLoop.endFrame;
    } else {
      targetEndFrame = maxFrames;
    }
  }

  // Pass 2: if any active channel stopped early on its own $D0 before targetEndFrame,
  // re-trace it unrolled cleanly up to targetEndFrame.
  const finalTraces: Record<ChannelId, ChannelTrace> = { ...initialTraces };
  for (const ch of CHANNELS) {
    if (!activeMask[ch]) continue;
    const tr = initialTraces[ch];
    if (tr.loop !== null && tr.loop.endFrame < targetEndFrame) {
      finalTraces[ch] = traceChannel(memory, pointers[ch], ch, targetEndFrame, false);
    }
  }

  // Pick global tempo timeline from the first active channel with tempo events.
  const activeChannels = CHANNELS.filter((ch) => activeMask[ch]);
  const primaryChannel = activeChannels[0] ?? 'sq1';
  const rawTempos = finalTraces[primaryChannel].tempoEvents.filter(
    (e) => e.frame < targetEndFrame,
  );
  const fullTempoEvents = normalizeTempoEvents(rawTempos);

  // Detect song-wide $D1-$D7 finite loops occurring identically across ALL active channels.
  const sharedLoops = findSharedFiniteLoops(
    activeChannels,
    finalTraces,
    fullTempoEvents,
    songLoop,
    targetEndFrame,
  );

  const collapsedTargetEnd = collapseFrame(targetEndFrame, sharedLoops);
  const collapsedSongLoop: SongLoop | null = songLoop
    ? {
        startFrame: collapseFrame(songLoop.startFrame, sharedLoops),
        endFrame: collapseFrame(songLoop.endFrame, sharedLoops),
      }
    : null;

  const finiteLoops: FiniteLoop[] = sharedLoops.map((fl) => {
    const startFrame = collapseFrame(fl.startFrame, sharedLoops);
    return {
      id: createLoopId(),
      startFrame,
      endFrame: startFrame + (fl.endFrame - fl.startFrame),
      repeatCount: fl.repeatCount,
    };
  });

  const tempoEvents = normalizeTempoEvents(
    collapseTempoEvents(fullTempoEvents, sharedLoops, collapsedTargetEnd),
  );

  const barFrames = options.barFrames ?? 64;
  const barOffsetFrames = options.barOffsetFrames ?? 0;
  const beatDivisions = options.beatDivisions ?? 4;

  return {
    version: SONG_SCHEMA_VERSION,
    title: options.title ?? 'Imported Song',
    barFrames,
    barOffsetFrames,
    beatDivisions,
    barEvents: [
      {
        frame: 0,
        barFrames,
        offsetFrames: barOffsetFrames,
        subdivisions: beatDivisions,
        beatUnit: 4,
      },
    ],
    channelModes: {
      sq1: 'enabled',
      sq2: 'enabled',
      tri: 'enabled',
    },
    tempoEvents,
    finiteLoops,
    loop: collapsedSongLoop,
    tracks: {
      sq1: {
        notes: collapseNotes(clipNotes(finalTraces.sq1.notes, targetEndFrame), sharedLoops),
        envelopeEvents: normalizeEnvEvents(
          collapseEnvEvents(finalTraces.sq1.envEvents, sharedLoops, targetEndFrame),
          collapsedTargetEnd,
        ),
      },
      sq2: {
        notes: collapseNotes(clipNotes(finalTraces.sq2.notes, targetEndFrame), sharedLoops),
        envelopeEvents: normalizeEnvEvents(
          collapseEnvEvents(finalTraces.sq2.envEvents, sharedLoops, targetEndFrame),
          collapsedTargetEnd,
        ),
      },
      tri: {
        notes: collapseNotes(clipNotes(finalTraces.tri.notes, targetEndFrame), sharedLoops),
      },
    },
  };
}

function traceChannel(
  memory: MemoryReader,
  startAddr: number,
  channel: ChannelId,
  maxFrames: number,
  stopOnInfiniteLoop: boolean,
): ChannelTrace {
  let scorePtr = startAddr & 0xffff;
  let frame = 0;
  let octave = 0;
  let tempoIndex = 0;
  let envPattern = 0;
  let envSpeed = 8;
  let loopCtr = 0;

  const notes: SongNote[] = [];
  const tempoEvents: TempoEvent[] = [];
  const envEvents: SquareEnvelopeEvent[] = [];
  const finiteLoops: TracedFiniteLoop[] = [];
  const firstVisitFrame = new Map<number, number>();
  const lastTopLevelVisitFrame = new Map<number, number>();

  let activeFiniteLoop: {
    readonly startFrame: number;
    readonly endFrame: number;
    readonly repeatCount: number;
  } | null = null;

  let stopFrame: number | null = null;
  let loop: SongLoop | null = null;

  while (frame < maxFrames) {
    let advanced = false;

    for (let ops = 0; ops < MAX_CONTROL_OPS_PER_STEP; ops++) {
      if (!firstVisitFrame.has(scorePtr)) {
        firstVisitFrame.set(scorePtr, frame);
      }
      if (loopCtr === 0) {
        lastTopLevelVisitFrame.set(scorePtr, frame);
      }

      const code = memory.readByte(scorePtr);

      // $00-$BF: Note
      if (code < 0xc0) {
        const semitone = (code >> 4) & 0x0f;
        const lenIdx = code & 0x0f;
        const duration = LUT_NOTE_LENGTHS[tempoIndex][lenIdx];

        if (semitone < 12) {
          notes.push({
            id: createNoteId(),
            startFrame: frame,
            durationFrames: duration,
            pitch: ff1ToPitch(channel, octave, semitone),
          });
        }

        frame += duration;
        scorePtr = (scorePtr + 1) & 0xffff;
        advanced = true;
        break;
      }

      // $C0-$CF: Rest
      if (code < 0xd0) {
        const lenIdx = code & 0x0f;
        frame += LUT_NOTE_LENGTHS[tempoIndex][lenIdx];
        scorePtr = (scorePtr + 1) & 0xffff;
        advanced = true;
        break;
      }

      // $D0-$D7: Loop
      if (code < 0xd8) {
        const repeatCount = code & 0x0f;
        const targetAddr = memory.readWord(scorePtr + 1);

        if (repeatCount === 0 && loopCtr === 0) {
          // Infinite loop ($D0)
          const seenAt = firstVisitFrame.get(targetAddr);
          if (stopOnInfiniteLoop && seenAt !== undefined && seenAt < frame) {
            loop = { startFrame: seenAt, endFrame: frame };
            return { notes, tempoEvents, envEvents, finiteLoops, stopFrame, loop };
          }
          scorePtr = targetAddr;
          continue;
        }

        if (loopCtr === 0) {
          const bodyStart = lastTopLevelVisitFrame.get(targetAddr);
          if (repeatCount >= 1 && repeatCount <= 7 && bodyStart !== undefined && bodyStart < frame) {
            activeFiniteLoop = { startFrame: bodyStart, endFrame: frame, repeatCount };
          } else {
            activeFiniteLoop = null;
          }
          loopCtr = repeatCount;
          scorePtr = targetAddr;
        } else {
          loopCtr = (loopCtr - 1) & 0xff;
          if (loopCtr !== 0) {
            scorePtr = targetAddr;
          } else {
            if (activeFiniteLoop !== null) {
              const bodyLen = activeFiniteLoop.endFrame - activeFiniteLoop.startFrame;
              const expectedTotalEnd =
                activeFiniteLoop.startFrame + bodyLen * (activeFiniteLoop.repeatCount + 1);
              if (frame === expectedTotalEnd) {
                finiteLoops.push({
                  startFrame: activeFiniteLoop.startFrame,
                  endFrame: activeFiniteLoop.endFrame,
                  totalEndFrame: frame,
                  repeatCount: activeFiniteLoop.repeatCount,
                });
              }
              activeFiniteLoop = null;
            }
            scorePtr = (scorePtr + 3) & 0xffff;
          }
        }
        continue;
      }

      // $D8-$DF: Octave
      if (code < 0xe0) {
        octave = Math.min(code & 0x07, 3);
        scorePtr = (scorePtr + 1) & 0xffff;
        continue;
      }

      // $E0-$EF: Envelope pattern
      if (code < 0xf0) {
        envPattern = code & 0x0f;
        if (channel !== 'tri') {
          upsertEnvEvent(envEvents, frame, 'pattern', envPattern);
        }
        scorePtr = (scorePtr + 1) & 0xffff;
        continue;
      }

      // $FF: End of song
      if (code === 0xff) {
        stopFrame = frame;
        return { notes, tempoEvents, envEvents, finiteLoops, stopFrame, loop };
      }

      // $F8: Envelope speed
      if (code === 0xf8) {
        envSpeed = memory.readByte(scorePtr + 1) & 0x0f;
        if (channel !== 'tri') {
          upsertEnvEvent(envEvents, frame, 'speed', envSpeed);
        }
        scorePtr = (scorePtr + 2) & 0xffff;
        continue;
      }

      // $F9-$FE: Tempo
      if (code >= 0xf9) {
        tempoIndex = (code - 0xf9) % LUT_NOTE_LENGTHS.length;
        upsertTempoEvent(tempoEvents, frame, tempoIndex);
        scorePtr = (scorePtr + 1) & 0xffff;
        continue;
      }

      // $F0-$F7: No-op
      scorePtr = (scorePtr + 1) & 0xffff;
    }

    if (!advanced) {
      // Zero-time infinite loop safety break.
      stopFrame = frame;
      break;
    }
  }

  return { notes, tempoEvents, envEvents, finiteLoops, stopFrame, loop };
}

function emptyTrace(): ChannelTrace {
  return {
    notes: [],
    tempoEvents: [],
    envEvents: [],
    finiteLoops: [],
    stopFrame: null,
    loop: null,
  };
}

/**
 * Finds non-overlapping $D1-$D7 finite loops that occurred identically on ALL active channels
 * (same startFrame, endFrame, totalEndFrame, repeatCount), do not cross the song-wide $D0
 * boundary, and whose repeated passes have identical notes/tempos/envelopes to pass 1.
 */
function findSharedFiniteLoops(
  activeChannels: readonly ChannelId[],
  traces: Readonly<Record<ChannelId, ChannelTrace>>,
  tempoEvents: readonly TempoEvent[],
  songLoop: SongLoop | null,
  targetEndFrame: number,
): TracedFiniteLoop[] {
  if (activeChannels.length === 0) return [];

  const firstCh = activeChannels[0];
  const candidates = traces[firstCh].finiteLoops
    .filter((fl) => {
      if (fl.startFrame < 0 || fl.totalEndFrame > targetEndFrame) return false;
      if (songLoop !== null) {
        const beforeD0 = fl.totalEndFrame <= songLoop.startFrame;
        const insideD0 = fl.startFrame >= songLoop.startFrame && fl.totalEndFrame <= songLoop.endFrame;
        if (!beforeD0 && !insideD0) return false;
      }
      // Must occur identically on every other active channel
      for (let i = 1; i < activeChannels.length; i++) {
        const otherLoops = traces[activeChannels[i]].finiteLoops;
        const matched = otherLoops.some(
          (o) =>
            o.startFrame === fl.startFrame &&
            o.endFrame === fl.endFrame &&
            o.totalEndFrame === fl.totalEndFrame &&
            o.repeatCount === fl.repeatCount,
        );
        if (!matched) return false;
      }
      // Verify every repeated pass is losslessly identical to pass 1 on every active channel
      return areLoopPassesLossless(fl, activeChannels, traces, tempoEvents);
    })
    .sort((a, b) => a.startFrame - b.startFrame);

  // Keep non-overlapping loops in ascending order
  const selected: TracedFiniteLoop[] = [];
  for (const fl of candidates) {
    const prev = selected[selected.length - 1];
    if (prev && fl.startFrame < prev.totalEndFrame) continue;
    selected.push(fl);
  }
  return selected;
}

function areLoopPassesLossless(
  fl: TracedFiniteLoop,
  activeChannels: readonly ChannelId[],
  traces: Readonly<Record<ChannelId, ChannelTrace>>,
  tempoEvents: readonly TempoEvent[],
): boolean {
  const bodyLen = fl.endFrame - fl.startFrame;
  if (bodyLen <= 0) return false;

  // Verify tempo state & changes match across all passes
  const pass0TempoStart = activeTempoAt(tempoEvents, fl.startFrame);
  const pass0TempoChanges = tempoEvents
    .filter((e) => e.frame > fl.startFrame && e.frame < fl.endFrame)
    .map((e) => ({ rel: e.frame - fl.startFrame, tempoIndex: e.tempoIndex }));

  for (let r = 1; r <= fl.repeatCount; r++) {
    const pStart = fl.startFrame + r * bodyLen;
    const pEnd = pStart + bodyLen;
    if (activeTempoAt(tempoEvents, pStart) !== pass0TempoStart) return false;
    const changes = tempoEvents
      .filter((e) => e.frame > pStart && e.frame < pEnd)
      .map((e) => ({ rel: e.frame - pStart, tempoIndex: e.tempoIndex }));
    if (changes.length !== pass0TempoChanges.length) return false;
    for (let i = 0; i < changes.length; i++) {
      if (
        changes[i].rel !== pass0TempoChanges[i].rel ||
        changes[i].tempoIndex !== pass0TempoChanges[i].tempoIndex
      ) {
        return false;
      }
    }
  }

  for (const ch of activeChannels) {
    const tr = traces[ch];

    // No note may cross into or out of any pass boundary
    for (const n of tr.notes) {
      const nEnd = n.startFrame + n.durationFrames;
      if (n.startFrame < fl.startFrame && nEnd > fl.startFrame) return false;
      if (n.startFrame < fl.totalEndFrame && nEnd > fl.totalEndFrame) return false;
    }

    const pass0Notes = tr.notes.filter(
      (n) => n.startFrame >= fl.startFrame && n.startFrame < fl.endFrame,
    );
    for (const n of pass0Notes) {
      if (n.startFrame + n.durationFrames > fl.endFrame) return false;
    }

    for (let r = 1; r <= fl.repeatCount; r++) {
      const pStart = fl.startFrame + r * bodyLen;
      const pEnd = pStart + bodyLen;
      const passNotes = tr.notes.filter((n) => n.startFrame >= pStart && n.startFrame < pEnd);
      if (passNotes.length !== pass0Notes.length) return false;
      for (let i = 0; i < passNotes.length; i++) {
        const a = pass0Notes[i];
        const b = passNotes[i];
        if (
          b.startFrame - pStart !== a.startFrame - fl.startFrame ||
          b.durationFrames !== a.durationFrames ||
          b.pitch !== a.pitch
        ) {
          return false;
        }
      }
    }

    // For Square channels, verify envelope pattern & speed match across every pass
    if (ch !== 'tri') {
      const env = tr.envEvents;
      const p0EnvStart = activeEnvAt(env, fl.startFrame);
      const p0EnvChanges = env
        .filter((e) => e.frame > fl.startFrame && e.frame < fl.endFrame)
        .map((e) => ({ rel: e.frame - fl.startFrame, kind: e.kind, value: e.value }));

      for (let r = 1; r <= fl.repeatCount; r++) {
        const pStart = fl.startFrame + r * bodyLen;
        const pEnd = pStart + bodyLen;
        const pEnvStart = activeEnvAt(env, pStart);
        if (pEnvStart.pattern !== p0EnvStart.pattern || pEnvStart.speed !== p0EnvStart.speed) {
          return false;
        }
        const changes = env
          .filter((e) => e.frame > pStart && e.frame < pEnd)
          .map((e) => ({ rel: e.frame - pStart, kind: e.kind, value: e.value }));
        if (changes.length !== p0EnvChanges.length) return false;
        for (let i = 0; i < changes.length; i++) {
          if (
            changes[i].rel !== p0EnvChanges[i].rel ||
            changes[i].kind !== p0EnvChanges[i].kind ||
            changes[i].value !== p0EnvChanges[i].value
          ) {
            return false;
          }
        }
      }
    }
  }

  return true;
}

function activeTempoAt(events: readonly TempoEvent[], frame: number): number {
  let tempo = events[0]?.tempoIndex ?? 0;
  for (const ev of events) {
    if (ev.frame > frame) break;
    tempo = ev.tempoIndex;
  }
  return tempo;
}

function activeEnvAt(
  events: readonly SquareEnvelopeEvent[],
  frame: number,
): { readonly pattern: number; readonly speed: number } {
  let pattern = 0;
  let speed = 8;
  for (const ev of events) {
    if (ev.frame > frame) break;
    if (ev.kind === 'pattern') pattern = ev.value;
    else speed = ev.value;
  }
  return { pattern, speed };
}

function isInsideDroppedLoopPass(frame: number, sharedLoops: readonly TracedFiniteLoop[]): boolean {
  for (const fl of sharedLoops) {
    if (frame >= fl.endFrame && frame < fl.totalEndFrame) return true;
  }
  return false;
}

function collapseFrame(unrolledFrame: number, sharedLoops: readonly TracedFiniteLoop[]): number {
  let shift = 0;
  for (const fl of sharedLoops) {
    if (unrolledFrame >= fl.totalEndFrame) {
      shift += fl.totalEndFrame - fl.endFrame;
    } else if (unrolledFrame > fl.endFrame) {
      shift += unrolledFrame - fl.endFrame;
    }
  }
  return unrolledFrame - shift;
}

function collapseNotes(
  notes: readonly SongNote[],
  sharedLoops: readonly TracedFiniteLoop[],
): SongNote[] {
  if (sharedLoops.length === 0) return notes.slice();
  const out: SongNote[] = [];
  for (const n of notes) {
    if (isInsideDroppedLoopPass(n.startFrame, sharedLoops)) continue;
    out.push({
      ...n,
      startFrame: collapseFrame(n.startFrame, sharedLoops),
    });
  }
  return out;
}

function collapseTempoEvents(
  events: readonly TempoEvent[],
  sharedLoops: readonly TracedFiniteLoop[],
  collapsedMaxFrame: number,
): TempoEvent[] {
  if (sharedLoops.length === 0) return events.slice();
  const out: TempoEvent[] = [];
  for (const ev of events) {
    if (isInsideDroppedLoopPass(ev.frame, sharedLoops)) continue;
    const f = collapseFrame(ev.frame, sharedLoops);
    if (f < collapsedMaxFrame) {
      out.push({ frame: f, tempoIndex: ev.tempoIndex });
    }
  }
  return out;
}

function collapseEnvEvents(
  events: readonly SquareEnvelopeEvent[],
  sharedLoops: readonly TracedFiniteLoop[],
  unrolledMaxFrame: number,
): SquareEnvelopeEvent[] {
  if (sharedLoops.length === 0) return events.slice();
  const out: SquareEnvelopeEvent[] = [];
  for (const ev of events) {
    if (ev.frame >= unrolledMaxFrame) continue;
    if (isInsideDroppedLoopPass(ev.frame, sharedLoops)) continue;
    out.push({
      frame: collapseFrame(ev.frame, sharedLoops),
      kind: ev.kind,
      value: ev.value,
    });
  }
  return out;
}

function upsertTempoEvent(events: TempoEvent[], frame: number, tempoIndex: number): void {
  const last = events[events.length - 1];
  if (last && last.frame === frame) {
    events[events.length - 1] = { frame, tempoIndex };
  } else if (!last || last.tempoIndex !== tempoIndex) {
    events.push({ frame, tempoIndex });
  }
}

function upsertEnvEvent(
  events: SquareEnvelopeEvent[],
  frame: number,
  kind: 'pattern' | 'speed',
  value: number,
): void {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].frame < frame) break;
    if (events[i].frame === frame && events[i].kind === kind) {
      events[i] = { frame, kind, value };
      return;
    }
  }
  events.push({ frame, kind, value });
}

function normalizeTempoEvents(events: readonly TempoEvent[]): TempoEvent[] {
  const sorted = [...events].sort((a, b) => a.frame - b.frame);
  if (sorted.length === 0 || sorted[0].frame !== 0) {
    sorted.unshift({ frame: 0, tempoIndex: 0 });
  }
  return sorted;
}

function normalizeEnvEvents(
  events: readonly SquareEnvelopeEvent[],
  maxFrame: number,
): SquareEnvelopeEvent[] {
  const filtered = events.filter((e) => e.frame < maxFrame).sort((a, b) => a.frame - b.frame);
  const hasFrame0Pattern = filtered.some((e) => e.frame === 0 && e.kind === 'pattern');
  const hasFrame0Speed = filtered.some((e) => e.frame === 0 && e.kind === 'speed');

  const prefix: SquareEnvelopeEvent[] = [];
  if (!hasFrame0Pattern) prefix.push({ frame: 0, kind: 'pattern', value: 0 });
  if (!hasFrame0Speed) prefix.push({ frame: 0, kind: 'speed', value: 8 });

  return [...prefix, ...filtered];
}

function clipNotes(notes: readonly SongNote[], maxFrame: number): SongNote[] {
  const clipped: SongNote[] = [];
  for (const n of notes) {
    if (n.startFrame >= maxFrame) break;
    const end = Math.min(n.startFrame + n.durationFrames, maxFrame);
    const dur = end - n.startFrame;
    if (dur > 0) {
      clipped.push({ ...n, durationFrames: dur });
    }
  }
  return clipped;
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

function lcm(a: number, b: number): number {
  return Math.floor((a / gcd(a, b)) * b);
}
