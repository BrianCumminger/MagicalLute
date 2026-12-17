import { LUT_ENV_PATTERNS, LUT_ENV_SPEEDS } from '../../engine/index.ts';
import type { SquareEnvelopeEvent } from '../../model/index.ts';

/** Human-readable descriptions matching bank_0D.asm comments for $E0-$EF. */
export const ENV_PATTERN_LABELS: readonly string[] = [
  'E0: Decay F->0',
  'E1: Decay C->0',
  'E2: Decay 8->0',
  'E3: Decay 4->0',
  'E4: Fade F->8->F',
  'E5: Fade C->4->B',
  'E6: Fade 8->1->8',
  'E7: Hold, decay F',
  'E8: Hold, decay C',
  'E9: Hold, decay 4',
  'EA: Swell 8->F->8',
  'EB: Swell 4->C->4',
  'EC: Decay F tremolo',
  'ED: Decay C tremolo',
  'EE: Fade C->4->B trem',
  'EF: Swell tremolo',
];

export const ENV_SPEED_LABELS: readonly string[] = LUT_ENV_SPEEDS.map((rate, i) => {
  const stepsPerFrame = (rate / 8).toFixed(rate % 8 === 0 ? 0 : 2);
  return `${i.toString(16).toUpperCase().padStart(2, '0')}: ${stepsPerFrame} step/f`;
});

/** Resolves the active FF1 envelope pattern (0..15) and speed index (0..15) at `frame`. */
export function getEnvelopeAtFrame(
  events: readonly SquareEnvelopeEvent[],
  frame: number,
): { readonly pattern: number; readonly speed: number } {
  let pattern = 0;
  let speed = 8;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.frame > frame) break;
    if (ev.kind === 'pattern') pattern = ev.value;
    else speed = ev.value;
  }
  return { pattern, speed };
}

/**
 * Evaluates the exact FF1 5.3 fixed-point envelope volume (0..15) at `elapsedFrames`
 * into a Square note.
 */
export function sampleEnvelopeVolume(
  patternIndex: number,
  speedIndex: number,
  elapsedFrames: number,
): number {
  const table = LUT_ENV_PATTERNS[patternIndex & 0x0f];
  const rate = LUT_ENV_SPEEDS[speedIndex & 0x0f];
  const pos = Math.min(0x1f, (Math.max(0, elapsedFrames) * rate) >> 3);
  return table[pos] & 0x0f;
}

/**
 * Smoothly interpolated envelope volume (0..15) for crisp continuous tail polygons
 * on both short and long notes.
 */
export function sampleEnvelopeVolumeSmooth(
  patternIndex: number,
  speedIndex: number,
  elapsedFrames: number,
): number {
  const table = LUT_ENV_PATTERNS[patternIndex & 0x0f];
  const rate = LUT_ENV_SPEEDS[speedIndex & 0x0f];
  const posFloat = Math.min(31, (Math.max(0, elapsedFrames) * rate) / 8);
  const idx0 = Math.floor(posFloat);
  const idx1 = Math.min(31, idx0 + 1);
  const frac = posFloat - idx0;
  const v0 = table[idx0] & 0x0f;
  const v1 = table[idx1] & 0x0f;
  return v0 + (v1 - v0) * frac;
}
