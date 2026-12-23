import type { ApuSynth } from '../apu/index.ts';
import {
  LUT_ENV_PATTERNS,
  LUT_ENV_SPEEDS,
  LUT_NOTE_FREQS,
  NTSC_FRAME_RATE,
} from '../engine/index.ts';
import { pitchToFf1, type SquareChannelId } from '../model/index.ts';
import type { ChannelId } from '../types/index.ts';

/**
 * Briefly auditions a single pitch or a live FF1 envelope preview through the 2A03 APU
 * when clicking the sideways piano keyboard, inserting notes, or previewing envelopes.
 */
export class NoteAuditioner {
  private readonly apu: ApuSynth;
  private stopTimer: number | null = null;
  private envInterval: number | null = null;

  constructor(apu: ApuSynth) {
    this.apu = apu;
  }

  async play(channel: ChannelId, pitch: number, durationMs = 220): Promise<void> {
    this.clearTimers();

    let octave: number;
    let semitone: number;
    try {
      ({ octave, semitone } = pitchToFf1(channel, pitch));
    } catch {
      return;
    }

    await this.apu.ensureStarted();
    const timer = LUT_NOTE_FREQS[octave][semitone];

    this.apu.silenceAll();
    this.apu.setChannelGain(channel, 1.0);

    if (channel === 'sq1') {
      this.apu.writeRegisters([
        { addr: 0x4015, value: 0x07 },
        { addr: 0x4000, value: 0x70 | 0x0b }, // 25% duty
        { addr: 0x4001, value: 0x7f },
        { addr: 0x4002, value: timer & 0xff },
        { addr: 0x4003, value: (timer >> 8) & 0x07 },
      ]);
    } else if (channel === 'sq2') {
      this.apu.writeRegisters([
        { addr: 0x4015, value: 0x07 },
        { addr: 0x4004, value: 0x30 | 0x0b }, // 12.5% duty
        { addr: 0x4005, value: 0x7f },
        { addr: 0x4006, value: timer & 0xff },
        { addr: 0x4007, value: (timer >> 8) & 0x07 },
      ]);
    } else {
      this.apu.writeRegisters([
        { addr: 0x4015, value: 0x07 },
        { addr: 0x4008, value: 0x8f },
        { addr: 0x400a, value: timer & 0xff },
        { addr: 0x400b, value: (timer >> 8) & 0x07 },
      ]);
    }

    this.stopTimer = window.setTimeout(() => {
      this.stopTimer = null;
      this.apu.silenceAll();
    }, durationMs);
  }

  /**
   * Plays a ~1-second sample note on Sq1 (25% duty) or Sq2 (12.5% duty) stepping
   * through the real FF1 32-entry envelope pattern at the exact 5.3 fixed-point speed.
   */
  async playEnvelopePreview(
    channel: SquareChannelId,
    patternIndex: number,
    speedIndex: number,
    pitch = 60,
    totalFrames = 64,
  ): Promise<void> {
    this.clearTimers();

    const { octave, semitone } = pitchToFf1(channel, pitch);
    const timer = LUT_NOTE_FREQS[octave][semitone];
    const pattern = LUT_ENV_PATTERNS[patternIndex & 0x0f];
    const rate = LUT_ENV_SPEEDS[speedIndex & 0x0f];

    await this.apu.ensureStarted();
    this.apu.silenceAll();
    this.apu.setChannelGain(channel, 1.0);

    const volReg = channel === 'sq1' ? 0x4000 : 0x4004;
    const sweepReg = channel === 'sq1' ? 0x4001 : 0x4005;
    const loReg = channel === 'sq1' ? 0x4002 : 0x4006;
    const hiReg = channel === 'sq1' ? 0x4003 : 0x4007;
    const dutyFlags = channel === 'sq1' ? 0x70 : 0x30;

    let envPos = 0;
    let envRem = 0;
    let elapsed = 0;

    // Frame 0: enable channel, set frequency + initial envelope volume
    this.apu.writeRegisters([
      { addr: 0x4015, value: 0x07 },
      { addr: volReg, value: dutyFlags | (pattern[0] & 0x0f) },
      { addr: sweepReg, value: 0x7f },
      { addr: loReg, value: timer & 0xff },
      { addr: hiReg, value: (timer >> 8) & 0x07 },
    ]);

    const frameMs = 1000 / NTSC_FRAME_RATE;
    this.envInterval = window.setInterval(() => {
      elapsed++;
      if (elapsed >= totalFrames) {
        this.stop();
        return;
      }

      const sum = rate + envRem;
      if (sum >= 8) {
        envRem = sum & 7;
        envPos = Math.min(0x1f, envPos + (sum >> 3));
      } else {
        envRem = sum;
      }

      this.apu.writeRegister(volReg, dutyFlags | (pattern[envPos] & 0x0f));
    }, frameMs);
  }

  stop(): void {
    this.clearTimers();
    this.apu.silenceAll();
  }

  private clearTimers(): void {
    if (this.stopTimer !== null) {
      window.clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    if (this.envInterval !== null) {
      window.clearInterval(this.envInterval);
      this.envInterval = null;
    }
  }
}
