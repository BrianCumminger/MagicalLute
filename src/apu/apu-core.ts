import type { ApuRegisterWrite, ApuSink, ChannelId } from '../types/index.ts';

/** NTSC NES 2A03 CPU clock frequency in Hz. */
export const NTSC_CPU_CLOCK = 1_789_773;

/** Standard NTSC APU frame counter quarter-frame rate (~240 Hz) for Triangle linear counter. */
const QUARTER_FRAME_HZ = 240;

/**
 * Hardware 8-step duty cycle waveforms for 2A03 Pulse channels ($4000/$4004 bits 7-6):
 *   0 = 12.5%, 1 = 25%, 2 = 50%, 3 = 75% (25% inverted)
 */
const PULSE_DUTY_TABLE: readonly (readonly number[])[] = [
  [0, 1, 0, 0, 0, 0, 0, 0],
  [0, 1, 1, 0, 0, 0, 0, 0],
  [0, 1, 1, 1, 1, 0, 0, 0],
  [1, 0, 0, 1, 1, 1, 1, 1],
];

/** Hardware 32-step 4-bit quantized waveform for the 2A03 Triangle channel. */
const TRIANGLE_TABLE: readonly number[] = [
  15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
];

interface PulseChannelState {
  enabled: boolean;
  muted: boolean;
  gain: number;
  duty: number;
  volume: number;
  timer: number;
  step: number;
  phaseCycles: number;
}

interface TriangleChannelState {
  enabled: boolean;
  muted: boolean;
  gain: number;
  controlFlag: boolean;
  linearReloadValue: number;
  linearCounter: number;
  linearReloadFlag: boolean;
  timer: number;
  step: number;
  phaseCycles: number;
}

/**
 * Pure TypeScript 2A03 APU synthesizer core covering the 3 channels used by FF1
 * (Pulse 1, Pulse 2, Triangle). Zero Web Audio or DOM dependencies so it runs
 * identically inside an AudioWorkletProcessor and in Vitest unit tests.
 */
export class ApuCore implements ApuSink {
  private readonly sampleRate: number;
  private readonly cyclesPerSample: number;
  private readonly cyclesPerQuarterFrame: number;
  private quarterFrameCycles: number;

  private readonly sq1: PulseChannelState;
  private readonly sq2: PulseChannelState;
  private readonly tri: TriangleChannelState;

  // Simple 1-pole DC blocker state so unipolar DAC output stays centered around 0.
  private dcPrevIn = 0;
  private dcPrevOut = 0;

  constructor(sampleRate: number = 44_100) {
    this.sampleRate = sampleRate;
    this.cyclesPerSample = NTSC_CPU_CLOCK / sampleRate;
    this.cyclesPerQuarterFrame = NTSC_CPU_CLOCK / QUARTER_FRAME_HZ;
    this.quarterFrameCycles = this.cyclesPerQuarterFrame;

    this.sq1 = createPulseState();
    this.sq2 = createPulseState();
    this.tri = createTriangleState();
  }

  writeRegister(addr: number, value: number): void {
    const reg = addr & 0xffff;
    const val = value & 0xff;

    switch (reg) {
      // Pulse 1 ($4000-$4003)
      case 0x4000:
        this.sq1.duty = (val >> 6) & 0x03;
        this.sq1.volume = val & 0x0f;
        break;
      case 0x4001:
        // Hardware sweep unused by FF1 (always disabled with $7F).
        break;
      case 0x4002:
        this.sq1.timer = (this.sq1.timer & 0x0700) | val;
        break;
      case 0x4003:
        this.sq1.timer = (this.sq1.timer & 0x00ff) | ((val & 0x07) << 8);
        this.sq1.step = 0;
        this.sq1.phaseCycles = 2 * (this.sq1.timer + 1);
        break;

      // Pulse 2 ($4004-$4007)
      case 0x4004:
        this.sq2.duty = (val >> 6) & 0x03;
        this.sq2.volume = val & 0x0f;
        break;
      case 0x4005:
        // Hardware sweep unused by FF1.
        break;
      case 0x4006:
        this.sq2.timer = (this.sq2.timer & 0x0700) | val;
        break;
      case 0x4007:
        this.sq2.timer = (this.sq2.timer & 0x00ff) | ((val & 0x07) << 8);
        this.sq2.step = 0;
        this.sq2.phaseCycles = 2 * (this.sq2.timer + 1);
        break;

      // Triangle ($4008, $400A, $400B)
      case 0x4008:
        this.tri.controlFlag = (val & 0x80) !== 0;
        this.tri.linearReloadValue = val & 0x7f;
        break;
      case 0x400a:
        this.tri.timer = (this.tri.timer & 0x0700) | val;
        break;
      case 0x400b:
        this.tri.timer = (this.tri.timer & 0x00ff) | ((val & 0x07) << 8);
        this.tri.linearReloadFlag = true;
        break;

      // APU status / channel enable ($4015)
      case 0x4015:
        this.sq1.enabled = (val & 0x01) !== 0;
        this.sq2.enabled = (val & 0x02) !== 0;
        this.tri.enabled = (val & 0x04) !== 0;
        if (!this.tri.enabled) {
          this.tri.linearCounter = 0;
        }
        break;
    }
  }

