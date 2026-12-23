import { NTSC_FRAME_RATE } from '../engine/index.ts';
import type {
  ApuSink,
  ChannelId,
  EngineFrameResult,
  MemoryReader,
  MusicEngine,
  TrackPointers,
} from '../types/index.ts';

export type TransportStatus = 'idle' | 'playing' | 'paused' | 'stopped';

export interface TransportState {
  readonly status: TransportStatus;
  readonly loaded: boolean;
  readonly frame: number;
  readonly speed: number;
  readonly effectiveHz: number;
  readonly muted: Readonly<Record<ChannelId, boolean>>;
  readonly lastResult: EngineFrameResult | null;
}

export type TransportListener = (state: TransportState) => void;

export interface PlaybackTransportOptions {
  readonly engine: MusicEngine;
  readonly apu: ApuSink;
  readonly ensureAudioStarted?: () => Promise<void>;
  /** Optional clock override for deterministic unit testing. */
  readonly now?: () => number;
}

const MIN_SPEED = 0.1;
const MAX_SPEED = 4.0;
const TICK_POLL_MS = 8;
const MAX_CATCHUP_FRAMES = 4;

/**
 * Coordinates an FF1 MusicEngine and a 2A03 ApuSink.
 *
 * Slowdown works by scaling how often the engine steps (`60.0988 * speed` Hz)
 * while the 2A03 APU stays clocked at 1,789,773 Hz — slowing tempo without
 * changing pitch.
 */
export class PlaybackTransport {
  private readonly engine: MusicEngine;
  private readonly apu: ApuSink;
  private readonly ensureAudioStarted?: () => Promise<void>;
  private readonly now: () => number;

  private status: TransportStatus = 'idle';
  private loaded = false;
  private speed = 1.0;
  private frame = 0;
  private lastResult: EngineFrameResult | null = null;
  private readonly muted: Record<ChannelId, boolean> = {
    sq1: false,
    sq2: false,
    tri: false,
  };
  private readonly gains: Record<ChannelId, number> = {
    sq1: 1,
    sq2: 1,
    tri: 1,
  };

  private timerId: ReturnType<typeof setInterval> | null = null;
  private lastTickMs = 0;
  private accumulatorMs = 0;
  private playRequestToken = 0;
  private isStarting = false;
  private readonly listeners = new Set<TransportListener>();

  constructor(options: PlaybackTransportOptions) {
    this.engine = options.engine;
    this.apu = options.apu;
    this.ensureAudioStarted = options.ensureAudioStarted;
    this.now = options.now ?? (() => performance.now());
  }

  load(
    memory: MemoryReader,
    pointers: TrackPointers,
    active?: Readonly<Partial<Record<ChannelId, boolean>>>,
  ): void {
    this.playRequestToken++;
    this.isStarting = false;
    this.stopTimer();
    this.apu.silenceAll();
    this.engine.load(memory, pointers, active);
    this.loaded = true;
    this.frame = 0;
    this.status = 'stopped';
    this.lastResult = this.engine.seekToFrame(0);
    this.emit();
  }

  async play(): Promise<void> {
    if (!this.loaded || this.status === 'playing' || this.isStarting) return;

    const token = ++this.playRequestToken;
    this.isStarting = true;

    try {
      if (this.ensureAudioStarted) {
        await this.ensureAudioStarted();
      }
    } finally {
      if (token === this.playRequestToken) {
        this.isStarting = false;
      }
    }

    if (token !== this.playRequestToken || !this.loaded) return;

    if (this.lastResult?.stopped) {
      this.engine.reset();
      this.frame = 0;
    } else {
      // Always sync engine to the current playhead frame (preserves seeking before first Play
      // and re-triggers held notes cleanly on resume from pause).
      this.engine.seekToFrame(this.frame);
    }

    // Apply current gain / mute state before emitting first frame.
    for (const ch of ['sq1', 'sq2', 'tri'] as const) {
      if (this.apu.setChannelGain) {
        this.apu.setChannelGain(ch, this.muted[ch] ? 0 : this.gains[ch]);
      } else {
        this.apu.setChannelMuted(ch, this.muted[ch]);
      }
    }

    this.status = 'playing';
    this.accumulatorMs = 0;
    this.lastTickMs = this.now();

    // Emit the initial frame immediately for zero-latency button response.
    this.advanceOneFrame();

    if (this.status === 'playing' && this.timerId === null) {
      this.timerId = setInterval(() => this.onTimerTick(), TICK_POLL_MS);
    }
    this.emit();
  }

