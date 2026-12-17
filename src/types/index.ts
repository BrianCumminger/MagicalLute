/**
 * Shared narrow interfaces decoupling the FF1 Music Editor's core modules:
 *   UI <-> Transport <-> FF1 Engine <-> Memory
 *                     \-> 2A03 APU Synth
 */

export const CHANNELS = ['sq1', 'sq2', 'tri'] as const;
export type ChannelId = (typeof CHANNELS)[number];

/** A single write to a 2A03 APU register ($4000-$400B, $4015). */
export interface ApuRegisterWrite {
  readonly addr: number;
  readonly value: number;
}

/**
 * Narrow interface for any 2A03 APU audio backend (AudioWorklet, mock logger for tests, etc.).
 */
export interface ApuSink {
  writeRegister(addr: number, value: number): void;
  writeRegisters(writes: readonly ApuRegisterWrite[]): void;
  setChannelMuted(channel: ChannelId, muted: boolean): void;
  setChannelGain?(channel: ChannelId, gain: number): void;
  silenceAll(): void;
}

/**
 * Read-only 16-bit address space interface used by the FF1 music engine
 * so absolute loop pointers ($D0-$D7) resolve identically to NES memory.
 */
export interface MemoryReader {
  readByte(addr: number): number;
  readWord(addr: number): number;
}

/** Starting 16-bit memory addresses for each of the 3 FF1 music tracks. */
export interface TrackPointers {
  readonly sq1: number;
  readonly sq2: number;
  readonly tri: number;
}

/** Per-channel telemetry snapshot emitted each frame for UI playheads and meters. */
export interface ChannelTelemetry {
  readonly channel: ChannelId;
  readonly active: boolean;
  readonly scorePtr: number;
  readonly freqTimer: number;
  readonly volume: number;
  readonly lengthRemaining: number;
  readonly octave: number;
  readonly tempoIndex: number;
  readonly envPattern: number;
  readonly envSpeed: number;
  readonly loopCounter: number;
}

/** Output produced by advancing the FF1 music engine by one 60 Hz frame. */
export interface EngineFrameResult {
  readonly frame: number;
  readonly writes: readonly ApuRegisterWrite[];
  readonly channels: Readonly<Record<ChannelId, ChannelTelemetry>>;
  readonly stopped: boolean;
  readonly error?: string;
}

/** Pure, deterministic FF1 music engine contract (zero browser/audio dependencies). */
export interface MusicEngine {
  load(
    memory: MemoryReader,
    pointers: TrackPointers,
    active?: Readonly<Partial<Record<ChannelId, boolean>>>,
  ): void;
  reset(): void;
  stepFrame(): EngineFrameResult;
  seekToFrame(targetFrame: number): EngineFrameResult;
}
