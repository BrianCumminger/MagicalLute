import { describe, expect, it } from 'vitest';
import { ApuCore, NTSC_CPU_CLOCK } from './apu-core.ts';

function measureRms(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / samples.length);
}

function estimateFrequencyHz(samples: Float32Array, sampleRate: number): number {
  // Skip the first 20% so the DC blocker settles, then measure exact period
  // between the first and last upward zero-crossing (avoids window truncation error).
  const start = Math.floor(samples.length * 0.2);
  let first = -1;
  let last = -1;
  let crossings = 0;

  for (let i = start + 1; i < samples.length; i++) {
    if (samples[i - 1] <= 0 && samples[i] > 0) {
      if (first === -1) first = i;
      last = i;
      crossings++;
    }
  }

  if (crossings < 2) return 0;
  return ((crossings - 1) * sampleRate) / (last - first);
}

describe('ApuCore (2A03 3-channel synth)', () => {
  const sampleRate = 48_000;

  it('outputs silence when channels are disabled or volumes are zero', () => {
    const apu = new ApuCore(sampleRate);
    const buf = new Float32Array(2048);
    apu.render(buf);
    expect(measureRms(buf)).toBe(0);
  });

  it('generates Pulse 1 at the accurate 2A03 timer frequency (FF1 C4 = $01AB)', () => {
    const apu = new ApuCore(sampleRate);
    const timer = 0x01ab; // FF1 Octave 1 C -> ~261.36 Hz
    const expectedHz = NTSC_CPU_CLOCK / (16 * (timer + 1));

    apu.writeRegisters([
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4000, value: 0x70 | 0x0c }, // 25% duty, vol 12
      { addr: 0x4001, value: 0x7f },
      { addr: 0x4002, value: timer & 0xff },
      { addr: 0x4003, value: (timer >> 8) & 0x07 },
    ]);

    const buf = new Float32Array(sampleRate / 2); // 0.5s
    apu.render(buf);

    expect(measureRms(buf)).toBeGreaterThan(0.01);
    expect(estimateFrequencyHz(buf, sampleRate)).toBeCloseTo(expectedHz, 0);
  });

  it('generates Pulse 2 at the accurate 2A03 timer frequency (FF1 E4 = $0153)', () => {
    const apu = new ApuCore(sampleRate);
    const timer = 0x0153; // FF1 Octave 1 E -> ~328.99 Hz
    const expectedHz = NTSC_CPU_CLOCK / (16 * (timer + 1));

    apu.writeRegisters([
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4004, value: 0x30 | 0x0c }, // 12.5% duty, vol 12
      { addr: 0x4005, value: 0x7f },
      { addr: 0x4006, value: timer & 0xff },
      { addr: 0x4007, value: (timer >> 8) & 0x07 },
    ]);

    const buf = new Float32Array(sampleRate / 2);
    apu.render(buf);

    expect(measureRms(buf)).toBeGreaterThan(0.01);
    expect(estimateFrequencyHz(buf, sampleRate)).toBeCloseTo(expectedHz, 0);
  });

  it('generates Triangle one octave below pulse and silences on $4008 = $80 rest', () => {
    const apu = new ApuCore(sampleRate);
    const timer = 0x011d; // FF1 Octave 1 G -> ~195.56 Hz on Triangle
    const expectedHz = NTSC_CPU_CLOCK / (32 * (timer + 1));

    apu.writeRegisters([
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4008, value: 0x8f }, // control=1, reload=15
      { addr: 0x400a, value: timer & 0xff },
      { addr: 0x400b, value: (timer >> 8) & 0x07 },
    ]);

    const activeBuf = new Float32Array(sampleRate / 2);
    apu.render(activeBuf);
    expect(measureRms(activeBuf)).toBeGreaterThan(0.01);
    expect(estimateFrequencyHz(activeBuf, sampleRate)).toBeCloseTo(expectedHz, 0);

    // FF1 silences triangle on rests by writing $80 to $4008 without writing $400B.
    apu.writeRegister(0x4008, 0x80);
    // Let one quarter-frame (~200 samples) + DC blocker settle.
    apu.render(new Float32Array(sampleRate / 4));
    const silentBuf = new Float32Array(2048);
    apu.render(silentBuf);
    expect(measureRms(silentBuf)).toBeLessThan(0.0005);
  });

  it('supports independent per-channel muting', () => {
    const apu = new ApuCore(sampleRate);
    apu.writeRegisters([
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4000, value: 0x7f },
      { addr: 0x4002, value: 0xab },
      { addr: 0x4003, value: 0x01 },
    ]);

    apu.setChannelMuted('sq1', true);
    const mutedBuf = new Float32Array(4096);
    apu.render(mutedBuf);
    expect(measureRms(mutedBuf)).toBe(0);

    apu.setChannelMuted('sq1', false);
    const unmutedBuf = new Float32Array(4096);
    apu.render(unmutedBuf);
    expect(measureRms(unmutedBuf)).toBeGreaterThan(0.01);
  });

  it('supports dimmed per-channel gain for enabled/dimmed/disabled mix modes', () => {
    const apu = new ApuCore(sampleRate);
    apu.writeRegisters([
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4008, value: 0x8f },
      { addr: 0x400a, value: 0x1d },
      { addr: 0x400b, value: 0x01 },
    ]);

    apu.setChannelGain('tri', 1.0);
    const fullBuf = new Float32Array(8192);
    apu.render(fullBuf);
    const fullRms = measureRms(fullBuf);

    apu.setChannelGain('tri', 0.25);
    const dimBuf = new Float32Array(8192);
    apu.render(dimBuf);
    const dimRms = measureRms(dimBuf);

    expect(dimRms).toBeGreaterThan(0.001);
    expect(dimRms).toBeLessThan(fullRms * 0.5);

    apu.setChannelGain('tri', 0);
    const offBuf = new Float32Array(8192);
    apu.render(offBuf);
    // Let DC blocker settle, then verify silent
    const silentBuf = new Float32Array(2048);
    apu.render(silentBuf);
    expect(measureRms(silentBuf)).toBeLessThan(0.0005);
  });
});