  pause(): void {
    if (this.isStarting) {
      this.playRequestToken++;
      this.isStarting = false;
      this.apu.silenceAll();
      return;
    }
    if (this.status !== 'playing') return;
    this.stopTimer();
    this.apu.silenceAll();
    this.status = 'paused';
    this.emit();
  }

  stop(): void {
    this.playRequestToken++;
    this.isStarting = false;
    this.stopTimer();
    this.apu.silenceAll();
    if (this.loaded) {
      this.lastResult = this.engine.seekToFrame(0);
    }
    this.frame = 0;
    this.status = this.loaded ? 'stopped' : 'idle';
    this.emit();
  }

  seekToFrame(targetFrame: number): void {
    if (!this.loaded) return;
    const clamped = Math.max(0, Math.floor(targetFrame));
    const wasPlaying = this.status === 'playing';

    this.apu.silenceAll();
    this.lastResult = this.engine.seekToFrame(clamped);
    this.frame = this.lastResult.frame;
    this.accumulatorMs = 0;
    this.lastTickMs = this.now();

    if (wasPlaying) {
      if (this.lastResult.stopped) {
        this.stopTimer();
        this.status = 'stopped';
      } else {
        this.advanceOneFrame();
      }
    } else if (!this.lastResult.stopped && this.frame > 0) {
      this.status = 'paused';
    }

    this.emit();
  }

  setSpeed(multiplier: number): void {
    if (!Number.isFinite(multiplier)) return;
    this.speed = Math.max(MIN_SPEED, Math.min(MAX_SPEED, multiplier));
    // Reset accumulator so speed change takes effect cleanly without jumpiness.
    this.accumulatorMs = 0;
    this.lastTickMs = this.now();
    this.emit();
  }

  setChannelMuted(channel: ChannelId, muted: boolean): void {
    this.muted[channel] = muted;
    this.apu.setChannelMuted(channel, muted);
    this.emit();
  }

  setChannelGain(channel: ChannelId, gain: number): void {
    const clamped = Math.max(0, Math.min(1, gain));
    this.gains[channel] = clamped;
    this.muted[channel] = clamped === 0;
    if (this.apu.setChannelGain) {
      this.apu.setChannelGain(channel, clamped);
    } else {
      this.apu.setChannelMuted(channel, clamped === 0);
    }
    this.emit();
  }

  getState(): TransportState {
    return {
      status: this.status,
      loaded: this.loaded,
      frame: this.frame,
      speed: this.speed,
      effectiveHz: NTSC_FRAME_RATE * this.speed,
      muted: { ...this.muted },
      lastResult: this.lastResult,
    };
  }

  subscribe(listener: TransportListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.playRequestToken++;
    this.isStarting = false;
    this.stopTimer();
    this.apu.silenceAll();
    this.listeners.clear();
  }

  /** Exposed for deterministic tests or manual stepping. */
  stepOnce(): EngineFrameResult | null {
    if (!this.loaded) return null;
    this.advanceOneFrame();
    this.emit();
    return this.lastResult;
  }

  private onTimerTick(): void {
    if (this.status !== 'playing') return;

    const currentMs = this.now();
    const elapsedMs = Math.max(0, currentMs - this.lastTickMs);
    this.lastTickMs = currentMs;

    const frameDurationMs = 1000 / (NTSC_FRAME_RATE * this.speed);
    this.accumulatorMs += elapsedMs;

    // Prevent large bursts if the browser tab was backgrounded.
    const maxAccum = frameDurationMs * MAX_CATCHUP_FRAMES;
    if (this.accumulatorMs > maxAccum) {
      this.accumulatorMs = maxAccum;
    }

    let stepped = false;
    while (this.accumulatorMs >= frameDurationMs && this.status === 'playing') {
      this.accumulatorMs -= frameDurationMs;
      this.advanceOneFrame();
      stepped = true;
    }

    if (stepped) {
      this.emit();
    }
  }

  private advanceOneFrame(): void {
    const result = this.engine.stepFrame();
    this.lastResult = result;
    this.frame = result.frame;

    if (result.writes.length > 0) {
      this.apu.writeRegisters(result.writes);
    }

    if (result.stopped) {
      this.stopTimer();
      this.apu.silenceAll();
      this.status = 'stopped';
    }
  }

  private stopTimer(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
