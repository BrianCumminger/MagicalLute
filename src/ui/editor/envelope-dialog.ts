import type { NoteAuditioner, SongStore } from '../../editor/index.ts';
import { LUT_ENV_PATTERNS, LUT_ENV_SPEEDS } from '../../engine/index.ts';
import type { EnvelopeEventKind, SquareChannelId } from '../../model/index.ts';
import {
  ENV_PATTERN_LABELS,
  ENV_SPEED_LABELS,
  getEnvelopeAtFrame,
  sampleEnvelopeVolume,
} from './envelope-preview.ts';
import { validateEnvelopeFramePlacement } from './event-validation.ts';

export interface OpenEnvelopeDialogOptions {
  readonly channel: SquareChannelId;
  readonly frame: number;
  /** When editing an existing chip, pass its frame & kind so Delete is enabled. */
  readonly existing?: {
    readonly frame: number;
    readonly kind: EnvelopeEventKind;
    readonly value: number;
  } | null;
}

export interface EnvelopeDialogController {
  open(options: OpenEnvelopeDialogOptions): void;
  isOpen(): boolean;
  dispose(): void;
}

const PREVIEW_FRAMES = 64;

/**
 * Self-contained controller for the Sq1 / Sq2 Envelope Event Editor modal:
 * - 16 visual FF1 envelope pattern cards ($E0-$EF)
 * - Live 64-frame time-domain envelope curve preview canvas
 * - Envelope speed slider updating both the visual curve and live 2A03 sound preview
 * - Supports inserting (pattern + speed) or editing/deleting an existing chip
 */
