import {
  CHANNELS,
  type ApuRegisterWrite,
  type ChannelId,
  type ChannelTelemetry,
  type EngineFrameResult,
  type MemoryReader,
  type MusicEngine,
  type TrackPointers,
} from '../types/index.ts';
import {
  LUT_ENV_PATTERNS,
  LUT_ENV_SPEEDS,
  LUT_NOTE_FREQS,
  LUT_NOTE_LENGTHS,
} from './ff1-luts.ts';

/** Guard against malformed hex (e.g. a $D0 loop pointing to itself with no notes). */
const MAX_COMMANDS_PER_FRAME = 256;

interface ChannelState {
  readonly id: ChannelId;
  active: boolean;
  scorePtr: number;
  freqTimer: number;
  /** True when frequency registers ($4002/$4003, $4006/$4007, $400A/$400B) need writing. */
  freqDirty: boolean;
  /** Triangle-only rest flag (matches ch_freq+1 == $FF in bank_0D.asm). */
  triSilenced: boolean;
  vol: number;
  lenCtr: number;
  envPos: number;
  envRem: number;
  envSpeedIndex: number;
  envRate: number;
  envPattern: number;
  octave: number;
  tempoIndex: number;
  loopCtr: number;
}

function createChannelState(id: ChannelId): ChannelState {
  return {
    id,
    active: false,
    scorePtr: 0,
    freqTimer: 0,
    freqDirty: false,
    triSilenced: id === 'tri',
    vol: 0,
    lenCtr: 1,
    envPos: 0,
    envRem: 0,
    envSpeedIndex: 8, // $08 = 1.0 step/frame safe default if track omits $F8
    envRate: LUT_ENV_SPEEDS[8],
    envPattern: 0,
    octave: 0,
    tempoIndex: 0,
    loopCtr: 0,
  };
}

/**
 * Pure TypeScript reimplementation of the Final Fantasy 1 (NES) music engine
 * from bank_0D.asm (Music_NewSong / MusicPlay / Music_DoScore).
 */
export class Ff1MusicEngine implements MusicEngine {
  private memory: MemoryReader | null = null;
  private pointers: TrackPointers = { sq1: 0, sq2: 0, tri: 0 };
  private activeMask: Record<ChannelId, boolean> = { sq1: false, sq2: false, tri: false };

  private readonly channels: Record<ChannelId, ChannelState> = {
    sq1: createChannelState('sq1'),
    sq2: createChannelState('sq2'),
    tri: createChannelState('tri'),
  };

  private frame = 0;
  private needsChannelEnable = true;
  private stopPending = false;
  private stopped = true;
  private errorMessage: string | undefined;

  load(
    memory: MemoryReader,
    pointers: TrackPointers,
    active?: Readonly<Partial<Record<ChannelId, boolean>>>,
  ): void {
    this.memory = memory;
    this.pointers = { ...pointers };
    this.activeMask = {
      sq1: active?.sq1 ?? true,
      sq2: active?.sq2 ?? true,
      tri: active?.tri ?? true,
    };
    this.reset();
  }

  reset(): void {
    this.frame = 0;
    this.needsChannelEnable = true;
    this.stopPending = false;
    this.stopped = false;
    this.errorMessage = undefined;

    for (const id of CHANNELS) {
      const fresh = createChannelState(id);
      fresh.active = this.activeMask[id];
      fresh.scorePtr = this.pointers[id] & 0xffff;
      Object.assign(this.channels[id], fresh);
    }

    if (!this.memory) {
      this.stopped = true;
      return;
    }

    const anyActive = CHANNELS.some((id) => this.channels[id].active);
    if (!anyActive) {
      this.stopped = true;
      return;
    }

    // Prime all active channels (equivalent to Music_NewSong before playback starts).
    for (const id of CHANNELS) {
      const ch = this.channels[id];
      if (!ch.active) continue;
      this.processChannelScore(ch);
      if (!this.stopPending && !this.stopped) {
        ch.vol = LUT_ENV_PATTERNS[ch.envPattern][Math.min(ch.envPos, 0x1f)];
      }
    }
  }