  writeRegisters(writes: readonly ApuRegisterWrite[]): void {
    for (let i = 0; i < writes.length; i++) {
      this.writeRegister(writes[i].addr, writes[i].value);
    }
  }

  setChannelMuted(channel: ChannelId, muted: boolean): void {
    switch (channel) {
      case 'sq1':
        this.sq1.muted = muted;
        break;
      case 'sq2':
        this.sq2.muted = muted;
        break;
      case 'tri':
        this.tri.muted = muted;
        break;
    }
  }

  setChannelGain(channel: ChannelId, gain: number): void {
    const clamped = Math.max(0, Math.min(1, gain));
    switch (channel) {
      case 'sq1':
        this.sq1.gain = clamped;
        this.sq1.muted = clamped === 0;
        break;
      case 'sq2':
        this.sq2.gain = clamped;
        this.sq2.muted = clamped === 0;
        break;
      case 'tri':
        this.tri.gain = clamped;
        this.tri.muted = clamped === 0;
        break;
    }
  }

  getChannelGain(channel: ChannelId): number {
    switch (channel) {
      case 'sq1':
        return this.sq1.muted ? 0 : this.sq1.gain;
      case 'sq2':
        return this.sq2.muted ? 0 : this.sq2.gain;
      case 'tri':
        return this.tri.muted ? 0 : this.tri.gain;
    }
  }

  isChannelMuted(channel: ChannelId): boolean {
    switch (channel) {
      case 'sq1':
        return this.sq1.muted || this.sq1.gain === 0;
      case 'sq2':
        return this.sq2.muted || this.sq2.gain === 0;
      case 'tri':
        return this.tri.muted || this.tri.gain === 0;
    }
  }

  silenceAll(): void {
    this.sq1.volume = 0;
    this.sq2.volume = 0;
    this.tri.controlFlag = true;
    this.tri.linearReloadValue = 0;
    this.tri.linearCounter = 0;
  }

  reset(): void {
    const sq1State = { muted: this.sq1.muted, gain: this.sq1.gain };
    const sq2State = { muted: this.sq2.muted, gain: this.sq2.gain };
    const triState = { muted: this.tri.muted, gain: this.tri.gain };

    Object.assign(this.sq1, createPulseState(), sq1State);
    Object.assign(this.sq2, createPulseState(), sq2State);
    Object.assign(this.tri, createTriangleState(), triState);

    this.quarterFrameCycles = this.cyclesPerQuarterFrame;
    this.dcPrevIn = 0;
    this.dcPrevOut = 0;
  }

  getSampleRate(): number {
    return this.sampleRate;
  }