export function createEnvelopeDialogController(
  dialog: HTMLDialogElement,
  store: SongStore,
  auditioner: NoteAuditioner,
  onStopPlaybackForPreview: () => void,
): EnvelopeDialogController {
  const form = dialog.querySelector<HTMLFormElement>('[data-env-form]')!;
  const titleEl = dialog.querySelector<HTMLElement>('[data-env-dialog-title]')!;
  const frameInput = dialog.querySelector<HTMLInputElement>('[data-env-frame]')!;
  const applyPatternCheck = dialog.querySelector<HTMLInputElement>('[data-env-apply-pattern]')!;
  const applySpeedCheck = dialog.querySelector<HTMLInputElement>('[data-env-apply-speed]')!;
  const patternGrid = dialog.querySelector<HTMLElement>('[data-env-pattern-grid]')!;
  const previewCanvas = dialog.querySelector<HTMLCanvasElement>('[data-env-preview-canvas]')!;
  const previewLabel = dialog.querySelector<HTMLElement>('[data-env-preview-label]')!;
  const speedSlider = dialog.querySelector<HTMLInputElement>('[data-env-speed-slider]')!;
  const speedReadout = dialog.querySelector<HTMLElement>('[data-env-speed-readout]')!;
  const auditionBtn = dialog.querySelector<HTMLButtonElement>('[data-env-audition]')!;
  const warningEl = dialog.querySelector<HTMLElement>('[data-env-warning]')!;
  const deleteBtn = dialog.querySelector<HTMLButtonElement>('[data-env-delete]')!;
  const cancelBtn = dialog.querySelector<HTMLButtonElement>('[data-env-cancel]')!;

  let activeChannel: SquareChannelId = 'sq1';
  let selectedPattern = 0;
  let selectedSpeed = 8; // FF1 index 0 (fastest) .. 15 (slowest/hold)
  let existingEdit: OpenEnvelopeDialogOptions['existing'] = null;
  let sliderPreviewTimer: number | null = null;

  function validateCurrentFrame(): void {
    frameInput.classList.remove('is-invalid');
    warningEl.hidden = true;

    const raw = frameInput.value.trim();
    if (!/^\d+$/.test(raw)) {
      frameInput.classList.add('is-invalid');
      warningEl.textContent = 'Frame must be a non-negative integer.';
      warningEl.hidden = false;
      return;
    }
    const frame = Number.parseInt(raw, 10);

    if (!applyPatternCheck.checked && !applySpeedCheck.checked) {
      return;
    }

    const err = validateEnvelopeFramePlacement(
      store.getSnapshot().song,
      activeChannel,
      frame,
      existingEdit ? existingEdit.frame : null,
    );
    if (err) {
      frameInput.classList.add('is-invalid');
      warningEl.textContent = `Warning: ${err}`;
      warningEl.hidden = false;
    }
  }

  // Build the 16 clickable visual envelope pattern cards ($E0-$EF) once.
  const patternCards: HTMLButtonElement[] = [];
  for (let p = 0; p < 16; p++) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'btn btn-env-card';
    card.dataset.patternIdx = String(p);
    card.title = ENV_PATTERN_LABELS[p];

    const miniCanvas = document.createElement('canvas');
    miniCanvas.width = 64;
    miniCanvas.height = 24;
    miniCanvas.className = 'env-mini-canvas';
    drawMiniPattern(miniCanvas, p);

    const caption = document.createElement('span');
    caption.className = 'env-card-label';
    caption.textContent = `E${p.toString(16).toUpperCase()}`;

    card.append(miniCanvas, caption);
    card.addEventListener('click', () => {
      selectedPattern = p;
      applyPatternCheck.checked = true;
      syncSelectionUi();
      validateCurrentFrame();
      triggerAudioPreview();
    });

    patternCards.push(card);
    patternGrid.appendChild(card);
  }

  function triggerAudioPreview(): void {
    onStopPlaybackForPreview();
    void auditioner.playEnvelopePreview(activeChannel, selectedPattern, selectedSpeed, 60, PREVIEW_FRAMES);
  }

  function syncSelectionUi(): void {
    for (let p = 0; p < patternCards.length; p++) {
      patternCards[p].classList.toggle('is-active', p === selectedPattern);
    }

    // Slider goes 0 (slowest = FF1 index 15) .. 15 (fastest = FF1 index 0) so right = faster.
    speedSlider.value = String(15 - selectedSpeed);
    speedReadout.textContent = ENV_SPEED_LABELS[selectedSpeed];
    previewLabel.textContent = `${activeChannel.toUpperCase()} — ${ENV_PATTERN_LABELS[selectedPattern]} @ ${ENV_SPEED_LABELS[selectedSpeed]}`;

    drawLargeEnvelopePreview(previewCanvas, activeChannel, selectedPattern, selectedSpeed);
  }

  frameInput.addEventListener('input', validateCurrentFrame);
  frameInput.addEventListener('change', validateCurrentFrame);
  applyPatternCheck.addEventListener('change', validateCurrentFrame);
  applySpeedCheck.addEventListener('change', validateCurrentFrame);

  speedSlider.addEventListener('input', () => {
    selectedSpeed = 15 - Number(speedSlider.value);
    applySpeedCheck.checked = true;
    syncSelectionUi();
    validateCurrentFrame();

    if (sliderPreviewTimer !== null) {
      window.clearTimeout(sliderPreviewTimer);
    }
    sliderPreviewTimer = window.setTimeout(() => {
      sliderPreviewTimer = null;
      triggerAudioPreview();
    }, 85);
  });

  auditionBtn.addEventListener('click', () => {
    triggerAudioPreview();
  });

  cancelBtn.addEventListener('click', () => {
    auditioner.stop();
    dialog.close();
  });

  dialog.addEventListener('close', () => {
    if (sliderPreviewTimer !== null) {
      window.clearTimeout(sliderPreviewTimer);
      sliderPreviewTimer = null;
    }
    auditioner.stop();
  });

  deleteBtn.addEventListener('click', () => {
    if (!existingEdit || existingEdit.frame === 0) return;
    store.removeEnvelopeEvent(activeChannel, existingEdit.frame, existingEdit.kind);
    dialog.close();
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const frame = Math.max(0, Number.parseInt(frameInput.value, 10) || 0);

    // Group remove + set(s) into a single atomic Undo step so Undo moves the event back cleanly.
    store.batch(() => {
      if (existingEdit && existingEdit.frame > 0 && existingEdit.frame !== frame) {
        store.removeEnvelopeEvent(activeChannel, existingEdit.frame, existingEdit.kind);
      }
      if (applyPatternCheck.checked) {
        store.setEnvelopeEvent(activeChannel, frame, 'pattern', selectedPattern);
      }
      if (applySpeedCheck.checked) {
        store.setEnvelopeEvent(activeChannel, frame, 'speed', selectedSpeed);
      }
    });

    dialog.close();
  });

  return {
    open(options: OpenEnvelopeDialogOptions): void {
      activeChannel = options.channel;
      existingEdit = options.existing ?? null;

      const song = store.getSnapshot().song;
      const currentAtFrame = getEnvelopeAtFrame(
        song.tracks[activeChannel].envelopeEvents,
        options.frame,
      );

      selectedPattern =
        existingEdit?.kind === 'pattern' ? existingEdit.value : currentAtFrame.pattern;
      selectedSpeed =
        existingEdit?.kind === 'speed' ? existingEdit.value : currentAtFrame.speed;

      frameInput.value = String(options.frame);
      frameInput.disabled = existingEdit !== null && existingEdit.frame === 0;

      if (existingEdit) {
        titleEl.textContent = `Edit ${activeChannel.toUpperCase()} Envelope ${
          existingEdit.kind === 'pattern' ? 'Pattern' : 'Speed'
        }`;
        applyPatternCheck.checked = existingEdit.kind === 'pattern';
        applySpeedCheck.checked = existingEdit.kind === 'speed';
        deleteBtn.hidden = existingEdit.frame === 0;
      } else {
        titleEl.textContent = `Insert ${activeChannel.toUpperCase()} Envelope Event`;
        applyPatternCheck.checked = true;
        applySpeedCheck.checked = true;
        deleteBtn.hidden = true;
      }

      syncSelectionUi();
      validateCurrentFrame();
      dialog.showModal();
    },

    isOpen(): boolean {
      return dialog.open;
    },

    dispose(): void {
      if (sliderPreviewTimer !== null) {
        window.clearTimeout(sliderPreviewTimer);
        sliderPreviewTimer = null;
      }
    },
  };
}

