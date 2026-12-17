import type { ApuSynth } from '../../apu/index.ts';
import { NTSC_FRAME_RATE } from '../../engine/index.ts';
import type { PlaybackTransport, TransportState } from '../../transport/index.ts';
import { mountTemplate } from '../template.ts';
import templateHtml from './transport-bar.html?raw';

export interface TransportBarOptions {
  readonly transport: PlaybackTransport;
  readonly apu: ApuSynth;
  /** Optional hook called when Play is clicked (e.g. to load/parse latest hex before playing). */
  readonly onRequestPlay?: () => boolean;
}

export function mountTransportBar(
  container: HTMLElement,
  options: TransportBarOptions,
): () => void {
  const { transport, apu, onRequestPlay } = options;

  mountTemplate(container, templateHtml);

  const playBtn = container.querySelector<HTMLButtonElement>('[data-action="play"]')!;
  const pauseBtn = container.querySelector<HTMLButtonElement>('[data-action="pause"]')!;
  const stopBtn = container.querySelector<HTMLButtonElement>('[data-action="stop"]')!;
  const statusBadge = container.querySelector<HTMLElement>('[data-status-badge]')!;
  const frameReadout = container.querySelector<HTMLElement>('[data-frame-readout]')!;
  const timeReadout = container.querySelector<HTMLElement>('[data-time-readout]')!;

  const speedSlider = container.querySelector<HTMLInputElement>('[data-speed-slider]')!;
  const speedLabel = container.querySelector<HTMLElement>('[data-speed-label]')!;
  const hzLabel = container.querySelector<HTMLElement>('[data-hz-label]')!;
  const presetBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-speed-preset]'),
  );

  const seekInput = container.querySelector<HTMLInputElement>('[data-seek-input]')!;
  const seekBtn = container.querySelector<HTMLButtonElement>('[data-action="seek"]')!;
  const seekDeltaBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-seek-delta]'),
  );

  const filterCheckbox = container.querySelector<HTMLInputElement>('[data-filter-enabled]')!;
  const lpSlider = container.querySelector<HTMLInputElement>('[data-lp-slider]')!;
  const lpLabel = container.querySelector<HTMLElement>('[data-lp-label]')!;

  const initialFilter = apu.getFilterOptions();
  filterCheckbox.checked = initialFilter.enabled;
  lpSlider.value = String(initialFilter.lowpassHz);
  lpLabel.textContent = `${initialFilter.lowpassHz} Hz`;

  function renderState(state: TransportState): void {
    statusBadge.textContent = state.status.toUpperCase();
    statusBadge.dataset.state = state.status;
    frameReadout.textContent = String(state.frame);
    timeReadout.textContent = `${(state.frame / NTSC_FRAME_RATE).toFixed(2)}s`;

    playBtn.disabled = state.status === 'playing';
    pauseBtn.disabled = state.status !== 'playing';
    stopBtn.disabled = state.status === 'idle';

    speedSlider.value = String(state.speed);
    speedLabel.textContent = `${state.speed.toFixed(2)}\u00d7`;
    hzLabel.textContent = `(${state.effectiveHz.toFixed(2)} Hz engine / 1.79 MHz APU)`;

    for (const btn of presetBtns) {
      const preset = Number(btn.dataset.speedPreset);
      btn.classList.toggle('is-selected', Math.abs(preset - state.speed) < 0.001);
    }

    if (document.activeElement !== seekInput) {
      seekInput.value = String(state.frame);
    }
  }

  playBtn.addEventListener('click', () => {
    if (onRequestPlay && !onRequestPlay()) {
      return;
    }
    void transport.play();
  });

  pauseBtn.addEventListener('click', () => {
    transport.pause();
  });

  stopBtn.addEventListener('click', () => {
    transport.stop();
  });

  speedSlider.addEventListener('input', () => {
    transport.setSpeed(Number(speedSlider.value));
  });

  for (const btn of presetBtns) {
    btn.addEventListener('click', () => {
      transport.setSpeed(Number(btn.dataset.speedPreset));
    });
  }

  seekBtn.addEventListener('click', () => {
    const target = Number.parseInt(seekInput.value, 10);
    if (Number.isFinite(target)) {
      transport.seekToFrame(Math.max(0, target));
    }
  });

  for (const btn of seekDeltaBtns) {
    btn.addEventListener('click', () => {
      const delta = Number(btn.dataset.seekDelta);
      const next = Math.max(0, transport.getState().frame + delta);
      transport.seekToFrame(next);
    });
  }

  filterCheckbox.addEventListener('change', () => {
    apu.setFilterOptions({ enabled: filterCheckbox.checked });
  });

  lpSlider.addEventListener('input', () => {
    const hz = Number(lpSlider.value);
    lpLabel.textContent = `${hz} Hz`;
    apu.setFilterOptions({ lowpassHz: hz });
  });

  const unsubscribe = transport.subscribe(renderState);

  return () => {
    unsubscribe();
  };
}