  stepFrame(): EngineFrameResult {
    if (!this.memory || this.stopped) {
      return this.buildResult([]);
    }

    const writes: ApuRegisterWrite[] = [];

    if (this.stopPending) {
      writes.push(
        { addr: 0x4000, value: 0x70 },
        { addr: 0x4004, value: 0x70 },
        { addr: 0x4008, value: 0x80 },
      );
      this.stopped = true;
      this.stopPending = false;
      const result = this.buildResult(writes);
      this.frame++;
      return result;
    }

    if (this.needsChannelEnable) {
      writes.push({ addr: 0x4015, value: 0x07 });
      this.needsChannelEnable = false;
    }

    // 1) Emit APU register writes for the current frame (bank_0D.asm :: MusicPlay @Resume)
    this.emitSquare1Writes(this.channels.sq1, writes);
    this.emitSquare2Writes(this.channels.sq2, writes);
    this.emitTriangleWrites(this.channels.tri, writes);

    // Snapshot channel telemetry representing what is sounding on THIS frame.
    const result = this.buildResult(writes);

    // 2) Advance score counters and envelopes for the NEXT frame (bank_0D.asm :: @UpdateLoop)
    for (const id of CHANNELS) {
      const ch = this.channels[id];
      if (!ch.active) continue;

      ch.lenCtr = (ch.lenCtr - 1) & 0xff;
      if (ch.lenCtr === 0) {
        this.processChannelScore(ch);
        if (this.stopped) break;
        if (!this.stopPending) {
          ch.envPos = Math.min(ch.envPos, 0x1f);
          ch.vol = LUT_ENV_PATTERNS[ch.envPattern][ch.envPos];
        }
      } else {
        // 5.3 fixed-point envelope progression
        const sum = ch.envRate + ch.envRem;
        if (sum >= 8) {
          ch.envRem = sum & 7;
          ch.envPos = Math.min(0x1f, ch.envPos + (sum >> 3));
          ch.vol = LUT_ENV_PATTERNS[ch.envPattern][ch.envPos];
        } else {
          ch.envRem = sum;
        }
      }
    }

    this.frame++;
    return result;
  }

  /**
   * Resets and fast-forwards deterministically to `targetFrame`, leaving the engine
   * ready to emit `targetFrame` on the next `stepFrame()` call (with dirty flags set
   * so sustained notes re-trigger cleanly on the APU).
   */
  seekToFrame(targetFrame: number): EngineFrameResult {
    const clampedTarget = Math.max(0, Math.floor(targetFrame));
    this.reset();

    for (let f = 0; f < clampedTarget; f++) {
      if (this.stopped) break;
      this.stepFrame();
    }

    // Force frequency + enable writes on the next active frame so seeking into
    // the middle of a sustained note immediately sounds on the APU.
    this.needsChannelEnable = true;
    for (const id of CHANNELS) {
      const ch = this.channels[id];
      if (ch.active && !(id === 'tri' && ch.triSilenced)) {
        ch.freqDirty = true;
      }
    }

    return this.buildResult([]);
  }