function drawMiniPattern(canvas: HTMLCanvasElement, patternIndex: number): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const table = LUT_ENV_PATTERNS[patternIndex];

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0f1219';
  ctx.fillRect(0, 0, w, h);

  const barW = w / 32;
  ctx.fillStyle = '#6da6ff';
  for (let i = 0; i < 32; i++) {
    const vol = table[i] & 0x0f;
    const barH = Math.max(1, (vol / 15) * (h - 4));
    ctx.fillRect(i * barW, h - 2 - barH, Math.max(1, barW - 0.3), barH);
  }
}

function drawLargeEnvelopePreview(
  canvas: HTMLCanvasElement,
  channel: SquareChannelId,
  patternIndex: number,
  speedIndex: number,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#10131b';
  ctx.fillRect(0, 0, w, h);

  // Horizontal grid lines (vol 0, 5, 10, 15)
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  for (const v of [0, 5, 10, 15]) {
    const y = h - 14 - (v / 15) * (h - 24);
    ctx.beginPath();
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
    ctx.stroke();
  }

  // Vertical 16-frame tick guides
  for (let f = 16; f < PREVIEW_FRAMES; f += 16) {
    const x = (f / PREVIEW_FRAMES) * w;
    ctx.beginPath();
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
    ctx.stroke();
  }

  const fill = channel === 'sq1' ? 'rgba(79, 140, 255, 0.38)' : 'rgba(255, 146, 72, 0.38)';
  const stroke = channel === 'sq1' ? '#6da6ff' : '#ffad73';

  const stepW = w / PREVIEW_FRAMES;
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2;

  ctx.beginPath();
  for (let f = 0; f < PREVIEW_FRAMES; f++) {
    const vol = sampleEnvelopeVolume(patternIndex, speedIndex, f);
    const barH = (vol / 15) * (h - 24);
    const x = f * stepW;
    const y = h - 14 - barH;
    ctx.fillRect(x, y, Math.ceil(stepW), barH);
    if (f === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x + stepW * 0.5, y);
  }
  ctx.stroke();
  ctx.lineWidth = 1;

  // Axis captions
  ctx.fillStyle = '#8b96ae';
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const rate = LUT_ENV_SPEEDS[speedIndex & 0x0f];
  ctx.fillText(`0f`, 4, h - 3);
  ctx.fillText(`32f (~0.5s)`, w * 0.5 - 26, h - 3);
  ctx.fillText(rate === 0 ? `64f (hold)` : `64f (~1.0s)`, w - 66, h - 3);
}
