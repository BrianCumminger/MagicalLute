import {
  CHANNEL_PITCH_RANGE,
  PIANO_ROLL_PITCH_RANGE,
  formatPitchName,
  getBarLinesInRange,
  type ChannelMode,
  type Song,
  type SongNote,
  type SquareChannelId,
} from '../../model/index.ts';
import type { ChannelId } from '../../types/index.ts';
import { getEnvelopeAtFrame, sampleEnvelopeVolumeSmooth } from './envelope-preview.ts';

export const RULER_HEIGHT = 24;
export const EVENT_ROW_HEIGHT = 26;
export const EVENTS_TOTAL_HEIGHT = RULER_HEIGHT + EVENT_ROW_HEIGHT * 3;
export const KEY_ROW_HEIGHT = 16;
export const KEYBOARD_WIDTH = 58;
const FRAME_GRID_MIN_PX = 14;

export const TOTAL_PITCH_ROWS = PIANO_ROLL_PITCH_RANGE.max - PIANO_ROLL_PITCH_RANGE.min + 1;
export const ROLL_CONTENT_HEIGHT = TOTAL_PITCH_ROWS * KEY_ROW_HEIGHT;

const BLACK_KEY_SEMITONES = new Set([1, 3, 6, 8, 10]);

export const CHANNEL_COLORS: Readonly<
  Record<ChannelId, { readonly solid: string; readonly tail: string; readonly stroke: string }>
> = {
  sq1: { solid: '#4f8cff', tail: 'rgba(79, 140, 255, 0.42)', stroke: '#9cc0ff' },
  sq2: { solid: '#ff9248', tail: 'rgba(255, 146, 72, 0.42)', stroke: '#ffc59c' },
  tri: { solid: '#3fd48a', tail: 'rgba(63, 212, 138, 0.42)', stroke: '#9ef0c6' },
};

export interface HoverInsertPreview {
  readonly frame: number;
  readonly durationFrames: number;
  readonly pitch: number;
  readonly valid: boolean;
}

export interface SelectionMarquee {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly minPitch: number;
  readonly maxPitch: number;
}

export interface RenderViewport {
  readonly scrollX: number;
  readonly scrollY: number;
  readonly pxPerFrame: number;
  readonly playheadFrame: number;
  /** Frame where "Return on Pause" will rewind the playhead, or null when disabled. */
  readonly returnAnchorFrame: number | null;
  readonly activeChannel: ChannelId;
  readonly selectedNoteIds: ReadonlySet<string>;
  readonly hoveredEraseNoteId: string | null;
  readonly hoverInsert: HoverInsertPreview | null;
  readonly marquee: SelectionMarquee | null;
  readonly hoveredKeyPitch: number | null;
  /** Optional non-destructive preview of activeChannel's notes during drag/resize/insert. */
  readonly activeChannelNotesOverride?: readonly SongNote[] | null;
}

export interface EventChipHit {
  readonly lane: 'playback' | SquareChannelId;
  readonly kind: 'tempo' | 'bar' | 'loop-infinite' | 'loop-finite' | 'pattern' | 'speed';
  readonly frame: number;
  readonly value: number;
  readonly loopId?: string;
  readonly x: number;
  readonly width: number;
}

export function pitchToRowY(pitch: number): number {
  return (PIANO_ROLL_PITCH_RANGE.max - pitch) * KEY_ROW_HEIGHT;
}

export function rowYToPitch(contentY: number): number {
  const row = Math.floor(contentY / KEY_ROW_HEIGHT);
  return Math.max(
    PIANO_ROLL_PITCH_RANGE.min,
    Math.min(PIANO_ROLL_PITCH_RANGE.max, PIANO_ROLL_PITCH_RANGE.max - row),
  );
}

export function frameToX(frame: number, scrollX: number, pxPerFrame: number): number {
  return frame * pxPerFrame - scrollX;
}

export function xToFrame(x: number, scrollX: number, pxPerFrame: number): number {
  return Math.max(0, (x + scrollX) / pxPerFrame);
}

