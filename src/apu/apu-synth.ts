import type { ApuRegisterWrite, ApuSink, ChannelId } from '../types/index.ts';
import {
  APU_WORKLET_PROCESSOR_NAME,
  type ApuWorkletMessage,
  type ApuWorkletReply,
} from './apu-protocol.ts';
import apuWorkletUrl from './apu-worklet.ts?worker&url';

export interface OutputFilterOptions {
  /** Enable or bypass the high-pass + low-pass bandpass output stage. */
  enabled: boolean;
  /** High-pass cutoff in Hz (removes sub-bass rumble / DC). Default: 90 Hz. */
  highpassHz: number;
  /** Low-pass cutoff in Hz (softens harsh square-wave upper harmonics). Default: 8500 Hz. */
  lowpassHz: number;
}

export interface ApuSynthOptions {
  readonly masterGain?: number;
  readonly filter?: Partial<OutputFilterOptions>;
}

const DEFAULT_FILTER_OPTIONS: OutputFilterOptions = {
  enabled: true,
  highpassHz: 90,
  lowpassHz: 8500,
};

/** Idle silence duration (ms) after which OS/hardware audio endpoints may need a brief warm-up. */
const AUDIO_IDLE_WARMUP_MS = 10_000;
const WORKLET_READY_TIMEOUT_MS = 500;

/**
 * Main-thread Web Audio wrapper around the 2A03 AudioWorkletProcessor.
 * Implements `ApuSink` and routes audio through a configurable high-pass +
 * low-pass (bandpass) filter chain and master gain node.
 */
export class ApuSynth implements ApuSink {
  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private highpassFilter: BiquadFilterNode | null = null;
  private lowpassFilter: BiquadFilterNode | null = null;
  private masterGainNode: GainNode | null = null;