  getFrame(): number {
    return this.frame;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  private emitSquare1Writes(ch: ChannelState, writes: ApuRegisterWrite[]): void {
    if (!ch.active) {
      writes.push({ addr: 0x4000, value: 0x70 });
      return;
    }

    writes.push(
      { addr: 0x4000, value: (ch.vol & 0x0f) | 0x70 }, // fixed 25% duty, length halt, const vol
      { addr: 0x4001, value: 0x7f }, // sweep disabled
    );

    if (ch.freqDirty) {
      writes.push(
        { addr: 0x4002, value: ch.freqTimer & 0xff },
        { addr: 0x4003, value: (ch.freqTimer >> 8) & 0x07 },
      );
      ch.freqDirty = false;
    }
  }

  private emitSquare2Writes(ch: ChannelState, writes: ApuRegisterWrite[]): void {
    if (!ch.active) {
      writes.push({ addr: 0x4004, value: 0x30 });
      return;
    }

    // Square 2 ORs with %00110000 (12.5% duty unless envelope sets duty bits 7-6).
    writes.push(
      { addr: 0x4004, value: (ch.vol & 0xcf) | 0x30 },
      { addr: 0x4005, value: 0x7f },
    );

    if (ch.freqDirty) {
      writes.push(
        { addr: 0x4006, value: ch.freqTimer & 0xff },
        { addr: 0x4007, value: (ch.freqTimer >> 8) & 0x07 },
      );
      ch.freqDirty = false;
    }
  }

  private emitTriangleWrites(ch: ChannelState, writes: ApuRegisterWrite[]): void {
    if (!ch.active || ch.triSilenced) {
      writes.push({ addr: 0x4008, value: 0x80 });
      return;
    }

    if (ch.freqDirty) {
      writes.push(
        { addr: 0x4008, value: 0x8f },
        { addr: 0x400a, value: ch.freqTimer & 0xff },
        { addr: 0x400b, value: (ch.freqTimer >> 8) & 0x07 },
      );
      ch.freqDirty = false;
    }
  }

  private processChannelScore(ch: ChannelState): void {
    const mem = this.memory!;

    for (let steps = 0; steps < MAX_COMMANDS_PER_FRAME; steps++) {
      const code = mem.readByte(ch.scorePtr);

      // $00-$BF: Note (high nibble = semitone 0..11, low nibble = length index 0..15)
      if (code < 0xc0) {
        const noteIndex = (code >> 4) & 0x0f;
        const lenIndex = code & 0x0f;

        ch.freqTimer = LUT_NOTE_FREQS[ch.octave][noteIndex];
        ch.freqDirty = true;
        if (ch.id === 'tri') {
          ch.triSilenced = false;
        }

        ch.lenCtr = LUT_NOTE_LENGTHS[ch.tempoIndex][lenIndex];
        ch.envPos = 0;
        ch.envRem = 0;
        ch.scorePtr = (ch.scorePtr + 1) & 0xffff;
        return;
      }

      // $C0-$CF: Rest (silences triangle; sustains squares without resetting envelope)
      if (code < 0xd0) {
        const lenIndex = code & 0x0f;
        ch.lenCtr = LUT_NOTE_LENGTHS[ch.tempoIndex][lenIndex];
        if (ch.id === 'tri') {
          ch.triSilenced = true;
        }
        ch.scorePtr = (ch.scorePtr + 1) & 0xffff;
        return;
      }

      // $D0-$D7: Loop ($D0 = infinite, $D1-$D7 = repeat 1..7 times)
      if (code < 0xd8) {
        const repeatCount = code & 0x0f;
        if (ch.loopCtr === 0) {
          ch.loopCtr = repeatCount;
          ch.scorePtr = mem.readWord(ch.scorePtr + 1);
        } else {
          ch.loopCtr = (ch.loopCtr - 1) & 0xff;
          if (ch.loopCtr !== 0) {
            ch.scorePtr = mem.readWord(ch.scorePtr + 1);
          } else {
            ch.scorePtr = (ch.scorePtr + 3) & 0xffff;
          }
        }
        continue;
      }

      // $D8-$DF: Octave select (0..3 valid; clamp higher buggy values to 3)
      if (code < 0xe0) {
        ch.octave = Math.min(code & 0x07, LUT_NOTE_FREQS.length - 1);
        ch.scorePtr = (ch.scorePtr + 1) & 0xffff;
        continue;
      }

      // $E0-$EF: Envelope pattern select (0..15)
      if (code < 0xf0) {
        ch.envPattern = code & 0x0f;
        ch.scorePtr = (ch.scorePtr + 1) & 0xffff;
        continue;
      }

      // $FF: End of song marker — stops all channels on the next frame
      if (code === 0xff) {
        this.stopPending = true;
        return;
      }

      // $F8: Envelope speed (following byte's low 4 bits)
      if (code === 0xf8) {
        const speedIdx = mem.readByte(ch.scorePtr + 1) & 0x0f;
        ch.envSpeedIndex = speedIdx;
        ch.envRate = LUT_ENV_SPEEDS[speedIdx];
        ch.scorePtr = (ch.scorePtr + 2) & 0xffff;
        continue;
      }

      // $F9-$FE: Tempo select (0..5)
      if (code >= 0xf9) {
        ch.tempoIndex = (code - 0xf9) % LUT_NOTE_LENGTHS.length;
        ch.scorePtr = (ch.scorePtr + 1) & 0xffff;
        continue;
      }

      // $F0-$F7: Unused no-op bytes
      ch.scorePtr = (ch.scorePtr + 1) & 0xffff;
    }

    this.errorMessage =
      `Channel ${ch.id.toUpperCase()} exceeded ${MAX_COMMANDS_PER_FRAME} control bytes without a note or rest ` +
      `(likely an infinite loop at $${ch.scorePtr.toString(16).toUpperCase().padStart(4, '0')}).`;
    this.stopped = true;
  }

  private buildResult(writes: readonly ApuRegisterWrite[]): EngineFrameResult {
    return {
      frame: this.frame,
      writes,
      channels: {
        sq1: snapshotChannel(this.channels.sq1),
        sq2: snapshotChannel(this.channels.sq2),
        tri: snapshotChannel(this.channels.tri),
      },
      stopped: this.stopped,
      error: this.errorMessage,
    };
  }
}

function snapshotChannel(ch: ChannelState): ChannelTelemetry {
  return {
    channel: ch.id,
    active: ch.active,
    scorePtr: ch.scorePtr,
    freqTimer: ch.freqTimer,
    volume: ch.id === 'tri' ? (ch.triSilenced ? 0 : 15) : ch.vol,
    lengthRemaining: ch.lenCtr,
    octave: ch.octave,
    tempoIndex: ch.tempoIndex,
    envPattern: ch.envPattern,
    envSpeed: ch.envSpeedIndex,
    loopCounter: ch.loopCtr,
  };
}