function setupHiDpiCanvas(
  canvas: HTMLCanvasElement,
  cssWidth: number,
  cssHeight: number,
): CanvasRenderingContext2D | null {
  const w = Math.max(1, Math.floor(cssWidth));
  const h = Math.max(1, Math.floor(cssHeight));
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

/**
 * Renders the top Playhead Ruler + 3 Song Event rows (Playback, Sq1, Sq2)
 * and returns clickable chip hitboxes for mouse interaction.
 */
export function renderEventsCanvas(
  canvas: HTMLCanvasElement,
  song: Song,
  vp: RenderViewport,
): EventChipHit[] {
  const rect = canvas.parentElement?.getBoundingClientRect();
  const width = rect ? rect.width : 600;
  const ctx = setupHiDpiCanvas(canvas, width, EVENTS_TOTAL_HEIGHT);
  if (!ctx) return [];

  const hits: EventChipHit[] = [];

  // Background
  ctx.fillStyle = '#151821';
  ctx.fillRect(0, 0, width, EVENTS_TOTAL_HEIGHT);

  // Ruler background
  ctx.fillStyle = '#1d2130';
  ctx.fillRect(0, 0, width, RULER_HEIGHT);

  // Alternating event lane shading
  ctx.fillStyle = '#171b26';
  ctx.fillRect(0, RULER_HEIGHT + EVENT_ROW_HEIGHT, width, EVENT_ROW_HEIGHT);

  // Periodic bar lines & ruler labels across all bar sections (with optional free-time offsets)
  const viewStartFrame = vp.scrollX / vp.pxPerFrame;
  const viewEndFrame = viewStartFrame + width / vp.pxPerFrame;

  // Individual frame tick marks along the bottom edge of the ruler at high zoom (>= 14 px/frame)
  if (vp.pxPerFrame >= FRAME_GRID_MIN_PX) {
    const fStart = Math.max(0, Math.floor(viewStartFrame));
    const fEnd = Math.ceil(viewEndFrame);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
    ctx.beginPath();
    for (let f = fStart; f <= fEnd; f++) {
      const fx = Math.round(frameToX(f, vp.scrollX, vp.pxPerFrame)) + 0.5;
      if (fx < -1 || fx > width + 1) continue;
      ctx.moveTo(fx, RULER_HEIGHT - 5);
      ctx.lineTo(fx, RULER_HEIGHT);
    }
    ctx.stroke();
  }

  const barMarks = getBarLinesInRange(song.barEvents, viewStartFrame, viewEndFrame);

  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';

  for (const mark of barMarks) {
    const x = Math.round(frameToX(mark.frame, vp.scrollX, vp.pxPerFrame)) + 0.5;
    if (x < -40 || x > width + 40) continue;

    if (mark.isPickupStart && mark.frame > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(104, 214, 198, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, EVENTS_TOTAL_HEIGHT);
      ctx.stroke();
      ctx.restore();
    } else {
      ctx.strokeStyle = mark.isSectionStart && mark.frame > 0
        ? 'rgba(104, 214, 198, 0.32)'
        : 'rgba(255, 255, 255, 0.16)';
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, EVENTS_TOTAL_HEIGHT);
      ctx.stroke();
    }

    if (mark.barNumber === 0) {
      ctx.fillStyle = '#8b96ae';
      ctx.fillText('0', x + 4, RULER_HEIGHT * 0.52);
    } else if (mark.barNumber !== null) {
      const barPx = mark.barFrames * vp.pxPerFrame;
      const labelStep = barPx >= 26 ? 1 : barPx >= 13 ? 2 : barPx >= 7 ? 4 : 8;
      if ((mark.barNumber - 1) % labelStep === 0 || mark.isSectionStart) {
        ctx.fillStyle = '#9aa6bf';
        ctx.fillText(`${mark.barNumber}`, x + 4, RULER_HEIGHT * 0.52);
      }
      if (barPx >= 80) {
        ctx.fillStyle = '#626d85';
        ctx.fillText(`${mark.frame}f`, x + 24, RULER_HEIGHT * 0.52);
      }
    }
  }

  // Row separators
  ctx.strokeStyle = '#2a3040';
  for (let r = 0; r <= 3; r++) {
    const y = RULER_HEIGHT + r * EVENT_ROW_HEIGHT + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Row 0: Playback — Song-Wide Infinite Loop ($D0), Finite Loops ($D1-$D7), and Tempo chips
  const playbackY = RULER_HEIGHT;
  if (song.loop) {
    const lx0 = frameToX(song.loop.startFrame, vp.scrollX, vp.pxPerFrame);
    const lx1 = frameToX(song.loop.endFrame, vp.scrollX, vp.pxPerFrame);

    ctx.fillStyle = 'rgba(130, 108, 255, 0.16)';
    ctx.fillRect(lx0, playbackY + 1, Math.max(2, lx1 - lx0), EVENT_ROW_HEIGHT - 2);

    ctx.strokeStyle = '#8b75ff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(lx0, playbackY + 2);
    ctx.lineTo(lx1, playbackY + 2);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  for (const fl of song.finiteLoops) {
    const fx0 = frameToX(fl.startFrame, vp.scrollX, vp.pxPerFrame);
    const fx1 = frameToX(fl.endFrame, vp.scrollX, vp.pxPerFrame);
    if (fx1 < -80 || fx0 > width + 80) continue;

    ctx.fillStyle = 'rgba(217, 107, 184, 0.16)';
    ctx.fillRect(fx0, playbackY + 2, Math.max(2, fx1 - fx0), EVENT_ROW_HEIGHT - 4);

    ctx.strokeStyle = '#d96bb8';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(fx0, playbackY + EVENT_ROW_HEIGHT - 2);
    ctx.lineTo(fx1, playbackY + EVENT_ROW_HEIGHT - 2);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  // Group left-anchored Playback chips by frame so simultaneous Tempo / Loop events
  // sit side-by-side and only the first chip carries the downward anchor pointer.
  const playbackCursorByFrame = new Map<number, number>();
  const pushPlaybackLeftChip = (
    frame: number,
    label: string,
    fill: string,
    textColor: string,
    meta: Omit<EventChipHit, 'x' | 'width'>,
  ): void => {
    const baseX = frameToX(frame, vp.scrollX, vp.pxPerFrame);
    if (baseX < -280 || baseX > width + 20) return;
    const offset = playbackCursorByFrame.get(frame) ?? 0;
    const hit = drawEventChip(
      ctx,
      baseX + offset,
      playbackY,
      label,
      fill,
      textColor,
      meta,
      'left',
      offset === 0 ? 'left' : 'none',
    );
    hits.push(hit);
    playbackCursorByFrame.set(frame, offset + hit.width + 2);
  };

  for (const ev of song.tempoEvents) {
    const hexCode = (0xf9 + ev.tempoIndex).toString(16).toUpperCase();
    pushPlaybackLeftChip(ev.frame, `T${ev.tempoIndex} ($${hexCode})`, '#5d5e32ff', '#d4f8ff', {
      lane: 'playback',
      kind: 'tempo',
      frame: ev.frame,
      value: ev.tempoIndex,
    });
  }

  for (const ev of song.barEvents) {
    if (ev.frame <= 0) continue;
    const label =
      ev.offsetFrames > 0
        ? `Bar ${ev.barFrames}f+${ev.offsetFrames}f (${ev.subdivisions}/${ev.beatUnit})`
        : `Bar ${ev.barFrames}f (${ev.subdivisions}/${ev.beatUnit})`;
    pushPlaybackLeftChip(ev.frame, label, '#1e5c58', '#cbfbf1', {
      lane: 'playback',
      kind: 'bar',
      frame: ev.frame,
      value: ev.barFrames,
    });
  }

  if (song.loop) {
    pushPlaybackLeftChip(song.loop.startFrame, `Loop ∞ In`, '#5947b8', '#e8e2ff', {
      lane: 'playback',
      kind: 'loop-infinite',
      frame: song.loop.startFrame,
      value: 0,
    });

    const lx1 = frameToX(song.loop.endFrame, vp.scrollX, vp.pxPerFrame);
    if (lx1 >= -20 && lx1 <= width + 140) {
      hits.push(
        drawEventChip(
          ctx,
          lx1,
          playbackY,
          `Loop ∞ Out`,
          '#5947b8',
          '#e8e2ff',
          {
            lane: 'playback',
            kind: 'loop-infinite',
            frame: song.loop.endFrame,
            value: 0,
          },
          'right',
          'right',
        ),
      );
    }
  }

  for (const fl of song.finiteLoops) {
    pushPlaybackLeftChip(fl.startFrame, `Loop ×${fl.repeatCount + 1}`, '#87336e', '#ffd9f3', {
      lane: 'playback',
      kind: 'loop-finite',
      frame: fl.startFrame,
      value: fl.repeatCount,
      loopId: fl.id,
    });
  }

  // Row 1 & Row 2: Sq1 & Sq2 Envelope Pattern & Speed chips
  const sqLanes: readonly { channel: SquareChannelId; rowY: number; bg: string; text: string }[] = [
    { channel: 'sq1', rowY: RULER_HEIGHT + EVENT_ROW_HEIGHT, bg: '#26447a', text: '#d7e8ff' },
    { channel: 'sq2', rowY: RULER_HEIGHT + EVENT_ROW_HEIGHT * 2, bg: '#6e3d1e', text: '#ffe4d1' },
  ];

  for (const lane of sqLanes) {
    // Group events at the same frame (pattern before speed) so only the first carries the downward pointer.
    const cursorOffsetByFrame = new Map<number, number>();
    const sortedEvents = [...song.tracks[lane.channel].envelopeEvents].sort((a, b) => {
      if (a.frame !== b.frame) return a.frame - b.frame;
      return a.kind === b.kind ? 0 : a.kind === 'pattern' ? -1 : 1;
    });
    for (const ev of sortedEvents) {
      const baseX = frameToX(ev.frame, vp.scrollX, vp.pxPerFrame);
      if (baseX < -240 || baseX > width + 20) continue;
      const offset = cursorOffsetByFrame.get(ev.frame) ?? 0;
      const label =
        ev.kind === 'pattern'
          ? `Env E${ev.value.toString(16).toUpperCase()}`
          : `Spd ${ev.value.toString(16).toUpperCase().padStart(2, '0')}`;

      const hit = drawEventChip(
        ctx,
        baseX + offset,
        lane.rowY,
        label,
        lane.bg,
        lane.text,
        {
          lane: lane.channel,
          kind: ev.kind,
          frame: ev.frame,
          value: ev.value,
        },
        'left',
        offset === 0 ? 'left' : 'none',
      );
      hits.push(hit);
      cursorOffsetByFrame.set(ev.frame, offset + hit.width + 2);
    }
  }

  // "Return on Pause" anchor marker (medium gray dashed vertical guide line, shown during playback)
  if (vp.returnAnchorFrame !== null) {
    const ax = Math.round(frameToX(vp.returnAnchorFrame, vp.scrollX, vp.pxPerFrame)) + 0.5;
    if (ax >= -2 && ax <= width + 2) {
      ctx.save();
      ctx.strokeStyle = 'rgba(160, 170, 190, 0.65)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(ax, 0);
      ctx.lineTo(ax, EVENTS_TOTAL_HEIGHT);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Playhead triangle + vertical line
  const px = Math.round(frameToX(vp.playheadFrame, vp.scrollX, vp.pxPerFrame)) + 0.5;
  if (px >= -8 && px <= width + 8) {
    ctx.fillStyle = '#ff5c6c';
    ctx.beginPath();
    ctx.moveTo(px - 5, 0);
    ctx.lineTo(px + 5, 0);
    ctx.lineTo(px, 9);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = '#ff5c6c';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 8);
    ctx.lineTo(px, EVENTS_TOTAL_HEIGHT);
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  return hits;
}

function drawEventChip(
  ctx: CanvasRenderingContext2D,
  anchorX: number,
  rowY: number,
  label: string,
  fill: string,
  textColor: string,
  meta: Omit<EventChipHit, 'x' | 'width'>,
  align: 'left' | 'right' = 'left',
  tail: 'left' | 'right' | 'none' = align,
): EventChipHit {
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const textW = ctx.measureText(label).width;
  const chipW = Math.ceil(textW + 10);
  const bodyH = 16;
  const tailDrop = 5;
  const tailW = 7;
  const r = 2.5;

  const y = rowY + 2.5;
  const x = align === 'left' ? Math.round(anchorX) + 0.5 : Math.round(anchorX - chipW) + 0.5;
  const right = x + chipW;
  const bodyBottom = y + bodyH;
  const tipY = bodyBottom + tailDrop;

  ctx.save();
  ctx.fillStyle = fill;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.lineWidth = 1.2;
  ctx.lineJoin = 'round';

  ctx.beginPath();
  if (tail === 'left') {
    // Sharp bottom-left pointer landing directly on `x` (exact event frame)
    ctx.moveTo(x + r, y);
    ctx.lineTo(right - r, y);
    ctx.quadraticCurveTo(right, y, right, y + r);
    ctx.lineTo(right, bodyBottom - r);
    ctx.quadraticCurveTo(right, bodyBottom, right - r, bodyBottom);
    ctx.lineTo(x + tailW, bodyBottom);
    ctx.lineTo(x, tipY);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
  } else if (tail === 'right') {
    // Mirrored sharp bottom-right pointer landing directly on `right` (Loop Out frame)
    ctx.moveTo(x + r, y);
    ctx.lineTo(right - r, y);
    ctx.quadraticCurveTo(right, y, right, y + r);
    ctx.lineTo(right, tipY);
    ctx.lineTo(right - tailW, bodyBottom);
    ctx.lineTo(x + r, bodyBottom);
    ctx.quadraticCurveTo(x, bodyBottom, x, bodyBottom - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
  } else {
    // Continuation chip at the same frame — plain rounded pill with no downward pointer
    ctx.moveTo(x + r, y);
    ctx.lineTo(right - r, y);
    ctx.quadraticCurveTo(right, y, right, y + r);
    ctx.lineTo(right, bodyBottom - r);
    ctx.quadraticCurveTo(right, bodyBottom, right - r, bodyBottom);
    ctx.lineTo(x + r, bodyBottom);
    ctx.quadraticCurveTo(x, bodyBottom, x, bodyBottom - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = textColor;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 5, y + bodyH * 0.54);
  ctx.restore();

  return { ...meta, x, width: chipW };
}

/**
 * Renders the persistent sideways 5-octave piano keyboard (C2..B6),
 * shading out octaves outside the active channel's playable range.
 */
export function renderKeyboardCanvas(
  canvas: HTMLCanvasElement,
  vp: RenderViewport,
): void {
  const rect = canvas.parentElement?.getBoundingClientRect();
  const height = rect ? rect.height : 420;
  const ctx = setupHiDpiCanvas(canvas, KEYBOARD_WIDTH, height);
  if (!ctx) return;

  ctx.fillStyle = '#141720';
  ctx.fillRect(0, 0, KEYBOARD_WIDTH, height);

  const playable = CHANNEL_PITCH_RANGE[vp.activeChannel];
  const activeColor = CHANNEL_COLORS[vp.activeChannel].solid;

  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  ctx.textBaseline = 'middle';

  for (let pitch = PIANO_ROLL_PITCH_RANGE.min; pitch <= PIANO_ROLL_PITCH_RANGE.max; pitch++) {
    const y = pitchToRowY(pitch) - vp.scrollY;
    if (y + KEY_ROW_HEIGHT < 0 || y > height) continue;

    const semitone = pitch % 12;
    const isBlack = BLACK_KEY_SEMITONES.has(semitone);
    const inRange = pitch >= playable.min && pitch <= playable.max;
    const isHovered =
      vp.hoveredKeyPitch === pitch ||
      (vp.hoverInsert !== null && vp.hoverInsert.pitch === pitch);

    if (isHovered && inRange) {
      ctx.fillStyle = activeColor;
    } else if (isBlack) {
      ctx.fillStyle = inRange ? '#1e222e' : '#14161e';
    } else {
      ctx.fillStyle = inRange ? '#cfd6e6' : '#575e70';
    }

    ctx.fillRect(0, y, KEYBOARD_WIDTH - 1, KEY_ROW_HEIGHT - 1);

    // Subtle inset black key cap on the left
    if (isBlack) {
      ctx.fillStyle = isHovered && inRange ? activeColor : '#0f1219';
      ctx.fillRect(0, y + 1, KEYBOARD_WIDTH * 0.62, KEY_ROW_HEIGHT - 2);
    }

    // Label every C note (and hovered pitch)
    if (semitone === 0 || isHovered) {
      ctx.fillStyle = isBlack || (isHovered && inRange) ? '#ffffff' : '#1b2030';
      ctx.fillText(formatPitchName(pitch), isBlack ? 4 : KEYBOARD_WIDTH - 24, y + KEY_ROW_HEIGHT * 0.54);
    }
  }

  // Right divider line
  ctx.strokeStyle = '#2f3648';
  ctx.beginPath();
  ctx.moveTo(KEYBOARD_WIDTH - 0.5, 0);
  ctx.lineTo(KEYBOARD_WIDTH - 0.5, height);
  ctx.stroke();
}

/**
 * Renders the shared 3-track piano roll with periodic bar lines, diamond note heads,
 * envelope-tapered duration bars on Sq1/Sq2, dimmed ghost channels, hover insert
 * preview, selection marquee, and playhead line.
 */
export function renderPianoRollCanvas(
  canvas: HTMLCanvasElement,
  song: Song,
  vp: RenderViewport,
): void {
  const rect = canvas.parentElement?.getBoundingClientRect();
  const width = rect ? rect.width : 600;
  const height = rect ? rect.height : 420;
  const ctx = setupHiDpiCanvas(canvas, width, height);
  if (!ctx) return;

  const playable = CHANNEL_PITCH_RANGE[vp.activeChannel];

  // 1. Pitch row backgrounds (black/white key shading + out-of-range dimming)
  for (let pitch = PIANO_ROLL_PITCH_RANGE.min; pitch <= PIANO_ROLL_PITCH_RANGE.max; pitch++) {
    const y = pitchToRowY(pitch) - vp.scrollY;
    if (y + KEY_ROW_HEIGHT < 0 || y > height) continue;

    const semitone = pitch % 12;
    const isBlack = BLACK_KEY_SEMITONES.has(semitone);
    const inRange = pitch >= playable.min && pitch <= playable.max;

    if (!inRange) {
      ctx.fillStyle = isBlack ? '#11131a' : '#141720';
    } else {
      ctx.fillStyle = isBlack ? '#171b24' : '#1d222e';
    }
    ctx.fillRect(0, y, width, KEY_ROW_HEIGHT);

    // Row divider (stronger on C boundaries)
    ctx.strokeStyle = semitone === 0 ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.04)';
    ctx.beginPath();
    ctx.moveTo(0, y + KEY_ROW_HEIGHT - 0.5);
    ctx.lineTo(width, y + KEY_ROW_HEIGHT - 0.5);
    ctx.stroke();
  }

  // 2. Song-wide infinite & finite loop highlight tints
  if (song.loop) {
    const lx0 = frameToX(song.loop.startFrame, vp.scrollX, vp.pxPerFrame);
    const lx1 = frameToX(song.loop.endFrame, vp.scrollX, vp.pxPerFrame);
    ctx.fillStyle = 'rgba(130, 108, 255, 0.045)';
    ctx.fillRect(lx0, 0, Math.max(0, lx1 - lx0), height);
  }
  for (const fl of song.finiteLoops) {
    const fx0 = frameToX(fl.startFrame, vp.scrollX, vp.pxPerFrame);
    const fx1 = frameToX(fl.endFrame, vp.scrollX, vp.pxPerFrame);
    ctx.fillStyle = 'rgba(217, 107, 184, 0.06)';
    ctx.fillRect(fx0, 0, Math.max(0, fx1 - fx0), height);
  }

  // 3. Individual frame boundaries (at high zoom >= 14 px/frame) + bar lines & beat subdivisions
  const viewStartFrame = vp.scrollX / vp.pxPerFrame;
  const viewEndFrame = viewStartFrame + width / vp.pxPerFrame;

  if (vp.pxPerFrame >= FRAME_GRID_MIN_PX) {
    const fStart = Math.max(0, Math.floor(viewStartFrame));
    const fEnd = Math.ceil(viewEndFrame);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.04)';
    ctx.beginPath();
    for (let f = fStart; f <= fEnd; f++) {
      const fx = Math.round(frameToX(f, vp.scrollX, vp.pxPerFrame)) + 0.5;
      if (fx < -1 || fx > width + 1) continue;
      ctx.moveTo(fx, 0);
      ctx.lineTo(fx, height);
    }
    ctx.stroke();
  }

  const barMarks = getBarLinesInRange(song.barEvents, viewStartFrame, viewEndFrame);

  for (const mark of barMarks) {
    const bx = Math.round(frameToX(mark.frame, vp.scrollX, vp.pxPerFrame)) + 0.5;

    if (mark.isPickupStart) {
      // Subtle tint across free-time / pickup offset region before regular bars resume
      const endX = frameToX(mark.sectionEndFrame, vp.scrollX, vp.pxPerFrame);
      ctx.fillStyle = 'rgba(104, 214, 198, 0.04)';
      ctx.fillRect(bx, 0, Math.max(0, endX - bx), height);

      if (mark.frame > 0) {
        ctx.save();
        ctx.strokeStyle = 'rgba(104, 214, 198, 0.32)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(bx, 0);
        ctx.lineTo(bx, height);
        ctx.stroke();
        ctx.restore();
      }
      continue;
    }

    ctx.strokeStyle =
      mark.isSectionStart && mark.frame > 0
        ? 'rgba(104, 214, 198, 0.32)'
        : 'rgba(255, 255, 255, 0.18)';
    ctx.beginPath();
    ctx.moveTo(bx, 0);
    ctx.lineTo(bx, height);
    ctx.stroke();

    // Subtle even beat subdivision lines inside each bar when zoomed in enough
    const beatDivs = Math.max(1, mark.subdivisions);
    const beatStepFrames = mark.barFrames / beatDivs;
    if (beatDivs > 1 && beatStepFrames * vp.pxPerFrame >= 12) {
      ctx.strokeStyle =
        vp.pxPerFrame >= FRAME_GRID_MIN_PX
          ? 'rgba(255, 255, 255, 0.09)'
          : 'rgba(255, 255, 255, 0.06)';
      for (let b = 1; b < beatDivs; b++) {
        const subFrame = mark.frame + beatStepFrames * b;
        if (subFrame >= mark.sectionEndFrame) break;
        const subX = Math.round(frameToX(subFrame, vp.scrollX, vp.pxPerFrame)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(subX, 0);
        ctx.lineTo(subX, height);
        ctx.stroke();
      }
    }
  }

  // 4. Render notes across all 3 channels (draw active channel last so it sits on top!)
  const drawOrder: ChannelId[] = (['tri', 'sq2', 'sq1'] as const).filter(
    (c) => c !== vp.activeChannel,
  );
  drawOrder.push(vp.activeChannel);

  for (const ch of drawOrder) {
    const mode: ChannelMode = song.channelModes[ch];
    if (mode === 'disabled') continue;

    const alpha = mode === 'dimmed' ? 0.28 : 1.0;
    const isActiveCh = ch === vp.activeChannel;
    const notes =
      isActiveCh && vp.activeChannelNotesOverride
        ? vp.activeChannelNotesOverride
        : song.tracks[ch].notes;
    const envEvents = ch === 'tri' ? null : song.tracks[ch].envelopeEvents;

    ctx.save();
    ctx.globalAlpha = alpha;

    for (let i = 0; i < notes.length; i++) {
      const note = notes[i];
      const x0 = frameToX(note.startFrame, vp.scrollX, vp.pxPerFrame);
      const w = Math.max(4, note.durationFrames * vp.pxPerFrame);
      if (x0 + w < -20 || x0 > width + 20) continue;

      const rowY = pitchToRowY(note.pitch) - vp.scrollY;
      if (rowY + KEY_ROW_HEIGHT < 0 || rowY > height) continue;

      const isSelected = isActiveCh && vp.selectedNoteIds.has(note.id);
      const isEraseHovered = isActiveCh && vp.hoveredEraseNoteId === note.id;
      drawNoteMarker(
        ctx,
        ch,
        note,
        x0,
        rowY,
        w,
        isSelected,
        isEraseHovered,
        isActiveCh,
        envEvents,
        vp.pxPerFrame,
      );
    }

    ctx.restore();
  }

  // 5. Insert-tool hover ghost preview
  if (vp.hoverInsert) {
    const { frame, durationFrames, pitch, valid } = vp.hoverInsert;
    const x0 = frameToX(frame, vp.scrollX, vp.pxPerFrame);
    const w = Math.max(6, durationFrames * vp.pxPerFrame);
    const rowY = pitchToRowY(pitch) - vp.scrollY;
    const cy = rowY + KEY_ROW_HEIGHT * 0.5;
    const colors = CHANNEL_COLORS[vp.activeChannel];

    ctx.save();
    ctx.globalAlpha = 0.65;
    ctx.fillStyle = valid ? colors.tail : 'rgba(235, 87, 87, 0.35)';
    ctx.fillRect(x0, rowY + 3, w, KEY_ROW_HEIGHT - 6);
    ctx.strokeStyle = valid ? colors.stroke : '#ff6b6b';
    ctx.setLineDash([3, 2]);
    ctx.strokeRect(x0 + 0.5, rowY + 3.5, Math.max(1, w - 1), KEY_ROW_HEIGHT - 7);
    ctx.setLineDash([]);

    // Ghost diamond onset marker
    const r = 5;
    ctx.fillStyle = valid ? colors.solid : '#ff6b6b';
    ctx.beginPath();
    ctx.moveTo(x0, cy - r);
    ctx.lineTo(x0 + r, cy);
    ctx.lineTo(x0, cy + r);
    ctx.lineTo(x0 - r, cy);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  // 6. Box-selection marquee
  if (vp.marquee) {
    const x0 = frameToX(Math.min(vp.marquee.startFrame, vp.marquee.endFrame), vp.scrollX, vp.pxPerFrame);
    const x1 = frameToX(Math.max(vp.marquee.startFrame, vp.marquee.endFrame), vp.scrollX, vp.pxPerFrame);
    const y0 = pitchToRowY(vp.marquee.maxPitch) - vp.scrollY;
    const y1 = pitchToRowY(vp.marquee.minPitch) - vp.scrollY + KEY_ROW_HEIGHT;

    ctx.fillStyle = 'rgba(110, 165, 255, 0.16)';
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.strokeStyle = '#7bb0ff';
    ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
  }

  // 7. "Return on Pause" vertical anchor line + live vertical playhead line
  if (vp.returnAnchorFrame !== null) {
    const ax = Math.round(frameToX(vp.returnAnchorFrame, vp.scrollX, vp.pxPerFrame)) + 0.5;
    if (ax >= -2 && ax <= width + 2) {
      ctx.save();
      ctx.strokeStyle = 'rgba(160, 170, 190, 0.55)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(ax, 0);
      ctx.lineTo(ax, height);
      ctx.stroke();
      ctx.restore();
    }
  }

  const px = Math.round(frameToX(vp.playheadFrame, vp.scrollX, vp.pxPerFrame)) + 0.5;
  if (px >= -2 && px <= width + 2) {
    ctx.strokeStyle = '#ff5c6c';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();
    ctx.lineWidth = 1;
  }
}

function drawNoteMarker(
  ctx: CanvasRenderingContext2D,
  channel: ChannelId,
  note: SongNote,
  x0: number,
  rowY: number,
  w: number,
  isSelected: boolean,
  isEraseHovered: boolean,
  isActiveCh: boolean,
  envEvents: readonly { readonly frame: number; readonly kind: 'pattern' | 'speed'; readonly value: number }[] | null,
  pxPerFrame: number,
): void {
  const colors = CHANNEL_COLORS[channel];
  const cy = rowY + KEY_ROW_HEIGHT * 0.5;
  const maxBarH = KEY_ROW_HEIGHT - 6;
  const r = isSelected || isEraseHovered ? 6 : 5;

  // Tail duration bar (on inactive channels, clip out the diamond interior so translucent
  // tail + diamond share the exact same color without a double-alpha overlap seam)
  ctx.save();
  if (!isActiveCh) {
    ctx.beginPath();
    ctx.rect(x0 - 1, rowY - 1, w + 3, KEY_ROW_HEIGHT + 2);
    ctx.moveTo(x0, cy - r);
    ctx.lineTo(x0 + r, cy);
    ctx.lineTo(x0, cy + r);
    ctx.lineTo(x0 - r, cy);
    ctx.closePath();
    ctx.clip('evenodd');
  }

  if (envEvents && note.durationFrames > 0) {
    const { pattern, speed } = getEnvelopeAtFrame(envEvents, note.startFrame);
    const stepPx = Math.max(3, Math.min(8, pxPerFrame * 2));
    const segments = Math.max(1, Math.ceil(w / stepPx));

    // Draw as a single continuous polygon so translucent fills never produce overlapping slice seams.
    const halfHeights = new Float32Array(segments + 1);
    for (let s = 0; s <= segments; s++) {
      const elapsedFrames = (s / segments) * note.durationFrames;
      const vol = sampleEnvelopeVolumeSmooth(pattern, speed, elapsedFrames);
      const frac = 0.18 + (vol / 15) * 0.82;
      halfHeights[s] = Math.max(1, maxBarH * frac * 0.5);
    }

    ctx.fillStyle = isEraseHovered ? 'rgba(255, 87, 104, 0.35)' : colors.tail;
    ctx.beginPath();
    for (let s = 0; s <= segments; s++) {
      const x = x0 + (s / segments) * w;
      const y = cy - halfHeights[s];
      if (s === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    for (let s = segments; s >= 0; s--) {
      const x = x0 + (s / segments) * w;
      ctx.lineTo(x, cy + halfHeights[s]);
    }
    ctx.closePath();
    ctx.fill();
  } else {
    // Triangle has flat volume
    ctx.fillStyle = isEraseHovered ? 'rgba(255, 87, 104, 0.35)' : colors.tail;
    ctx.fillRect(x0, cy - maxBarH * 0.5, w, maxBarH);
  }

  // Outline around tail
  ctx.strokeStyle = isEraseHovered
    ? '#ff5768'
    : isSelected
      ? '#ffffff'
      : 'rgba(255, 255, 255, 0.18)';
  ctx.lineWidth = isEraseHovered ? 2 : isSelected ? 1.5 : 1;
  ctx.strokeRect(x0 + 0.5, cy - maxBarH * 0.5 + 0.5, Math.max(1, w - 1), maxBarH - 1);
  ctx.restore();

  // Distinct diamond onset marker centered on the pitch row
  // (active channel uses bright solid fill; inactive channels blend into their tail color)
  ctx.fillStyle = isActiveCh ? colors.solid : colors.tail;
  ctx.beginPath();
  ctx.moveTo(x0, cy - r);
  ctx.lineTo(x0 + r, cy);
  ctx.lineTo(x0, cy + r);
  ctx.lineTo(x0 - r, cy);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = isEraseHovered
    ? '#ff5768'
    : isSelected
      ? '#ffffff'
      : isActiveCh
        ? colors.stroke
        : 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = isEraseHovered ? 2.25 : isSelected ? 1.75 : 1;
  ctx.stroke();
  ctx.lineWidth = 1;
}
