import { LUT_NOTE_LENGTHS } from '../engine/index.ts';
import { CHANNELS, type ChannelId, type MemoryReader, type TrackPointers } from '../types/index.ts';
import {
  SONG_SCHEMA_VERSION,
  createNoteId,
  ff1ToPitch,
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

interface ChannelTrace {
  readonly notes: SongNote[];
  readonly tempoEvents: TempoEvent[];
  readonly envEvents: SquareEnvelopeEvent[];
  readonly stopFrame: number | null;
  readonly loop: SongLoop | null;
}

/**
 * Decompiles raw FF1 bytecode from memory into a linear, editable `Song` model.
 *
 * - Finite loops ($D1-$D7) are unrolled into linear notes & events.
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
  const primaryChannel = CHANNELS.find((ch) => activeMask[ch]) ?? 'sq1';
  const rawTempos = finalTraces[primaryChannel].tempoEvents.filter(
    (e) => e.frame < targetEndFrame,
  );
  const tempoEvents = normalizeTempoEvents(rawTempos);

  return {
    version: SONG_SCHEMA_VERSION,
    title: options.title ?? 'Imported Song',
    barFrames: options.barFrames ?? 64,
    barOffsetFrames: options.barOffsetFrames ?? 0,
    beatDivisions: options.beatDivisions ?? 4,
    channelModes: {
      sq1: 'enabled',
      sq2: 'enabled',
      tri: 'enabled',
    },
    tempoEvents,
    finiteLoops: [],
    loop: songLoop,
    tracks: {
      sq1: {
        notes: clipNotes(finalTraces.sq1.notes, targetEndFrame),
        envelopeEvents: normalizeEnvEvents(finalTraces.sq1.envEvents, targetEndFrame),
      },
      sq2: {
        notes: clipNotes(finalTraces.sq2.notes, targetEndFrame),
        envelopeEvents: normalizeEnvEvents(finalTraces.sq2.envEvents, targetEndFrame),
      },
      tri: {
        notes: clipNotes(finalTraces.tri.notes, targetEndFrame),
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
  const firstVisitFrame = new Map<number, number>();

  let stopFrame: number | null = null;
  let loop: SongLoop | null = null;

  while (frame < maxFrames) {
    let advanced = false;

    for (let ops = 0; ops < MAX_CONTROL_OPS_PER_STEP; ops++) {
      if (!firstVisitFrame.has(scorePtr)) {
        firstVisitFrame.set(scorePtr, frame);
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
            return { notes, tempoEvents, envEvents, stopFrame, loop };
          }
          scorePtr = targetAddr;
          continue;
        }

        if (loopCtr === 0) {
          loopCtr = repeatCount;
          scorePtr = targetAddr;
        } else {
          loopCtr = (loopCtr - 1) & 0xff;
          if (loopCtr !== 0) {
            scorePtr = targetAddr;
          } else {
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
        return { notes, tempoEvents, envEvents, stopFrame, loop };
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

  return { notes, tempoEvents, envEvents, stopFrame, loop };
}

function emptyTrace(): ChannelTrace {
  return {
    notes: [],
    tempoEvents: [],
    envEvents: [],
    stopFrame: null,
    loop: null,
  };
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
