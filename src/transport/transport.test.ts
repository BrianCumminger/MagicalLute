import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ff1MusicEngine, NTSC_FRAME_RATE } from '../engine/index.ts';
import { loadHexTracks } from '../memory/index.ts';
import type { ApuRegisterWrite, ApuSink, ChannelId } from '../types/index.ts';
import { PlaybackTransport } from './index.ts';

class MockApuSink implements ApuSink {
  readonly writes: ApuRegisterWrite[] = [];
  readonly muted: Record<ChannelId, boolean> = { sq1: false, sq2: false, tri: false };
  silenceCount = 0;

  writeRegister(addr: number, value: number): void {
    this.writes.push({ addr, value });
  }

  writeRegisters(writes: readonly ApuRegisterWrite[]): void {
    this.writes.push(...writes);
  }

  setChannelMuted(channel: ChannelId, muted: boolean): void {
    this.muted[channel] = muted;
  }

  silenceAll(): void {
    this.silenceCount++;
  }
}

describe('PlaybackTransport', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('scales engine frame rate with speed multiplier without changing note frequency writes', async () => {
    vi.useFakeTimers();
    let fakeNow = 0;

    const apu = new MockApuSink();
    const engine = new Ff1MusicEngine();
    const transport = new PlaybackTransport({
      engine,
      apu,
      now: () => fakeNow,
    });

    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 E0 F8 08 02 D0 00 80', // infinite C4 loop
      sq2Hex: '',
      triHex: '',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });

    transport.load(loaded.memory, loaded.pointers, loaded.active);
    transport.setSpeed(0.5);
    expect(transport.getState().effectiveHz).toBeCloseTo(NTSC_FRAME_RATE * 0.5, 3);

    await transport.play();
    expect(transport.getState().frame).toBe(0);

    // Advance 1 second of real time at 0.5x speed -> ~30 frames instead of ~60
    for (let t = 0; t < 125; t++) {
      fakeNow += 8;
      vi.advanceTimersByTime(8);
    }

    const frameAfter1Sec = transport.getState().frame;
    expect(frameAfter1Sec).toBeGreaterThanOrEqual(29);
    expect(frameAfter1Sec).toBeLessThanOrEqual(31);

    // Verify 2A03 frequency timer written for C4 is still exact ($01AB) — pitch unchanged!
    expect(apu.writes).toContainEqual({ addr: 0x4002, value: 0xab });
    expect(apu.writes).toContainEqual({ addr: 0x4003, value: 0x01 });

    transport.dispose();
  });

  it('supports seeking, muting, pause, and stop', async () => {
    const apu = new MockApuSink();
    const engine = new Ff1MusicEngine();
    const transport = new PlaybackTransport({ engine, apu });

    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 E7 F8 08 08 28 48 FF',
      sq2Hex: '',
      triHex: '',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });

    transport.load(loaded.memory, loaded.pointers, loaded.active);
    transport.setChannelMuted('sq2', true);
    expect(apu.muted.sq2).toBe(true);

    transport.seekToFrame(7);
    expect(transport.getState().frame).toBe(7);

    // Pressing Play after seeking from initial stopped state must start at frame 7, not reset to 0.
    await transport.play();
    expect(transport.getState().frame).toBe(7);

    transport.stop();
    expect(transport.getState().frame).toBe(0);
    expect(transport.getState().status).toBe('stopped');

    transport.dispose();
  });

  it('waits for audio readiness before stepping frame 0 and cancels cleanly if stopped mid-startup', async () => {
    const apu = new MockApuSink();
    const engine = new Ff1MusicEngine();
    let resolveAudio!: () => void;
    const ensureAudioStarted = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAudio = resolve;
        }),
    );

    const transport = new PlaybackTransport({ engine, apu, ensureAudioStarted });
    const loaded = loadHexTracks({
      sq1Hex: 'FE D9 E0 F8 08 02 D0 00 80',
      sq2Hex: '',
      triHex: '',
      sq1BaseHex: '8000',
      sq2BaseHex: '9000',
      triBaseHex: 'A000',
    });
    transport.load(loaded.memory, loaded.pointers, loaded.active);

    // Trigger play (and a duplicate play click while audio is warming up)
    const p1 = transport.play();
    const p2 = transport.play();
    expect(ensureAudioStarted).toHaveBeenCalledTimes(1);
    expect(apu.writes).toHaveLength(0);
    expect(transport.getState().status).toBe('stopped');

    // Stopping while audio is still initializing cancels pending playback
    transport.stop();
    resolveAudio();
    await Promise.all([p1, p2]);
    expect(transport.getState().status).toBe('stopped');
    expect(apu.writes).toHaveLength(0);

    // Next play waits until audio resolves, then immediately emits frame 0
    const p3 = transport.play();
    expect(apu.writes).toHaveLength(0);
    resolveAudio();
    await p3;
    expect(transport.getState().status).toBe('playing');
    expect(apu.writes.length).toBeGreaterThan(0);

    transport.dispose();
  });
});