  /**
   * Renders `output.length` mono PCM samples into `output` in range [-1, 1].
   */
  render(output: Float32Array): void {
    const dt = this.cyclesPerSample;

    for (let i = 0; i < output.length; i++) {
      this.quarterFrameCycles -= dt;
      while (this.quarterFrameCycles <= 0) {
        this.clockQuarterFrame();
        this.quarterFrameCycles += this.cyclesPerQuarterFrame;
      }

      const p1 = stepPulse(this.sq1, dt);
      const p2 = stepPulse(this.sq2, dt);
      const tr = stepTriangle(this.tri, dt);

      // Standard NES 2A03 non-linear DAC mixer approximation.
      const pulseSum = p1 + p2;
      const pulseOut = pulseSum === 0 ? 0 : 95.88 / (8128 / pulseSum + 100);
      const tndOut = tr === 0 ? 0 : 159.79 / (1 / (tr / 8227) + 100);
      const mixed = pulseOut + tndOut;

      // Remove DC offset from unipolar 2A03 output (cutoff ~15 Hz at 48 kHz).
      const ac = mixed - this.dcPrevIn + 0.998 * this.dcPrevOut;
      this.dcPrevIn = mixed;
      this.dcPrevOut = ac;

      output[i] = ac;
    }
  }

  private clockQuarterFrame(): void {
    if (this.tri.linearReloadFlag) {
      this.tri.linearCounter = this.tri.linearReloadValue;
    } else if (this.tri.linearCounter > 0) {
      this.tri.linearCounter--;
    }

    if (!this.tri.controlFlag) {
      this.tri.linearReloadFlag = false;
    }
  }
}

function createPulseState(): PulseChannelState {
  return {
    enabled: false,
    muted: false,
    gain: 1,
    duty: 0,
    volume: 0,
    timer: 0,
    step: 0,
    phaseCycles: 0,
  };
}

function createTriangleState(): TriangleChannelState {
  return {
    enabled: false,
    muted: false,
    gain: 1,
    controlFlag: false,
    linearReloadValue: 0,
    linearCounter: 0,
    linearReloadFlag: false,
    timer: 0,
    // Start at index 15 (DAC level 0) so enabling $4015 before the first note doesn't pop.
    step: 15,
    phaseCycles: 0,
  };
}

/**
 * Advances a pulse channel by `dt` CPU cycles and returns its boxcar-averaged
 * DAC level (0..15) scaled by channel gain to suppress sample-rate aliasing.
 */
function stepPulse(ch: PulseChannelState, dt: number): number {
  // Real 2A03 silences pulse channels when timer < 8.
  if (!ch.enabled || ch.muted || ch.gain <= 0 || ch.volume === 0 || ch.timer < 8) {
    return 0;
  }

  const period = 2 * (ch.timer + 1);
  const seq = PULSE_DUTY_TABLE[ch.duty];
  let phase = ch.phaseCycles > 0 ? ch.phaseCycles : period;
  let step = ch.step;
  let remaining = dt;
  let weightedSum = 0;

  while (remaining > 0) {
    if (phase > remaining) {
      weightedSum += seq[step] * remaining;
      phase -= remaining;
      remaining = 0;
    } else {
      weightedSum += seq[step] * phase;
      remaining -= phase;
      step = (step + 1) & 7;
      phase = period;
    }
  }

  ch.phaseCycles = phase;
  ch.step = step;

  return (weightedSum / dt) * ch.volume * ch.gain;
}

/**
 * Advances the triangle channel by `dt` CPU cycles and returns its boxcar-averaged
 * DAC level (0..15) scaled by channel gain. Halting the triangle freezes its sequencer
 * (matching hardware), while disabling forces output to 0.
 */
function stepTriangle(ch: TriangleChannelState, dt: number): number {
  if (!ch.enabled || ch.muted || ch.gain <= 0) {
    return 0;
  }

  // When linear counter is 0 or timer < 2 (ultrasonic), the triangle sequencer halts.
  if (ch.linearCounter === 0 || ch.timer < 2) {
    return TRIANGLE_TABLE[ch.step] * ch.gain;
  }

  const period = ch.timer + 1;
  let phase = ch.phaseCycles > 0 ? ch.phaseCycles : period;
  let step = ch.step;
  let remaining = dt;
  let weightedSum = 0;

  while (remaining > 0) {
    if (phase > remaining) {
      weightedSum += TRIANGLE_TABLE[step] * remaining;
      phase -= remaining;
      remaining = 0;
    } else {
      weightedSum += TRIANGLE_TABLE[step] * phase;
      remaining -= phase;
      step = (step + 1) & 31;
      phase = period;
    }
  }

  ch.phaseCycles = phase;
  ch.step = step;

  return (weightedSum / dt) * ch.gain;
}
