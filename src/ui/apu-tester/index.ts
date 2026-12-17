import { ApuSynth } from '../../apu/index.ts';
import type { ApuRegisterWrite, ChannelId } from '../../types/index.ts';
import { mountTemplate } from '../template.ts';
import templateHtml from './apu-tester.html?raw';

interface ChannelToneSpec {
  readonly id: ChannelId;
  readonly label: string;
  readonly noteName: string;
  readonly timer: number;
  readonly writes: readonly ApuRegisterWrite[];
}

// FF1 note frequency timers from bank_0D.asm lut_NoteFreqs:
//   Square 1 (25% duty):   C4 = $01AB (~261.4 Hz)
//   Square 2 (12.5% duty): E4 = $0153 (~329.0 Hz)
//   Triangle (32-step):    G3 = $011D (~195.6 Hz, 1 octave below pulse)
const CHANNEL_TONES: readonly ChannelToneSpec[] = [
  {
    id: 'sq1',
    label: 'Square 1 (25% duty)',
    noteName: 'C4 (~261.4 Hz)',
    timer: 0x01ab,
    writes: [
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4000, value: 0x70 | 0x0c },
      { addr: 0x4001, value: 0x7f },
      { addr: 0x4002, value: 0xab },
      { addr: 0x4003, value: 0x01 },
    ],
  },
  {
    id: 'sq2',
    label: 'Square 2 (12.5% duty)',
    noteName: 'E4 (~329.0 Hz)',
    timer: 0x0153,
    writes: [
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4004, value: 0x30 | 0x0c },
      { addr: 0x4005, value: 0x7f },
      { addr: 0x4006, value: 0x53 },
      { addr: 0x4007, value: 0x01 },
    ],
  },
  {
    id: 'tri',
    label: 'Triangle (32-step)',
    noteName: 'G3 (~195.6 Hz)',
    timer: 0x011d,
    writes: [
      { addr: 0x4015, value: 0x07 },
      { addr: 0x4008, value: 0x8f },
      { addr: 0x400a, value: 0x1d },
      { addr: 0x400b, value: 0x01 },
    ],
  },
];

const TONE_DURATION_MS = 1000;

export function mountApuTester(container: HTMLElement, apu: ApuSynth): () => void {
  const activeTimers: number[] = [];

  mountTemplate(container, templateHtml);

  const playSeqBtn = container.querySelector<HTMLButtonElement>('[data-action="play-seq"]')!;
  const playChordBtn = container.querySelector<HTMLButtonElement>('[data-action="play-chord"]')!;
  const stopBtn = container.querySelector<HTMLButtonElement>('[data-action="stop"]')!;
  const filterCheckbox = container.querySelector<HTMLInputElement>('[data-filter-enabled]')!;
  const lpSlider = container.querySelector<HTMLInputElement>('[data-lp-slider]')!;
  const lpValue = container.querySelector<HTMLElement>('[data-lp-value]')!;
  const statusEl = container.querySelector<HTMLElement>('[data-status]')!;

  const initialFilter = apu.getFilterOptions();
  filterCheckbox.checked = initialFilter.enabled;
  lpSlider.value = String(initialFilter.lowpassHz);
  lpValue.textContent = `${initialFilter.lowpassHz} Hz`;

  function clearScheduled(): void {
    while (activeTimers.length > 0) {
      window.clearTimeout(activeTimers.pop());
    }
  }

  function highlightChannels(activeIds: readonly ChannelId[]): void {
    const activeSet = new Set(activeIds);
    for (const ch of CHANNEL_TONES) {
      const card = container.querySelector<HTMLElement>(`[data-channel-card="${ch.id}"]`);
      card?.classList.toggle('is-active', activeSet.has(ch.id));
    }
  }

  function stopPlayback(statusText = 'Stopped.'): void {
    clearScheduled();
    apu.silenceAll();
    highlightChannels([]);
    statusEl.textContent = statusText;
  }

  function schedule(delayMs: number, fn: () => void): void {
    const id = window.setTimeout(fn, delayMs);
    activeTimers.push(id);
  }

  async function runSequentialTest(): Promise<void> {
    clearScheduled();
    try {
      await apu.ensureStarted();
    } catch (err) {
      statusEl.textContent = `Audio error: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }

    CHANNEL_TONES.forEach((tone, index) => {
      schedule(index * TONE_DURATION_MS, () => {
        apu.silenceAll();
        apu.writeRegisters(tone.writes);
        highlightChannels([tone.id]);
        statusEl.textContent = `Playing ${tone.label} — ${tone.noteName} (timer $${tone.timer
          .toString(16)
          .toUpperCase()
          .padStart(4, '0')})`;
      });
    });

    schedule(CHANNEL_TONES.length * TONE_DURATION_MS, () => {
      stopPlayback('Done — all 3 channels played for 1 second each.');
    });
  }

  async function runChordTest(): Promise<void> {
    clearScheduled();
    try {
      await apu.ensureStarted();
    } catch (err) {
      statusEl.textContent = `Audio error: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }

    apu.silenceAll();
    const allWrites = CHANNEL_TONES.flatMap((t) => t.writes);
    apu.writeRegisters(allWrites);
    highlightChannels(['sq1', 'sq2', 'tri']);
    statusEl.textContent = 'Playing all 3 channels together (C4 + E4 + G3) for 1 second...';

    schedule(TONE_DURATION_MS, () => {
      stopPlayback('Done — 3-channel chord finished.');
    });
  }

  playSeqBtn.addEventListener('click', () => {
    void runSequentialTest();
  });

  playChordBtn.addEventListener('click', () => {
    void runChordTest();
  });

  stopBtn.addEventListener('click', () => {
    stopPlayback();
  });

  container.querySelectorAll<HTMLInputElement>('[data-mute]').forEach((checkbox) => {
    checkbox.addEventListener('change', () => {
      const ch = checkbox.dataset.mute as ChannelId;
      apu.setChannelMuted(ch, checkbox.checked);
    });
  });

  filterCheckbox.addEventListener('change', () => {
    apu.setFilterOptions({ enabled: filterCheckbox.checked });
  });

  lpSlider.addEventListener('input', () => {
    const hz = Number(lpSlider.value);
    lpValue.textContent = `${hz} Hz`;
    apu.setFilterOptions({ lowpassHz: hz });
  });

  return () => {
    clearScheduled();
    apu.silenceAll();
  };
}