  private masterGain: number;
  private filterOptions: OutputFilterOptions;
  private startPromise: Promise<void> | null = null;
  private needsWarmup = true;
  private lastAudioActivityMs = 0;
  private nextPingId = 1;
  private readonly pendingPongs = new Map<number, () => void>();
  private readonly onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.hidden) {
      this.needsWarmup = true;
    }
  };
  private readonly mutedChannels: Record<ChannelId, boolean> = {
    sq1: false,
    sq2: false,
    tri: false,
  };
  private readonly channelGains: Record<ChannelId, number> = {
    sq1: 1,
    sq2: 1,
    tri: 1,
  };

  constructor(options: ApuSynthOptions = {}) {
    this.masterGain = options.masterGain ?? 0.45;
    this.filterOptions = {
      ...DEFAULT_FILTER_OPTIONS,
      ...options.filter,
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  /**
   * Initializes (or resumes) the AudioContext, loads the 2A03 AudioWorklet, and waits
   * until the audio render thread is actively pulling quanta so the start of playback
   * is never swallowed by cold audio device / tab-return wake-up latency.
   * Must be called from a user gesture (e.g. button click) per browser autoplay policy.
   */
  async ensureStarted(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }

    const run = this.ensureStartedInternal();
    this.startPromise = run;
    try {
      await run;
    } finally {
      if (this.startPromise === run) {
        this.startPromise = null;
      }
    }
  }

  private async ensureStartedInternal(): Promise<void> {
    if (!this.audioCtx) {
      this.needsWarmup = true;
      const ctx = new AudioContext();
      if (!ctx.audioWorklet) {
        await ctx.close();
        throw new Error(
          'AudioWorklet is unavailable in this context. Serve the app over http://localhost or https://.',
        );
      }

      await ctx.audioWorklet.addModule(apuWorkletUrl);

      const workletNode = new AudioWorkletNode(ctx, APU_WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      workletNode.port.onmessage = (event: MessageEvent<ApuWorkletReply>) => {
        if (event.data?.type === 'pong') {
          const resolve = this.pendingPongs.get(event.data.id);
          if (resolve) {
            this.pendingPongs.delete(event.data.id);
            resolve();
          }
        }
      };

      const highpass = ctx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = this.filterOptions.highpassHz;
      highpass.Q.value = 0.707;

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = this.filterOptions.lowpassHz;
      lowpass.Q.value = 0.707;

      const gain = ctx.createGain();
      gain.gain.value = this.masterGain;

      highpass.connect(lowpass);
      gain.connect(ctx.destination);

      this.audioCtx = ctx;
      this.workletNode = workletNode;
      this.highpassFilter = highpass;
      this.lowpassFilter = lowpass;
      this.masterGainNode = gain;

      this.applyFilterRouting();

      // Sync any mute / gain states set prior to AudioContext startup.
      for (const ch of ['sq1', 'sq2', 'tri'] as const) {
        this.post({ type: 'gain', channel: ch, gain: this.channelGains[ch] });
        if (this.mutedChannels[ch]) {
          this.post({ type: 'mute', channel: ch, muted: true });
        }
      }
    }

    if (this.audioCtx.state !== 'running') {
      this.needsWarmup = true;
      await this.audioCtx.resume();
    }

    const nowMs = performance.now();
    if (this.lastAudioActivityMs > 0 && nowMs - this.lastAudioActivityMs >= AUDIO_IDLE_WARMUP_MS) {
      this.needsWarmup = true;
    }

    const coldWake = this.needsWarmup;

    // Wait for the AudioWorklet's process() to actually pull audio quanta so queued
    // frame-0 writes aren't collapsed together before the audio thread starts running.
    await this.waitForWorkletRender(coldWake ? 2 : 1);

    if (coldWake && this.audioCtx) {
      const baseLat = typeof this.audioCtx.baseLatency === 'number' ? this.audioCtx.baseLatency : 0;
      const outLat =
        typeof this.audioCtx.outputLatency === 'number' ? this.audioCtx.outputLatency : 0;
      const warmupMs = Math.min(180, Math.max(50, Math.round((baseLat + outLat) * 1000) + 40));
      await new Promise<void>((resolve) => setTimeout(resolve, warmupMs));
    }

    this.needsWarmup = false;
    this.lastAudioActivityMs = performance.now();
  }

  private waitForWorkletRender(quanta: number): Promise<void> {
    if (!this.workletNode) {
      return Promise.resolve();
    }

    const id = this.nextPingId++;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingPongs.delete(id)) {
          resolve();
        }
      }, WORKLET_READY_TIMEOUT_MS);

      this.pendingPongs.set(id, () => {
        clearTimeout(timer);
        resolve();
      });

      this.post({ type: 'ping', id, quanta });
    });
  }

  writeRegister(addr: number, value: number): void {
    this.lastAudioActivityMs = performance.now();
    this.post({ type: 'write', addr, value });
  }

  writeRegisters(writes: readonly ApuRegisterWrite[]): void {
    if (writes.length === 0) return;
    this.lastAudioActivityMs = performance.now();
    this.post({ type: 'writes', writes });
  }

  setChannelMuted(channel: ChannelId, muted: boolean): void {
    this.mutedChannels[channel] = muted;
    this.post({ type: 'mute', channel, muted });
  }

  setChannelGain(channel: ChannelId, gain: number): void {
    const clamped = Math.max(0, Math.min(1, gain));
    this.channelGains[channel] = clamped;
    this.mutedChannels[channel] = clamped === 0;
    this.post({ type: 'gain', channel, gain: clamped });
  }

  getChannelGain(channel: ChannelId): number {
    return this.mutedChannels[channel] ? 0 : this.channelGains[channel];
  }

  isChannelMuted(channel: ChannelId): boolean {
    return this.mutedChannels[channel];
  }

  silenceAll(): void {
    this.post({ type: 'silence' });
  }

  reset(): void {
    this.post({ type: 'reset' });
  }

  setMasterGain(gain: number): void {
    this.masterGain = Math.max(0, Math.min(1, gain));
    if (this.masterGainNode && this.audioCtx) {
      this.masterGainNode.gain.setTargetAtTime(
        this.masterGain,
        this.audioCtx.currentTime,
        0.01,
      );
    }
  }

  getFilterOptions(): Readonly<OutputFilterOptions> {
    return { ...this.filterOptions };
  }

  setFilterOptions(partial: Partial<OutputFilterOptions>): void {
    const enabledChanged =
      partial.enabled !== undefined && partial.enabled !== this.filterOptions.enabled;

    this.filterOptions = {
      ...this.filterOptions,
      ...partial,
    };

    if (this.audioCtx && this.highpassFilter && this.lowpassFilter) {
      const now = this.audioCtx.currentTime;
      this.highpassFilter.frequency.setTargetAtTime(
        this.filterOptions.highpassHz,
        now,
        0.01,
      );
      this.lowpassFilter.frequency.setTargetAtTime(
        this.filterOptions.lowpassHz,
        now,
        0.01,
      );
      if (enabledChanged) {
        this.applyFilterRouting();
      }
    }
  }

  async dispose(): Promise<void> {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    for (const resolve of this.pendingPongs.values()) {
      resolve();
    }
    this.pendingPongs.clear();
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    this.highpassFilter?.disconnect();
    this.lowpassFilter?.disconnect();
    this.masterGainNode?.disconnect();
    this.highpassFilter = null;
    this.lowpassFilter = null;
    this.masterGainNode = null;

    if (this.audioCtx) {
      await this.audioCtx.close();
      this.audioCtx = null;
    }
  }

  private applyFilterRouting(): void {
    if (
      !this.workletNode ||
      !this.highpassFilter ||
      !this.lowpassFilter ||
      !this.masterGainNode
    ) {
      return;
    }

    this.workletNode.disconnect();
    this.lowpassFilter.disconnect();

    if (this.filterOptions.enabled) {
      this.workletNode.connect(this.highpassFilter);
      this.lowpassFilter.connect(this.masterGainNode);
    } else {
      this.workletNode.connect(this.masterGainNode);
    }
  }

  private post(message: ApuWorkletMessage): void {
    this.workletNode?.port.postMessage(message);
  }
}
